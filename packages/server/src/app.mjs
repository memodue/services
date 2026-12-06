/**
 * Combined Memodue HTTP service (devnet only).
 * Routes: GET /healthz and /health, GET /bidbox, GET /bidbox/overview.json,
 * POST /slack/commands and /slack/interactions (alias POST /slack/command).
 * Public bid-box routes, only when BIDBOX_PUBLIC_ROUTES=true (default false, otherwise 404):
 *   GET  /bidbox/:id/quote-round.json   public terms of one sealed quote round. No token, no amounts, no secrets.
 *   POST /bidbox/:id/bids           a bidder hands in a signed, chain-checked sealed bid.
 * Request bodies and secret links are never logged.
 * When SLACK_ENABLED is false (the default), every Slack path returns 404
 * and the process starts with no Slack secrets.
 */
import { buildOverview } from "../../bid-box/src/overview.mjs";
import { createConcurrencyGate, fileDelivery } from "../../bid-box/src/delivery.mjs";
import { publicQuoteRoundView } from "../../bid-box/src/public-view.mjs";
import { loadQuoteRoundFile, loadOpened } from "../../bid-box/src/store.mjs";
import { redactText } from "../../bid-box/src/redact.mjs";
import { createApp as createSlashApp } from "../../slack-slash-command/src/app.mjs";
import { loadConfig as loadSlashConfig } from "../../slack-slash-command/src/config.mjs";
import { createLogger, redactError } from "../../slack-slash-command/src/redact.mjs";
import { checkOverviewAuth, unauthorizedHeaders } from "./auth.mjs";
import { healthPayload, loadServerConfig, slashEnvFrom } from "./config.mjs";
import { renderOverviewPage } from "./overview-page.mjs";
import { clientKey, createHeaderDebugger, createRateLimiter } from "./rate-limit.mjs";
import { createScheduler } from "./scheduler.mjs";
import { securityHeaders } from "./security-headers.mjs";
import { createStorage } from "./storage.mjs";

const QUOTE_ROUND_ROUTE = /^\/bidbox\/([A-Za-z0-9_-]{8,64})\/(quote-round\.json|bids)$/;
const MAX_BODY_BYTES = 16 * 1024;
const ERROR_STATUS = {
  UNKNOWN_QUOTE_ROUND: 404,
  ALREADY_FILED: 409,
  DELIVERY_CLOSED: 409,
  QUOTE_ROUND_FULL: 409,
  BAD_SIGNATURE: 403,
  INVALID_BID: 422,
  VERIFY_UNAVAILABLE: 503,
  BODY_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  CLIENT_LIMIT: 429,
  BIDDER_LIMIT: 409,
  BUSY: 503,
  METHOD_NOT_ALLOWED: 405,
};

/** Codes whose messages are written by bid-box or this file and are safe to show a caller. */
const CLIENT_CODES = new Set([
  ...Object.keys(ERROR_STATUS),
  "INVALID_ARGUMENT",
  "INVALID_JSON",
  "WRONG_QUOTE_ROUND",
  "LINK_ACCOUNT_MISMATCH",
  "LINK_NOT_BOUND_TO_REQUESTER",
  "REQUESTER_BLOCKED",
]);

