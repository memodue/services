/**
 * Environment config. Values come from the host; this module never logs them.
 */
import { parseAllowlist } from "./allowlist.mjs";
import { optionalDevnetRpcUrl } from "./rpc.mjs";

export function loadConfig(env = process.env) {
  const rpcUrl = optionalDevnetRpcUrl(env.MEMODUE_RPC_URL);
  const allowedUsers = parseAllowlist(env.MEMODUE_SLASH_ALLOWED_USERS);
  return {
    port: Number(env.PORT) || 3000,
    slackBotToken: env.SLACK_BOT_TOKEN || "",
    slackSigningSecret: env.SLACK_SIGNING_SECRET || "",
    memodueKeypairPath: env.MEMODUE_KEYPAIR || "",
    memodueRpcUrl: rpcUrl,
    allowedUsers,
  };
}

export function redactExtras(config) {
  return [config?.slackBotToken, config?.slackSigningSecret].filter((s) => s && s.length >= 4);
}

export function healthPayload(config) {
  return {
    ok: true,
    service: "memodue-slack-slash-command",
    network: "solana-devnet",
    requiredGenesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    rpcPolicy: "devnet-only",
    rpcConfigured: Boolean(config?.memodueRpcUrl),
    signingSecretConfigured: Boolean(config?.slackSigningSecret),
    botTokenConfigured: Boolean(config?.slackBotToken),
    keypairPathConfigured: Boolean(config?.memodueKeypairPath),
    allowlistCount: config?.allowedUsers instanceof Set ? config.allowedUsers.size : 0,
    quoteReachable: "not-probed",
  };
}
