/**
 * Env-only config. Refuse mainnet RPC URLs. Keypairs are paths, never values.
 */
import { redactText } from "./redact.mjs";

export function isMainnetRpcUrl(rpcUrl) {
  if (rpcUrl == null || String(rpcUrl).trim() === "") return false;
  return /mainnet/i.test(String(rpcUrl));
}

export function assertDevnetRpc(rpcUrl) {
  if (isMainnetRpcUrl(rpcUrl)) {
    const err = new Error(
      "MAINNET_REFUSED: MEMODUE_RPC_URL looks like a mainnet endpoint. This package is devnet (test network) only.",
    );
    err.code = "MAINNET_REFUSED";
    throw err;
  }
}

export function loadConfig(env = process.env) {
  const rpcUrl = env.MEMODUE_RPC_URL ? String(env.MEMODUE_RPC_URL).trim() : null;
  assertDevnetRpc(rpcUrl);
  return {
    slackBotToken: env.SLACK_BOT_TOKEN ? String(env.SLACK_BOT_TOKEN) : null,
    keypairPath: env.MEMODUE_KEYPAIR ? String(env.MEMODUE_KEYPAIR).trim() : null,
    rpcUrl: rpcUrl || null,
  };
}

export function requireSlackToken(config) {
  if (!config?.slackBotToken) {
    const err = new Error("Set SLACK_BOT_TOKEN in the environment. Never pass a token as a tool argument.");
    err.code = "needs-slack-token";
    throw err;
  }
  return config.slackBotToken;
}

export function requireKeypairPath(config) {
  if (!config?.keypairPath) {
    const err = new Error("Set MEMODUE_KEYPAIR (path to a devnet keypair file). Never pass a keypair as a tool argument.");
    err.code = "needs-wallet";
    throw err;
  }
  return config.keypairPath;
}

export function safeErrorMessage(err) {
  return redactText(err?.message || String(err));
}