function apiError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Read a small JSON body. Parse errors never echo the input (it may hold a secret link). */
async function readJsonBody(req) {
  const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw apiError("UNSUPPORTED_MEDIA_TYPE", "send Content-Type: application/json");
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw apiError("BODY_TOO_LARGE", `body is larger than ${MAX_BODY_BYTES} bytes`);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw apiError("BODY_TOO_LARGE", `body is larger than ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw apiError("INVALID_JSON", "the body is not a JSON object");
  }
}

const SLACK_PATHS = new Set(["/slack/command", "/slack/commands", "/slack/interactions"]);

function send(res, status, body, contentType = "application/json; charset=utf-8", extraHeaders = {}) {
  const payload = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const headers = {
    "content-type": contentType,
    ...securityHeaders(contentType),
    ...extraHeaders,
  };
  // cache-control: no-store is in securityHeaders; extraHeaders may override it.
  if (res.req?.method === "HEAD") {
    headers["content-length"] = String(Buffer.byteLength(payload));
    res.writeHead(status, headers);
    res.end();
    return;
  }
  res.writeHead(status, headers);
  res.end(payload);
}

export async function createMemodueApp(options = {}) {
  const env = options.env || process.env;
  const config = options.config || loadServerConfig(env);
  const storage = options.storage || createStorage(config);
  if (options.ensureStorage !== false) await storage.ensure();
  const extras = [config.slackBotToken, config.slackSigningSecret, config.overviewToken].filter((s) => s && s.length >= 4);
  const log = options.log || createLogger(extras);
  const bidboxDir = storage.paths.bidboxDir;

  let slackApp = null;
  if (config.slackEnabled) {
    slackApp = options.slackApp || createSlashApp({
      config: loadSlashConfig(slashEnvFrom(config, env)),
      slack: options.slack,
      quote: options.quote,
      createAgentNote: options.createAgentNote,
      log,
      nowUnix: options.nowUnix,
      nowMs: options.nowMs,
    });
  }

  const scheduler = options.scheduler || createScheduler({
    enabled: config.autoReveal,
    intervalMs: config.autoRevealIntervalMs,
    bidboxDir,
    nowUnix: options.nowUnix || (() => Math.floor(Date.now() / 1000)),
    openAndTally: options.openAndTally,
    log,
  });

  const getLimiter = createRateLimiter({ max: config.bidboxRateLimitPerMin * 4, now: options.nowMs });
  const postLimiter = createRateLimiter({ max: config.bidboxRateLimitPerMin, now: options.nowMs });
  const checkGate = options.checkGate || createConcurrencyGate({ max: config.bidboxMaxConcurrentChecks });
  const clientCounts = new Map(); // "<quoteRoundId>|<client>" -> bids filed since start; memory only
  const headerDebug = createHeaderDebugger({ enabled: config.bidboxDebugHeaders, log });

  function sendApiError(res, err) {
    const code = typeof err?.code === "string" ? err.code : null;
    // Only errors with a code from the bid-box allow-list are shown. Anything else (file system,
    // network, bugs) is a 500 with no detail.
    if (!code || !CLIENT_CODES.has(code)) {
      log.error(redactError(err, extras));
      send(res, 500, { ok: false, code: "INTERNAL", message: "internal error" });
      return;
    }
    const message = redactText(String(err.message).replace(new RegExp(`^${code}: `), "")).slice(0, 300);
    send(res, ERROR_STATUS[code] ?? 400, { ok: false, code, message });
  }

  async function handleQuoteRoundRoute(req, res, id, kind) {
    const isGet = req.method === "GET" || req.method === "HEAD";
    try {
      if (kind === "quote-round.json" ? !isGet : req.method !== "POST") {
        send(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", message: kind === "bids" ? "use POST" : "use GET" }, "application/json; charset=utf-8", { allow: kind === "bids" ? "POST" : "GET, HEAD" });
        return;
      }
      const limiter = kind === "bids" ? postLimiter : getLimiter;
      headerDebug.note(req);
      const key = clientKey(req);
      const verdict = limiter.take(key);
      if (!verdict.ok) {
        send(res, 429, { ok: false, code: "RATE_LIMITED", message: "too many requests; slow down" }, "application/json; charset=utf-8", { "retry-after": String(verdict.retryAfterSecs) });
        return;
      }
      const nowUnix = options.nowUnix ? options.nowUnix() : Math.floor(Date.now() / 1000);
      let quoteRound;
      try {
        quoteRound = await loadQuoteRoundFile(bidboxDir, id);
      } catch {
        throw apiError("UNKNOWN_QUOTE_ROUND", "no such sealed quote round on this host");
      }
      if (kind === "quote-round.json") {
        const opened = await loadOpened(bidboxDir, quoteRound);
        send(res, 200, publicQuoteRoundView(quoteRound, { nowUnix, opened: opened ? {} : null }));
        return;
      }
      const body = await readJsonBody(req);
      const result = await fileDelivery({
        quoteRound,
        receipt: body.receipt,
        link: body.link,
        signature: body.signature,
        baseDir: bidboxDir,
        verifyChain: options.verifyChain || null,
        maxBids: config.bidboxMaxBidsPerQuoteRound,
        maxPerBidder: config.bidboxMaxBidsPerBidder,
        client: { key, max: config.bidboxMaxBidsPerClient, counts: clientCounts },
        checkGate,
        log,
        nowUnix,
      });
      log.info(`bid filed for ${id} (replay=${result.delivery.idempotentReplay})`);
      send(res, 200, result);
    } catch (err) {
      if (kind === "bids" && err?.code) log.info(`bid refused for ${id}: ${String(err.code).slice(0, 40)}`);
      sendApiError(res, err);
    }
  }

  async function handleOverview(req, res, { json }) {
    if (!config.overviewToken) {
      send(res, 503, { error: "overview auth is not configured" });
      return;
    }
    const auth = checkOverviewAuth(req, config.overviewToken);
    if (!auth.ok) {
      send(res, 401, { error: "unauthorized" }, "application/json; charset=utf-8", unauthorizedHeaders());
      return;
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chain = url.searchParams.get("chain") === "1" || url.searchParams.get("chain") === "true";
    const nowUnix = options.nowUnix ? options.nowUnix() : Math.floor(Date.now() / 1000);
    const overview = options.buildOverview
      ? await options.buildOverview({ baseDir: bidboxDir, chain, nowUnix })
      : await buildOverview({
          baseDir: bidboxDir,
          chain,
          nowUnix,
          noteStatus: options.noteStatus || null,
          getTransaction: options.getTransaction || null,
          gateConfig: options.gateConfig || null,
          rpcUrl: config.memodueRpcUrl,
        });
    if (json) {
      send(res, 200, overview);
      return;
    }
    send(res, 200, renderOverviewPage(overview), "text/html; charset=utf-8");
  }

  async function handle(req, res) {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const path = url.pathname;
      const isGet = req.method === "GET" || req.method === "HEAD";
      if (isGet && (path === "/healthz" || path === "/health")) {
        const storageHealth = await storage.health();
        send(res, 200, healthPayload(config, { storage: storageHealth, commit: env.RENDER_GIT_COMMIT }));
        return;
      }
      if (isGet && path === "/bidbox/overview.json") {
        await handleOverview(req, res, { json: true });
        return;
      }
      if (isGet && (path === "/bidbox" || path === "/bidbox/")) {
        await handleOverview(req, res, { json: false });
        return;
      }
      if (config.bidboxPublicRoutes) {
        const m = QUOTE_ROUND_ROUTE.exec(path);
        if (m) {
          await handleQuoteRoundRoute(req, res, m[1], m[2]);
          return;
        }
      }
      if (req.method === "POST" && SLACK_PATHS.has(path)) {
        if (!config.slackEnabled || !slackApp) {
          send(res, 404, { error: "not found" });
          return;
        }
        if (path === "/slack/command") {
          req.url = "/slack/commands" + url.search;
        }
        await slackApp.handle(req, res);
        return;
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      log.error(redactError(err, extras));
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    }
  }

  return {
    handle,
    config,
    storage,
    scheduler,
    slackEnabled: Boolean(config.slackEnabled),
    waitForIdle() {
      return slackApp?.waitForIdle?.() ?? Promise.resolve();
    },
  };
}
