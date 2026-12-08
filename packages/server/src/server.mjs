/**
 * Start the combined Memodue service. Devnet only. Do not run against mainnet.
 * Binds listen(PORT, "0.0.0.0") so Render can reach the process.
 * Slack secrets and keypairs are not required at boot when SLACK_ENABLED and
 * AUTO_REVEAL are false. Keypairs are loaded lazily on first seal or reveal.
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import { createSlackClient } from "../../slack-slash-command/src/slack-api.mjs";
import { loadOfficialSdk } from "../../slack-slash-command/src/sdk-loader.mjs";
import { createLogger, redactError } from "../../slack-slash-command/src/redact.mjs";
import { loadServerConfig } from "./config.mjs";
import { createMemodueApp } from "./app.mjs";
import { createScheduler } from "./scheduler.mjs";
import { defaultOpenAndTally } from "./open-and-tally.mjs";
import { persistLink } from "./persist-link.mjs";
import { makeChainVerifier } from "../../bid-box/src/delivery.mjs";
import { makeGetTransaction } from "../../bid-box/src/box.mjs";
import { loadOfficialSdk as loadBidBoxSdk } from "../../bid-box/src/sdk-loader.mjs";

export function applyStorageEnv(config, env = process.env) {
  env.BIDBOX_DIR = config.bidboxDir;
  env.MEMODUE_LINK_DIR = config.linkDir;
  return env;
}

/**
 * Official SDK + keypair are loaded on first use, not at process start.
 */
export function lazyOfficialDeps(config, { log, env = process.env } = {}) {
  let loaded = null;
  async function ensure() {
    if (loaded) return loaded;
    const sdk = await loadOfficialSdk();
    const gateConfig = await sdk.loadAgentGateConfig();
    loaded = { sdk, gateConfig };
    return loaded;
  }
  return {
    quote: async (args = {}) => {
      const { sdk, gateConfig } = await ensure();
      return sdk.quote({ ...args, gateConfig, rpcUrl: config.memodueRpcUrl || undefined });
    },
    createAgentNote: async (args = {}) => {
      const { sdk, gateConfig } = await ensure();
      if (!config.memodueKeypairPath) {
        const err = new Error("MEMODUE_KEYPAIR is required to seal (path to a secret file). It is not read at boot.");
        err.code = "needs-wallet";
        throw err;
      }
      const payer = sdk.loadKeypair(config.memodueKeypairPath);
      const created = await sdk.createAgentNote({
        ...args,
        payer,
        gateConfig,
        rpcUrl: config.memodueRpcUrl || undefined,
      });
      if (created?.link) {
        persistLink(created.link, { linkDir: config.linkDir, env, account: created.account });
      }
      return created;
    },
    log,
  };
}

/**
 * Read-only chain check for hosted bid delivery. The official SDK and an RPC connection are opened
 * per call and closed after it. No keypair is loaded and nothing is spent: it only reads the note
 * account and the create transaction. Never runs at boot.
 */
export function lazyChainVerifier(config, { loadSdk = loadBidBoxSdk } = {}) {
  return async (args) => {
    const loaded = await loadSdk();
    try {
      const gateConfig = await loaded.sdk.loadAgentGateConfig();
      const rpc = config.memodueRpcUrl ? { rpcUrl: config.memodueRpcUrl } : {};
      const { connection } = await loaded.connectAgentRpc({ ...rpc });
      const verify = makeChainVerifier({
        noteStatus: loaded.sdk.noteStatus,
        getTransaction: makeGetTransaction(connection),
        gateConfig,
        rpcUrl: config.memodueRpcUrl || null,
      });
      return await verify(args);
    } finally {
      try {
        loaded.sdk.closeAgentRpc?.();
      } catch {
        // ignore
      }
    }
  };
}

export async function startServer({ env = process.env, listen = true, hooks = {} } = {}) {
  const config = loadServerConfig(env);
  applyStorageEnv(config, env);
  const log = hooks.log || createLogger(
    [config.slackBotToken, config.slackSigningSecret, config.overviewToken].filter((s) => s && s.length >= 4),
  );

  if (config.slackEnabled && (!config.slackSigningSecret || !config.slackBotToken)) {
    const err = new Error("SLACK_ENABLED is true, so SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN are required. Nothing was started.");
    err.code = "SLACK_SECRETS_REQUIRED";
    throw err;
  }

  const official = hooks.official || (config.slackEnabled ? lazyOfficialDeps(config, { log, env }) : null);
  const slack = hooks.slack || (config.slackEnabled ? createSlackClient({ token: config.slackBotToken, log }) : null);
  const openAndTally =
    hooks.openAndTally ||
    (config.autoReveal
      ? (quoteRound) =>
          defaultOpenAndTally(quoteRound, {
            baseDir: config.bidboxDir,
            env,
            rpcUrl: config.memodueRpcUrl,
          })
      : null);

  const app = await createMemodueApp({
    env,
    config,
    log,
    slack,
    quote: official?.quote,
    createAgentNote: official?.createAgentNote,
    openAndTally,
    scheduler: createScheduler({
      enabled: config.autoReveal,
      intervalMs: config.autoRevealIntervalMs,
      bidboxDir: config.bidboxDir,
      openAndTally,
      log,
      nowUnix: hooks.nowUnix,
    }),
    nowUnix: hooks.nowUnix,
    nowMs: hooks.nowMs,
    noteStatus: hooks.noteStatus,
    getTransaction: hooks.getTransaction,
    gateConfig: hooks.gateConfig,
    buildOverview: hooks.buildOverview,
    verifyChain: hooks.verifyChain || (config.bidboxPublicRoutes ? lazyChainVerifier(config) : null),
  });

  const server = http.createServer((req, res) => {
    app.handle(req, res);
  });

  if (listen) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : config.port;
    log.info(`memodue-services listening on ${config.host}:${port} (devnet)`);
    if (config.autoReveal) {
      app.scheduler.start();
      log.info("AUTO_REVEAL is on; reveal ticks will pay MemoDue read fees");
    }
  }

  const shutdown = () => {
    app.scheduler.stop();
    server.close();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return { server, app, shutdown, config };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  startServer().catch((err) => {
    const e = redactError(err);
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
