import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp } from "../src/app.mjs";
import { parseAllowlist, isAllowed } from "../src/allowlist.mjs";
import { loadConfig, healthPayload } from "../src/config.mjs";
import { createPendingStore } from "../src/pending.mjs";
import { createRateLimiter } from "../src/rate-limit.mjs";
import { redact, redactError } from "../src/redact.mjs";
import { assertDevnetRpcUrl, optionalDevnetRpcUrl } from "../src/rpc.mjs";
import { slackSignature, verifySlackSignature, MAX_SKEW_SECS } from "../src/slack-verify.mjs";
import {
  validateCompose,
  parseWallet,
  parseSecret,
  parseUnlockAt,
  publicQuote,
  MAX_PLAINTEXT_BYTES,
  DOCUMENTED_CAPS,
} from "../src/validation.mjs";
import {
  composeView,
  confirmView,
  COMPOSE_CALLBACK,
  CONFIRM_CALLBACK,
  COMPOSE_PRIVACY_WARNING,
  SECRET_FIELD_HINT,
  CONFIRM_PRIVACY_REMINDER,
} from "../src/modal.mjs";

const SECRET = "test-signing-secret-not-real";
const BOT = "FAKE_TOKEN_FOR_TESTS";
const ALLOWED = "U_ALLOWED";
const OTHER = "U_OTHER";
const RECIPIENT = "U_RECIPIENT";
const WALLET = "MemoDueReader111111111111111111111111111";
const NOW = 1_700_000_000;
const LINK = "https://example.invalid/index.html?account=NoteAccount111#k=SUPERSECRET_FRAGMENT";
const ACCOUNT = "NoteAccount11111111111111111111111111111";

function testConfig(overrides = {}) {
  return {
    port: 0,
    slackBotToken: BOT,
    slackSigningSecret: SECRET,
    memodueKeypairPath: "/tmp/not-a-real-keypair.json",
    memodueRpcUrl: "https://api.devnet.solana.com",
    allowedUsers: parseAllowlist(ALLOWED),
    ...overrides,
  };
}

function makeLogger() {
  const lines = [];
  return {
    lines,
    info: (m) => lines.push(String(m)),
    warn: (m) => lines.push(String(m)),
    error: (m) => lines.push(String(m)),
  };
}

function mockSlack(overrides = {}) {
  const calls = { viewsOpen: [], conversationsOpen: [], chatPostMessage: [], chatPostEphemeral: [] };
  return {
    calls,
    async viewsOpen(args) {
      calls.viewsOpen.push(args);
      if (overrides.viewsOpen) return overrides.viewsOpen(args);
      return { ok: true };
    },
    async conversationsOpen(args) {
      calls.conversationsOpen.push(args);
      if (overrides.conversationsOpen) return overrides.conversationsOpen(args);
      return { ok: true, channel: { id: `D_${args.userId}` } };
    },
    async chatPostMessage(args) {
      calls.chatPostMessage.push(args);
      if (overrides.chatPostMessage) return overrides.chatPostMessage(args);
      return { ok: true, ts: "1.2" };
    },
    async chatPostEphemeral(args) {
      calls.chatPostEphemeral.push(args);
      if (overrides.chatPostEphemeral) return overrides.chatPostEphemeral(args);
      return { ok: true };
    },
  };
}

function mockSdk(overrides = {}) {
  return {
    async quote() {
      if (overrides.quote) return overrides.quote();
      return {
        feeLamports: 10_000_000,
        feeSol: 0.01,
        readFeeLamports: 10_000_000,
        readCostLamports: 21_000,
        caps: { ...DOCUMENTED_CAPS },
      };
    },
    async createAgentNote(args) {
      if (overrides.createAgentNote) return overrides.createAgentNote(args);
      return {
        account: ACCOUNT,
        link: LINK,
        unlockUnix: args.unlockAt ? Math.floor(Date.parse(args.unlockAt) / 1000) : NOW + 3600,
        expiryUnix: NOW + 3600 + 86400,
      };
    },
  };
}

async function listen(app) {
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  return port;
}

async function close(app) {
  await new Promise((resolve, reject) => app.server.close((err) => (err ? reject(err) : resolve())));
}

function sign(body, ts = NOW, secret = SECRET) {
  return slackSignature(secret, ts, body);
}

