/**
 * HTTP handlers for the Slack /memodue slash command.
 * Devnet only. Never logs note links, plaintext, tokens, or keypairs.
 */
import http from "node:http";
import { isAllowed } from "./allowlist.mjs";
import { healthPayload, redactExtras } from "./config.mjs";
import { confirmView, composeView, COMPOSE_CALLBACK, CONFIRM_CALLBACK } from "./modal.mjs";
import { createPendingStore } from "./pending.mjs";
import { createRateLimiter, DEFAULT_COMMAND_LIMIT, DEFAULT_SEAL_LIMIT } from "./rate-limit.mjs";
import { createLogger, redact, redactError } from "./redact.mjs";
import { optionalDevnetRpcUrl } from "./rpc.mjs";
import { verifySlackSignature } from "./slack-verify.mjs";
import { formatUnlock, publicQuote, validateCompose, DOCUMENTED_CAPS } from "./validation.mjs";

const BODY_LIMIT = 256 * 1024;
const NOT_DELIVERED =
  "The note was sealed but the Slack DM was not delivered and the link was not stored. The link cannot be recovered from this service.";

export async function readRawBody(req, { limit = BODY_LIMIT } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("body too large");
      err.code = "BODY_TOO_LARGE";
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function send(res, status, body, contentType = "application/json; charset=utf-8") {
  const payload = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  res.end(payload);
}

function formValue(params, key) {
  return params.get(key);
}

function parsePrivateMetadata(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function senderAck({ account, unlockUnix, unlockAt, recipientUserId, delivered }) {
  const when = formatUnlock(unlockUnix, unlockAt);
  if (delivered) {
    return `Note sealed. Account: ${account}. Unlocks at ${when}. The link was sent to <@${recipientUserId}> by Slack DM. This message does not include the link.`;
  }
  return `Note sealed. Account: ${account}. Unlocks at ${when}. ${NOT_DELIVERED}`;
}

function recipientDm({ link, unlockUnix, unlockAt, bound }) {
  const bind = bound
    ? "It is bound to the wallet that was provided when it was sealed. Open it with that wallet after unlock."
    : "It is not bound to a wallet. Anyone with this link can open it after unlock.";
  return `A MemoDue note was sealed for you on Solana devnet. It unlocks at ${formatUnlock(unlockUnix, unlockAt)}. ${bind}\n${link}`;
}

export function createApp(options = {}) {
  const config = options.config;
  if (!config) throw new Error("config is required");
  const extras = redactExtras(config);
  const log = options.log || createLogger(extras);
  const slack = options.slack;
  const quote = options.quote;
  const createAgentNote = options.createAgentNote;
  const pending = options.pending || createPendingStore({ now: () => options.nowMs?.() ?? Date.now() });
  const nowUnix = () => options.nowUnix?.() ?? Math.floor(Date.now() / 1000);
  const nowMs = () => options.nowMs?.() ?? Date.now();
  const commandLimit = options.commandLimit || createRateLimiter({ ...DEFAULT_COMMAND_LIMIT, now: nowMs });
  const sealLimit = options.sealLimit || createRateLimiter({ ...DEFAULT_SEAL_LIMIT, now: nowMs });
  const inFlight = new Set();
  const caps = options.caps || DOCUMENTED_CAPS;

  function track(promise) {
    const p = Promise.resolve(promise).catch((err) => {
      log.error(redactError(err, extras));
    });
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
    return p;
  }

  async function notifySender({ channelId, userId, text }) {
    try {
      if (channelId) {
        await slack.chatPostEphemeral({ channel: channelId, user: userId, text });
        return;
      }
    } catch (err) {
      log.error(redactError(err, extras));
    }
    try {
      const opened = await slack.conversationsOpen({ userId });
      const channel = opened?.channel?.id;
      if (!channel) throw new Error("conversations.open did not return a channel");
      await slack.chatPostMessage({ channel, text });
    } catch (err) {
      log.error(redactError(err, extras));
    }
  }

  async function deliverAndAck(created, item) {
    const account = created?.account;
    if (!account) throw new Error("createAgentNote did not return an account");
    const link = created.link;
    const unlockUnix = created.unlockUnix ?? item.unlockUnix;
    const unlockAt = created.unlockAt || item.unlockAt || new Date(unlockUnix * 1000).toISOString();
    let delivered = false;
    try {
      const opened = await slack.conversationsOpen({ userId: item.recipientUserId });
      const channel = opened?.channel?.id;
      if (!channel) throw new Error("conversations.open did not return a channel");
      await slack.chatPostMessage({
        channel,
        text: recipientDm({ link, unlockUnix, unlockAt, bound: item.bound }),
      });
      delivered = true;
    } catch (err) {
      log.error(redactError(err, extras));
      delivered = false;
    }
    const ack = senderAck({
      account,
      unlockUnix,
      unlockAt,
      recipientUserId: item.recipientUserId,
      delivered,
    });
    if (ack.includes("#k=") || (link && ack.includes(link))) {
      throw new Error("refusing to send a sender ack that contains a note link");
    }
    await notifySender({ channelId: item.channelId, userId: item.userId, text: ack });
    return { delivered, account, unlockUnix };
  }

  async function sealAndDeliver(item) {
    optionalDevnetRpcUrl(config.memodueRpcUrl);
    const created = await createAgentNote({
      text: item.text,
      unlockAt: item.unlockAt,
      readable: "24h",
      reader: item.readerWallet || null,
    });
    try {
      await deliverAndAck(created, item);
    } finally {
      item.text = null;
    }
  }

  async function handleCommand(params) {
    const userId = formValue(params, "user_id");
    const channelId = formValue(params, "channel_id");
    const triggerId = formValue(params, "trigger_id");
    if (!isAllowed(userId, config.allowedUsers)) {
      return { status: 200, body: { response_type: "ephemeral", text: "You are not on the allowlist for /memodue." } };
    }
    const limited = commandLimit.hit(userId);
    if (!limited.ok) {
      return {
        status: 200,
        body: {
          response_type: "ephemeral",
          text: `Rate limit reached. Try again in ${limited.retryAfterSecs} seconds.`,
        },
      };
    }
    if (!triggerId) {
      return { status: 200, body: { response_type: "ephemeral", text: "Slack did not provide a trigger id." } };
    }
    await slack.viewsOpen({
      triggerId,
      view: composeView({
        privateMetadata: JSON.stringify({ userId, channelId }),
      }),
    });
    return { status: 200, body: "" };
  }

  async function handleComposeSubmission({ userId, channelId, view }) {
    if (!isAllowed(userId, config.allowedUsers)) {
      return { status: 200, body: { response_action: "errors", errors: { recipient_block: "You are not on the allowlist." } } };
    }
    let fields;
    try {
      fields = validateCompose({ state: view?.state, nowUnix: nowUnix(), caps });
    } catch (err) {
      const blockId = err.blockId || "secret_block";
      return { status: 200, body: { response_action: "errors", errors: { [blockId]: redact(err.message, extras) } } };
    }
    let rawQuote = null;
    try {
      if (typeof quote !== "function") throw new Error("quote is not configured");
      rawQuote = await quote({ rpcUrl: config.memodueRpcUrl || undefined });
    } catch (err) {
      log.error(redactError(err, extras));
      return {
        status: 200,
        body: {
          response_action: "errors",
          errors: { secret_block: "Could not fetch a devnet quote. Nothing was sealed." },
        },
      };
    }
    const shown = publicQuote(rawQuote);
    const pendingId = pending.put({
      userId,
      channelId,
      recipientUserId: fields.recipientUserId,
      readerWallet: fields.readerWallet,
      bound: fields.bound,
      unlockUnix: fields.unlockUnix,
      unlockAt: fields.unlockAt,
      text: fields.text,
      quote: shown,
    });
    return {
      status: 200,
      body: {
        response_action: "update",
        view: confirmView({
          pendingId,
          userId,
          channelId,
          summary: fields,
          quote: shown,
        }),
      },
    };
  }

  async function handleConfirmSubmission({ userId, view, res }) {
    if (!isAllowed(userId, config.allowedUsers)) {
      send(res, 200, { response_action: "errors", errors: { recipient_block: "You are not on the allowlist." } });
      return;
    }
    const meta = parsePrivateMetadata(view?.private_metadata);
    if (meta.userId && meta.userId !== userId) {
      send(res, 200, { response_action: "errors", errors: { recipient_block: "This confirmation is not yours." } });
      return;
    }
    const existing = pending.get(meta.pendingId);
    if (!existing || existing.userId !== userId) {
      send(res, 200, {
        response_action: "errors",
        errors: { recipient_block: "This review expired or was already used. Run /memodue again." },
      });
      return;
    }
    const limited = sealLimit.hit(userId);
    if (!limited.ok) {
      send(res, 200, {
        response_action: "errors",
        errors: { recipient_block: `Rate limit reached. Try again in ${limited.retryAfterSecs} seconds.` },
      });
      return;
    }
    const item = pending.take(meta.pendingId);
    if (!item || item.userId !== userId) {
      send(res, 200, {
        response_action: "errors",
        errors: { recipient_block: "This review expired or was already used. Run /memodue again." },
      });
      return;
    }
    send(res, 200, { response_action: "clear" });
    const work = (async () => {
      try {
        await sealAndDeliver(item);
      } catch (err) {
        log.error(redactError(err, extras));
        item.text = null;
        await notifySender({
          channelId: item.channelId,
          userId: item.userId,
          text: "Sealing failed. Nothing was sent to the recipient. The secret was not stored.",
        });
      }
    })();
    track(work);
  }

  async function handleInteraction(payload, res) {
    const type = payload?.type;
    const userId = payload?.user?.id;
    if (type === "view_closed") {
      const meta = parsePrivateMetadata(payload?.view?.private_metadata);
      if (meta.pendingId && payload?.view?.callback_id === CONFIRM_CALLBACK) {
        const item = pending.take(meta.pendingId);
        if (item) item.text = null;
      }
      send(res, 200, {});
      return;
    }
    if (type !== "view_submission") {
      send(res, 200, {});
      return;
    }
    const callback = payload?.view?.callback_id;
    const meta = parsePrivateMetadata(payload?.view?.private_metadata);
    const channelId = meta.channelId || null;
    if (callback === COMPOSE_CALLBACK) {
      const result = await handleComposeSubmission({ userId, channelId, view: payload.view });
      send(res, result.status, result.body);
      return;
    }
    if (callback === CONFIRM_CALLBACK) {
      await handleConfirmSubmission({ userId, view: payload.view, res });
      return;
    }
    send(res, 200, {});
  }

  async function handle(req, res) {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        send(res, 200, healthPayload(config));
        return;
      }
      if (req.method === "POST" && (url.pathname === "/slack/commands" || url.pathname === "/slack/interactions")) {
        const rawBody = await readRawBody(req);
        const verified = verifySlackSignature({
          signingSecret: config.slackSigningSecret,
          timestamp: req.headers["x-slack-request-timestamp"],
          rawBody,
          signature: req.headers["x-slack-signature"],
          nowUnix: nowUnix(),
        });
        if (!verified.ok) {
          send(res, 401, { error: "unauthorized" });
          return;
        }
        const params = new URLSearchParams(rawBody.toString("utf8"));
        if (url.pathname === "/slack/commands") {
          try {
            const result = await handleCommand(params);
            if (result.body === "") send(res, result.status, "", "text/plain");
            else send(res, result.status, result.body);
          } catch (err) {
            log.error(redactError(err, extras));
            send(res, 200, { response_type: "ephemeral", text: "Could not open the MemoDue form. Nothing was sealed." });
          }
          return;
        }
        let payload;
        try {
          payload = JSON.parse(params.get("payload") || "{}");
        } catch {
          send(res, 400, { error: "invalid payload" });
          return;
        }
        await handleInteraction(payload, res);
        return;
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      log.error(redactError(err, extras));
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res);
  });

  return {
    server,
    handle,
    pending,
    waitForIdle() {
      return Promise.all([...inFlight]);
    },
  };
}
