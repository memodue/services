/**
 * Server env. Devnet only. Secret values are never logged or returned.
 * Boot does not require secrets when SLACK_ENABLED and AUTO_REVEAL are false.
 */
import { optionalDevnetRpcUrl } from "../../slack-slash-command/src/rpc.mjs";
import { parseAllowlist } from "../../slack-slash-command/src/allowlist.mjs";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const DEFAULT_KEYPAIR_PATH = "/etc/secrets/memodue-keypair.json";
export const DEFAULT_READER_KEYPAIR_PATH = "/etc/secrets/memodue-reader-keypair.json";
export const DEFAULT_BIND_HOST = "0.0.0.0";

export function parseBool(value, defaultValue = false) {
  if (value == null || String(value).trim() === "") return defaultValue;
  const v = String(value).trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return defaultValue;
}

export function parsePositiveInt(value, defaultValue) {
  if (value == null || String(value).trim() === "") return defaultValue;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : defaultValue;
}

export function loadServerConfig(env = process.env) {
  const cluster = String(env.MEMODUE_NETWORK || env.MEMODUE_CLUSTER || env.CLUSTER || "").toLowerCase();
  if (cluster.includes("mainnet")) {
    const err = new Error("REFUSE_MAINNET: MEMODUE_NETWORK/CLUSTER looks like mainnet. This service is devnet only.");
    err.code = "REFUSE_MAINNET";
    throw err;
  }
  const rpcUrl = optionalDevnetRpcUrl(env.MEMODUE_RPC_URL);
  const slackEnabled = parseBool(env.SLACK_ENABLED, false);
  const autoReveal = parseBool(env.AUTO_REVEAL, false);
  const interval = Number(env.AUTO_REVEAL_INTERVAL_MS);
  const port = env.PORT != null && String(env.PORT).trim() !== "" ? Number(env.PORT) : 3000;
  if (!Number.isFinite(port) || port < 0) {
    const err = new Error("PORT must be a valid port number");
    err.code = "INVALID_PORT";
    throw err;
  }
  return {
    port,
    host: env.HOST ? String(env.HOST).trim() : DEFAULT_BIND_HOST,
    overviewToken: env.OVERVIEW_TOKEN ? String(env.OVERVIEW_TOKEN) : "",
    slackEnabled,
    autoReveal,
    // Public bid-box routes (GET /bidbox/:id/quote-round.json, POST /bidbox/:id/bids). Off by default.
    bidboxPublicRoutes: parseBool(env.BIDBOX_PUBLIC_ROUTES, false),
    bidboxMaxBidsPerQuoteRound: parsePositiveInt(env.BIDBOX_MAX_BIDS_PER_QUOTE_ROUND, 200),
    bidboxRateLimitPerMin: parsePositiveInt(env.BIDBOX_RATE_LIMIT_PER_MIN, 30),
    bidboxMaxBidsPerBidder: parsePositiveInt(env.BIDBOX_MAX_BIDS_PER_BIDDER, 5),
    bidboxMaxBidsPerClient: parsePositiveInt(env.BIDBOX_MAX_BIDS_PER_CLIENT, 10),
    bidboxMaxConcurrentChecks: Math.max(1, parsePositiveInt(env.BIDBOX_MAX_CONCURRENT_CHECKS, 4)),
    // Opt-in one-off log of address headers (first 5 requests) to confirm the client-IP source.
    bidboxDebugHeaders: parseBool(env.BIDBOX_DEBUG_HEADERS, false),
    autoRevealIntervalMs: Number.isFinite(interval) && interval >= 1000 ? interval : 30_000,
    bidboxDir: env.BIDBOX_DIR ? String(env.BIDBOX_DIR).trim() : "./bidbox-data",
    linkDir: env.MEMODUE_LINK_DIR ? String(env.MEMODUE_LINK_DIR).trim() : "./slack-dm-links",
    memodueKeypairPath: env.MEMODUE_KEYPAIR ? String(env.MEMODUE_KEYPAIR).trim() : "",
    memodueReaderKeypairPath: env.MEMODUE_READER_KEYPAIR
      ? String(env.MEMODUE_READER_KEYPAIR).trim()
      : env.MEMODUE_KEYPAIR
        ? String(env.MEMODUE_KEYPAIR).trim()
        : "",
    memodueRpcUrl: rpcUrl,
    slackBotToken: env.SLACK_BOT_TOKEN || "",
    slackSigningSecret: env.SLACK_SIGNING_SECRET || "",
    allowedUsersRaw: env.MEMODUE_SLASH_ALLOWED_USERS || "",
    allowedUsers: parseAllowlist(env.MEMODUE_SLASH_ALLOWED_USERS),
    storageKind: env.MEMODUE_STORAGE || "disk",
  };
}

export function slashEnvFrom(config, env = process.env) {
  return {
    ...env,
    PORT: String(config.port),
    SLACK_BOT_TOKEN: config.slackBotToken,
    SLACK_SIGNING_SECRET: config.slackSigningSecret,
    MEMODUE_KEYPAIR: config.memodueKeypairPath,
    MEMODUE_RPC_URL: config.memodueRpcUrl || "",
    MEMODUE_SLASH_ALLOWED_USERS: config.allowedUsersRaw,
    BIDBOX_DIR: config.bidboxDir,
    MEMODUE_LINK_DIR: config.linkDir,
  };
}

/**
 * Which secrets each mode needs. "boot" is required to start the process.
 * Slack-off + AUTO_REVEAL=false (the Blueprint default): boot requires none.
 */
export function secretsForMode(config) {
  const slack = Boolean(config?.slackEnabled);
  const reveal = Boolean(config?.autoReveal);
  return {
    boot: [],
    overview: ["OVERVIEW_TOKEN"],
    slack: slack ? ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"] : [],
    keypair: slack || reveal ? ["MEMODUE_KEYPAIR"] : [],
    readerKeypair: reveal ? ["MEMODUE_READER_KEYPAIR or MEMODUE_KEYPAIR"] : [],
  };
}

/** A full 40-char hex sha, lower-cased, or null. Anything else is dropped. */
export function normaliseCommit(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(v) ? v : null;
}

export function healthPayload(config, extras = {}) {
  return {
    ok: true,
    service: "memodue-services",
    network: "solana-devnet",
    requiredGenesis: DEVNET_GENESIS,
    rpcPolicy: "devnet-only",
    rpcConfigured: Boolean(config?.memodueRpcUrl),
    slackEnabled: Boolean(config?.slackEnabled),
    slackConfigured: Boolean(config?.slackEnabled && config?.slackSigningSecret && config?.slackBotToken),
    keypairPathConfigured: Boolean(config?.memodueKeypairPath),
    readerKeypairPathConfigured: Boolean(config?.memodueReaderKeypairPath),
    overviewAuthConfigured: Boolean(config?.overviewToken),
    autoReveal: Boolean(config?.autoReveal),
    bidboxPublicRoutes: Boolean(config?.bidboxPublicRoutes),
    storage: extras.storage || { kind: config?.storageKind || "disk" },
    quoteReachable: extras.quoteReachable ?? "not-probed",
    // Deployed git commit (Render sets RENDER_GIT_COMMIT). A public sha is not a
    // secret. It lets post-deploy checks confirm which commit is serving.
    commit: normaliseCommit(extras.commit),
  };
}