async function post(port, path, body, { ts = NOW, secret = SECRET, signature, headers = {} } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": String(ts),
      "x-slack-signature": signature ?? sign(body, ts, secret),
      ...headers,
    },
    body,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function commandBody({ userId = ALLOWED, channelId = "C_ROOM", triggerId = "111.222.fff" } = {}) {
  const params = new URLSearchParams({
    team_id: "T_TEST",
    channel_id: channelId,
    channel_name: "general",
    user_id: userId,
    user_name: "tester",
    command: "/memodue",
    text: "",
    api_app_id: "A_TEST",
    response_url: "https://example.invalid/slack/commands/placeholder",
    trigger_id: triggerId,
  });
  return params.toString();
}

function composeState({
  recipient = RECIPIENT,
  wallet = WALLET,
  preset = "3600",
  custom = "",
  secret = "board pack for Friday",
} = {}) {
  return {
    values: {
      recipient_block: { recipient: { type: "users_select", selected_user: recipient } },
      wallet_block: { wallet: { type: "plain_text_input", value: wallet || undefined } },
      unlock_block: { unlock: { type: "static_select", selected_option: preset ? { value: preset } : undefined } },
      custom_unlock_block: { custom_unlock: { type: "plain_text_input", value: custom || undefined } },
      secret_block: { secret: { type: "plain_text_input", value: secret } },
    },
  };
}

