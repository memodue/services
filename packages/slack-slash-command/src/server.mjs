/**
 * Start the Slack /memodue HTTP service. Devnet only. Not a deploy entry for Render
 * until a reviewed main commit is promoted to live after an approved deploy.
 */
import { createApp } from "./app.mjs";
import { loadConfig, redactExtras } from "./config.mjs";
import { createLogger, redactError } from "./redact.mjs";
import { loadOfficialSdk } from "./sdk-loader.mjs";
import { createSlackClient } from "./slack-api.mjs";

async function officialDeps(config, log) {
  const sdk = await loadOfficialSdk();
  const gateConfig = await sdk.loadAgentGateConfig();
  return {
    quote: (args = {}) => sdk.quote({ ...args, rpcUrl: config.memodueRpcUrl || undefined }),
    createAgentNote: async (args) => {
      const payer = sdk.loadKeypair(config.memodueKeypairPath);
      return sdk.createAgentNote({
        ...args,
        payer,
        gateConfig,
        rpcUrl: config.memodueRpcUrl || undefined,
      });
    },
    log,
  };
}

export async function start(env = process.env) {
  const config = loadConfig(env);
  const extras = redactExtras(config);
  const log = createLogger(extras);
  if (!config.slackSigningSecret || !config.slackBotToken) {
    throw new Error("SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN are required");
  }
  if (!config.memodueKeypairPath) {
    throw new Error("MEMODUE_KEYPAIR is required (path to a devnet keypair file)");
  }
  const deps = await officialDeps(config, log);
  const slack = createSlackClient({ token: config.slackBotToken, log });
  const app = createApp({
    config,
    slack,
    quote: deps.quote,
    createAgentNote: deps.createAgentNote,
    log,
  });
  await new Promise((resolve, reject) => {
    app.server.listen(config.port, () => resolve());
    app.server.on("error", reject);
  });
  const addr = app.server.address();
  log.info(`memodue slack slash command listening on port ${addr.port} (solana-devnet)`);
  return app;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  start().catch((err) => {
    const extras = redactExtras({ slackBotToken: process.env.SLACK_BOT_TOKEN, slackSigningSecret: process.env.SLACK_SIGNING_SECRET });
    console.error(redactError(err, extras).message);
    process.exit(1);
  });
}