function interactionBody(payload) {
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

function composePayload({ userId = ALLOWED, channelId = "C_ROOM", state = composeState() } = {}) {
  return {
    type: "view_submission",
    user: { id: userId },
    view: {
      callback_id: "memodue_compose",
      private_metadata: JSON.stringify({ userId, channelId }),
      state,
    },
  };
}

function confirmPayload({ userId = ALLOWED, pendingId, channelId = "C_ROOM" } = {}) {
  return {
    type: "view_submission",
    user: { id: userId },
    view: {
      callback_id: "memodue_confirm",
      private_metadata: JSON.stringify({ pendingId, userId, channelId }),
      state: { values: {} },
    },
  };
}

describe("verifySlackSignature", () => {
  const body = "command=%2Fmemodue&user_id=U_ALLOWED";

  it("accepts a good v0 HMAC within the 5-minute window", () => {
    const ts = NOW;
    const signature = slackSignature(SECRET, ts, body);
    assert.equal(verifySlackSignature({ signingSecret: SECRET, timestamp: ts, rawBody: body, signature, nowUnix: NOW }).ok, true);
    assert.match(signature, /^v0=[0-9a-f]{64}$/);
    assert.equal(createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex"), signature.slice(3));
  });

  it("rejects a bad signature", () => {
    const ts = NOW;
    const result = verifySlackSignature({
      signingSecret: SECRET,
      timestamp: ts,
      rawBody: body,
      signature: "v0=" + "ab".repeat(32),
      nowUnix: NOW,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "bad");
  });

  it("rejects a stale timestamp outside the 5-minute window", () => {
    const ts = NOW - (MAX_SKEW_SECS + 1);
    const signature = slackSignature(SECRET, ts, body);
    const result = verifySlackSignature({
      signingSecret: SECRET,
      timestamp: ts,
      rawBody: body,
      signature,
      nowUnix: NOW,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "stale");
  });
});

describe("allowlist", () => {
  it("parses comma-separated Slack user ids and denies everyone when empty", () => {
    const set = parseAllowlist("U1, U2  U3");
    assert.equal(set.size, 3);
    assert.equal(isAllowed("U2", set), true);
    assert.equal(isAllowed("U9", set), false);
    assert.equal(isAllowed("U1", parseAllowlist("")), false);
    assert.equal(isAllowed("U1", parseAllowlist(undefined)), false);
  });
});

describe("validation", () => {
  it("accepts a bound compose and computes unlock from a preset", () => {
    const fields = validateCompose({ state: composeState(), nowUnix: NOW });
    assert.equal(fields.recipientUserId, RECIPIENT);
    assert.equal(fields.readerWallet, WALLET);
    assert.equal(fields.bound, true);
    assert.equal(fields.unlockUnix, NOW + 3600);
    assert.equal(fields.text, "board pack for Friday");
  });

  it("rejects missing recipient, bad wallet, empty text, and oversize text", () => {
    assert.throws(() => validateCompose({ state: composeState({ recipient: "" }), nowUnix: NOW }), /RECIPIENT_REQUIRED/);
    assert.throws(() => parseWallet("not-a-wallet"), /INVALID_WALLET/);
    assert.equal(parseWallet(""), null);
    assert.throws(() => parseSecret(""), /TEXT_REQUIRED/);
    assert.throws(() => parseSecret("x".repeat(MAX_PLAINTEXT_BYTES + 1)), /TEXT_TOO_LONG/);
  });

  it("rejects unlock times that are too soon or too far, and accepts a custom duration", () => {
    assert.throws(() => parseUnlockAt({ presetSecs: 10, nowUnix: NOW }), /UNLOCK_TOO_SOON/);
    assert.throws(
      () => parseUnlockAt({ presetSecs: DOCUMENTED_CAPS.maxUnlockAfterCreateSecs + 1, nowUnix: NOW }),
      /UNLOCK_TOO_FAR/,
    );
    const custom = parseUnlockAt({ custom: "2h", nowUnix: NOW });
    assert.equal(custom.unlockUnix, NOW + 7200);
  });

  it("allows an unbound note when the wallet is omitted", () => {
    const fields = validateCompose({ state: composeState({ wallet: "" }), nowUnix: NOW });
    assert.equal(fields.bound, false);
    assert.equal(fields.readerWallet, null);
  });
});

describe("rpc refusal", () => {
  it("refuses mainnet RPC URLs and accepts a devnet https URL", () => {
    assert.throws(() => assertDevnetRpcUrl("https://api.mainnet-beta.solana.com"), /REFUSE_MAINNET/);
    assert.throws(() => loadConfig({ MEMODUE_RPC_URL: "https://mainnet.example.invalid" }), /REFUSE_MAINNET/);
    assert.equal(optionalDevnetRpcUrl(""), null);
    assert.equal(optionalDevnetRpcUrl("https://api.devnet.solana.com"), "https://api.devnet.solana.com");
  });
});

describe("redaction", () => {
  it("strips note fragments, Slack tokens, and secret fields from logs and errors", () => {
    // Slack-shaped example used only as redactor input, not as a bot-token fixture.
    const slackShapedExample = "xoxb-EXAMPLE-NOT-A-REAL-TOKEN";
    const text = redact(`open ${LINK} with ${slackShapedExample} and Bearer abc.def`);
    assert.equal(text.includes("SUPERSECRET_FRAGMENT"), false);
    assert.equal(text.includes("#k="), false);
    assert.match(text, /#<redacted>/);
    assert.equal(text.includes(slackShapedExample), false);
    assert.match(text, /xox\*<redacted>/);
    assert.match(text, /Bearer <redacted>/);
    const obj = redact({ link: LINK, account: ACCOUNT, token: BOT });
    assert.equal(obj.includes("SUPERSECRET_FRAGMENT"), false);
    assert.match(obj, /<redacted>/);
    const err = redactError(new Error(`failed to post ${LINK}`));
    assert.equal(err.message.includes("SUPERSECRET_FRAGMENT"), false);
    const withExtra = redact("the signing secret is visible", [SECRET]);
    assert.equal(withExtra.includes(SECRET), false);
  });
});


describe("modal views", () => {
  it("shows the approved plaintext warning above the secret field and in the field hint", () => {
    const view = composeView();
    assert.equal(view.callback_id, COMPOSE_CALLBACK);
    const opening = view.blocks[0];
    assert.equal(opening.type, "section");
    assert.equal(opening.text.text, COMPOSE_PRIVACY_WARNING);
    assert.equal(
      COMPOSE_PRIVACY_WARNING,
      "This is a Solana devnet test service. The text you type here is sent through Slack to the MemoDue Services process, which then seals the note. It is not encrypted in your browser first. Slack, workspace admins, and the person who runs the service may be able to see this text before it is sealed. Do not use this command for anything you cannot afford to have them see. After sealing, Slack can also read the DM that carries the link; bind the note to the recipient's wallet when you can.",
    );
    const secret = view.blocks.find((b) => b.block_id === "secret_block");
    assert.ok(secret, "secret_block missing");
    assert.equal(secret.hint.text, SECRET_FIELD_HINT);
    assert.equal(
      SECRET_FIELD_HINT,
      "Up to 4096 UTF-8 bytes (Slack's field may cap characters below that). This text passes through Slack and the MemoDue Services process before it is sealed.",
    );
    const dumped = JSON.stringify(view);
    assert.match(dumped, /not encrypted in your browser first/);
    assert.match(dumped, /passes through Slack and the MemoDue Services process before it is sealed/);
  });

  it("reminds on confirm that the secret is not sealed yet and labels the live fee as devnet SOL", () => {
    const view = confirmView({
      pendingId: "pend-1",
      userId: ALLOWED,
      channelId: "C_ROOM",
      summary: {
        recipientUserId: RECIPIENT,
        readerWallet: WALLET,
        bound: true,
        unlockUnix: NOW + 3600,
        unlockAt: new Date((NOW + 3600) * 1000).toISOString(),
      },
      quote: { feeLamports: 10_000_000, feeSol: 0.01, readFeeLamports: 10_000_000 },
    });
    assert.equal(view.callback_id, CONFIRM_CALLBACK);
    const text = view.blocks[0].text.text;
    assert.equal(text.startsWith(CONFIRM_PRIVACY_REMINDER), true);
    assert.equal(
      CONFIRM_PRIVACY_REMINDER,
      "The secret text has already passed through Slack and this service. It is not sealed until you confirm.",
    );
    assert.equal(text.includes("(0.01 devnet SOL)"), true);
    assert.equal(text.includes("(0.01 SOL)"), false);
    assert.match(text, /protocol costs, not a service price/);
    assert.equal(text.includes("board pack"), false);
    assert.equal(JSON.stringify(view).includes("#k="), false);
  });
});

describe("HTTP service", () => {
  let app;
  let port;
  let slack;
  let sdk;
  let log;

  async function boot(overrides = {}) {
    log = makeLogger();
    slack = mockSlack(overrides.slack);
    sdk = mockSdk(overrides.sdk);
    app = createApp({
      config: testConfig(overrides.config),
      slack,
      quote: sdk.quote,
      createAgentNote: sdk.createAgentNote,
      log,
      nowUnix: () => NOW,
      nowMs: () => NOW * 1000,
      pending: createPendingStore({ now: () => NOW * 1000 }),
      commandLimit: createRateLimiter({ windowMs: 10 * 60 * 1000, max: overrides.commandMax ?? 10, now: () => NOW * 1000 }),
      sealLimit: createRateLimiter({ windowMs: 10 * 60 * 1000, max: overrides.sealMax ?? 3, now: () => NOW * 1000 }),
    });
    port = await listen(app);
  }

  afterEach(async () => {
    if (app) await close(app);
    app = null;
  });

  it("GET /health returns 200 without secrets, links, or key material", async () => {
    await boot();
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.network, "solana-devnet");
    assert.equal(body.requiredGenesis, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    assert.equal(body.signingSecretConfigured, true);
    assert.equal(body.allowlistCount, 1);
    const dumped = JSON.stringify(body);
    assert.equal(dumped.includes(SECRET), false);
    assert.equal(dumped.includes(BOT), false);
    assert.equal(dumped.includes("SUPERSECRET"), false);
    assert.equal("link" in body, false);
    assert.deepEqual(body, healthPayload(testConfig()));
  });

  it("rejects slash commands with a bad or stale signature", async () => {
    await boot();
    const body = commandBody();
    const bad = await post(port, "/slack/commands", body, { signature: "v0=" + "cd".repeat(32) });
    assert.equal(bad.status, 401);
    const stale = await post(port, "/slack/commands", body, { ts: NOW - MAX_SKEW_SECS - 30 });
    assert.equal(stale.status, 401);
    assert.equal(slack.calls.viewsOpen.length, 0);
  });

  it("accepts a good signature and opens the compose modal for an allowlisted user", async () => {
    await boot();
    const body = commandBody();
    const res = await post(port, "/slack/commands", body);
    assert.equal(res.status, 200);
    assert.equal(slack.calls.viewsOpen.length, 1);
    assert.equal(slack.calls.viewsOpen[0].triggerId, "111.222.fff");
    assert.equal(slack.calls.viewsOpen[0].view.callback_id, "memodue_compose");
    const opened = slack.calls.viewsOpen[0].view;
    assert.equal(opened.blocks[0].text.text, COMPOSE_PRIVACY_WARNING);
    const secret = opened.blocks.find((b) => b.block_id === "secret_block");
    assert.equal(secret.hint.text, SECRET_FIELD_HINT);
  });

  it("refuses a user who is not on the allowlist without opening a modal", async () => {
    await boot();
    const res = await post(port, "/slack/commands", commandBody({ userId: OTHER }));
    assert.equal(res.status, 200);
    assert.match(res.json.text, /allowlist/i);
    assert.equal(slack.calls.viewsOpen.length, 0);
  });

  it("runs the confirm flow: quote, seal with reader, DM the link, ack the sender without the link", async () => {
    const created = [];
    await boot({
      sdk: {
        createAgentNote: async (args) => {
          created.push(args);
          return { account: ACCOUNT, link: LINK, unlockUnix: NOW + 3600, expiryUnix: NOW + 3600 + 86400 };
        },
      },
    });
    const opened = await post(port, "/slack/commands", commandBody());
    assert.equal(opened.status, 200);

    const composed = await post(port, "/slack/interactions", interactionBody(composePayload()));
    assert.equal(composed.status, 200);
    assert.equal(composed.json.response_action, "update");
    assert.equal(composed.json.view.callback_id, "memodue_confirm");
    assert.match(composed.json.view.blocks[0].text.text, /10,?000,?000 lamports/);
    assert.equal(composed.json.view.blocks[0].text.text.includes(CONFIRM_PRIVACY_REMINDER), true);
    assert.match(composed.json.view.blocks[0].text.text, /0\.01 devnet SOL/);
    assert.equal(JSON.stringify(composed.json).includes("board pack"), false);
    assert.equal(JSON.stringify(composed.json).includes("SUPERSECRET"), false);
    const meta = JSON.parse(composed.json.view.private_metadata);
    assert.ok(meta.pendingId);

    const confirmed = await post(port, "/slack/interactions", interactionBody(confirmPayload({ pendingId: meta.pendingId })));
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.response_action, "clear");
    await app.waitForIdle();

    assert.equal(created.length, 1);
    assert.equal(created[0].reader, WALLET);
    assert.equal(created[0].text, "board pack for Friday");
    assert.ok(created[0].unlockAt);

    const dm = slack.calls.chatPostMessage.find((c) => c.channel === `D_${RECIPIENT}`);
    assert.ok(dm, "recipient DM was not sent");
    assert.equal(dm.text.includes(LINK), true);
    assert.match(dm.text, /unlock/i);

    const ephemeral = slack.calls.chatPostEphemeral[0];
    assert.ok(ephemeral);
    assert.equal(ephemeral.user, ALLOWED);
    assert.equal(ephemeral.channel, "C_ROOM");
    assert.match(ephemeral.text, /NoteAccount111/);
    assert.equal(ephemeral.text.includes(LINK), false);
    assert.equal(ephemeral.text.includes("SUPERSECRET"), false);
    assert.equal(ephemeral.text.includes("#k="), false);
    assert.equal(app.pending.size(), 0);

    const dumped = log.lines.join("\n");
    assert.equal(dumped.includes("SUPERSECRET"), false);
    assert.equal(dumped.includes("board pack"), false);
    assert.equal(dumped.includes(BOT), false);
    assert.equal(dumped.includes(SECRET), false);
  });

  it("tells the sender the link was not delivered and was not stored if the DM fails after sealing", async () => {
    await boot({
      slack: {
        chatPostMessage: async ({ channel }) => {
          if (channel === `D_${RECIPIENT}`) {
            const err = new Error(`could not DM ${LINK}`);
            err.code = "SLACK_API";
            throw err;
          }
          return { ok: true };
        },
      },
    });
    const composed = await post(port, "/slack/interactions", interactionBody(composePayload()));
    const meta = JSON.parse(composed.json.view.private_metadata);
    const confirmed = await post(port, "/slack/interactions", interactionBody(confirmPayload({ pendingId: meta.pendingId })));
    assert.equal(confirmed.json.response_action, "clear");
    await app.waitForIdle();

    const ephemeral = slack.calls.chatPostEphemeral[0];
    assert.ok(ephemeral);
    assert.match(ephemeral.text, /not delivered/);
    assert.match(ephemeral.text, /not stored/);
    assert.equal(ephemeral.text.includes(LINK), false);
    assert.equal(ephemeral.text.includes("SUPERSECRET"), false);
    assert.equal(app.pending.size(), 0);
    const dumped = log.lines.join("\n");
    assert.equal(dumped.includes("SUPERSECRET"), false);
    assert.equal(dumped.includes(LINK.split("#")[1]), false);
  });

  it("returns field errors for invalid compose input and does not seal", async () => {
    const created = [];
    await boot({
      sdk: {
        createAgentNote: async (args) => {
          created.push(args);
          throw new Error("should not seal");
        },
      },
    });
    const res = await post(
      port,
      "/slack/interactions",
      interactionBody(composePayload({ state: composeState({ recipient: "" }) })),
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.response_action, "errors");
    assert.ok(res.json.errors.recipient_block);
    assert.equal(created.length, 0);
  });
});
