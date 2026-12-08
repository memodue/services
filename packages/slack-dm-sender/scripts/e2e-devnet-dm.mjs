#!/usr/bin/env node
/**
 * Devnet end-to-end: seal a MemoDue note and Slack-DM its secret link.
 * Reads the Slack bot token from ~/.secrets/memodue_slack_bot_token (or SLACK_BOT_TOKEN)
 * and the payer keypair from ~/.secrets/memodue-devnet-test.json (or MEMODUE_KEYPAIR).
 * Never prints tokens, keypairs, plaintext, or the #k= link fragment.
 *
 * Usage:
 *   node scripts/e2e-devnet-dm.mjs --recipient U0EXAMPLE01 --confirm
 *   node scripts/e2e-devnet-dm.mjs --recipient U0EXAMPLE01 --lock-seconds 120 --confirm
 *
 * Requires --confirm to spend devnet SOL and send a DM. Devnet only.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { loadOfficialSdk } from "../src/sdk-loader.mjs";
import { assertDevnetRpc } from "../src/config.mjs";
import { createSlackClient } from "../src/slack.mjs";
import { publicResult, redactText, containsSecret } from "../src/redact.mjs";
import { sealAndDm, RECOMMENDED_MIN_LOCK_SECS } from "../src/sender.mjs";

export const DEFAULT_TOKEN_PATH = resolve(homedir(), ".secrets/memodue_slack_bot_token");
export const DEFAULT_KEYPAIR_PATH = resolve(homedir(), ".secrets/memodue-devnet-test.json");
export const DEFAULT_RPC_URL = "https://api.devnet.solana.com";
export const DEFAULT_PLAINTEXT = "Memodue Slack DM sender devnet test. Harmless. No secrets.";
export const DEFAULT_COVER = "Devnet test note from the Slack DM sender package.";

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    recipient: null,
    confirm: false,
    lockSeconds: RECOMMENDED_MIN_LOCK_SECS,
    unlockAt: null,
    readerWallet: null,
    cover: DEFAULT_COVER,
    plaintext: DEFAULT_PLAINTEXT,
    rpcUrl: process.env.MEMODUE_RPC_URL || DEFAULT_RPC_URL,
    tokenPath: process.env.SLACK_BOT_TOKEN_FILE || DEFAULT_TOKEN_PATH,
    keypairPath: process.env.MEMODUE_KEYPAIR || DEFAULT_KEYPAIR_PATH,
    linkOut: null,
    cleanup: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--confirm") out.confirm = true;
    else if (a === "--recipient") out.recipient = next();
    else if (a === "--lock-seconds") out.lockSeconds = Number(next());
    else if (a === "--unlock-at") {
      out.unlockAt = next();
      out.lockSeconds = null;
    } else if (a === "--reader" || a === "--reader-wallet") out.readerWallet = next();
    else if (a === "--cover") out.cover = next();
    else if (a === "--plaintext") out.plaintext = next();
    else if (a === "--rpc") out.rpcUrl = next();
    else if (a === "--token-file") out.tokenPath = next();
    else if (a === "--keypair") out.keypairPath = next();
    else if (a === "--link-out") out.linkOut = next();
    else if (a === "--cleanup") out.cleanup = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

export function helpText() {
  return [
    "Devnet e2e: seal a MemoDue note and Slack-DM the link.",
    "Never prints tokens, keypairs, or the #k= fragment.",
    "",
    "  node scripts/e2e-devnet-dm.mjs --recipient U… --confirm",
    "",
    "Options:",
    "  --recipient <user id or email>   required",
    "  --confirm                        required to spend devnet SOL and send the DM",
    `  --lock-seconds <n>               default ${RECOMMENDED_MIN_LOCK_SECS} (protocol min 60; 120+ recommended)`,
    "  --unlock-at <ISO or unix>        instead of --lock-seconds",
    "  --reader <wallet>                bind the note to this Solana wallet (recommended)",
    "  --cover <text>                   short cover text in the DM (not the sealed body)",
    "  --plaintext <text>               sealed body (default is a harmless test note)",
    "  --rpc <url>                      devnet RPC (mainnet refused)",
    "  --token-file <path>              default ~/.secrets/memodue_slack_bot_token",
    "  --keypair <path>                 default ~/.secrets/memodue-devnet-test.json",
    "  --link-out <file>                mode-600 file for the secret link (default MEMODUE_LINK_DIR)",
    "  --cleanup                        delete the link file after a successful DM",
    "",
    "Token may also come from SLACK_BOT_TOKEN. Keypair path may come from MEMODUE_KEYPAIR.",
  ].join("\n");
}

export async function loadToken({ tokenPath, env = process.env } = {}) {
  if (env.SLACK_BOT_TOKEN) return String(env.SLACK_BOT_TOKEN);
  try {
    await warnIfWorldReadable(tokenPath);
    return (await readFile(tokenPath, "utf8")).trim();
  } catch (err) {
    if (err && err.code === "ENOENT") {
      const error = new Error(
        "Slack bot token not found. Set SLACK_BOT_TOKEN or create ~/.secrets/memodue_slack_bot_token (mode 600). Never pass the token as a flag.",
      );
      error.code = "needs-slack-token";
      throw error;
    }
    throw err;
  }
}

export async function warnIfWorldReadable(path) {
  try {
    const st = await stat(path);
    if ((st.mode & 0o077) !== 0) {
      logError(`warning: ${path} is more readable than mode 600; contents are not printed`);
    }
  } catch (err) {
    // Missing file is handled by the loader that actually needs it.
    if (err && err.code === "ENOENT") return;
  }
}

export function publicE2eResult(result) {
  return publicResult({
    ok: result?.ok ?? false,
    delivered: result?.delivered ?? false,
    network: "solana-devnet",
    account: result?.account ?? null,
    signatures: result?.signatures ?? null,
    unlockUnix: result?.unlockUnix ?? null,
    unlockAt: result?.unlockAt ?? null,
    slackChannel: result?.slackChannel ?? null,
    slackTs: result?.slackTs ?? null,
    slackUserId: result?.slackUserId ?? null,
    readerBound: result?.readerBound ?? false,
    warnings: result?.warnings ?? [],
    payer: result?.payer ?? null,
    linkFile: result?.linkFile ?? null,
    sealed: result?.sealed ?? null,
    cleanedUp: result?.cleanedUp ?? false,
    code: result?.code ?? null,
  });
}

function logLine(text, stream = process.stdout) {
  const safe = redactText(String(text));
  if (containsSecret(safe)) {
    stream.write("[redacted: output looked like it contained a secret]\n");
    return;
  }
  stream.write(safe.endsWith("\n") ? safe : `${safe}\n`);
}

function logError(text) {
  logLine(text, process.stderr);
}

export async function runE2e(opts, deps = {}) {
  const {
    loadSdk = loadOfficialSdk,
    slackFactory = createSlackClient,
    seal = sealAndDm,
    tokenLoader = loadToken,
  } = deps;

  assertDevnetRpc(opts.rpcUrl);
  if (!opts.recipient) {
    const err = new Error("INVALID_ARGUMENT: Pass --recipient <Slack user id or email>.");
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
  if (opts.confirm !== true) {
    const err = new Error(
      "CONFIRM_REQUIRED: This script spends devnet SOL and sends a Slack DM. Pass --confirm to proceed. Nothing was sent.",
    );
    err.code = "CONFIRM_REQUIRED";
    throw err;
  }

  await warnIfWorldReadable(opts.keypairPath);
  const token = await tokenLoader({ tokenPath: opts.tokenPath });
  const sdk = await loadSdk();
  const gateConfig = await sdk.loadAgentGateConfig();
  const payer = sdk.loadKeypair(opts.keypairPath);
  const payerAddress =
    payer?.publicKey?.toBase58?.() || payer?.publicKey?.toString?.() || null;

  const slack = slackFactory({ token });
  const result = await seal({
    plaintext: opts.plaintext,
    lockSeconds: opts.unlockAt ? null : opts.lockSeconds,
    unlockAt: opts.unlockAt || null,
    readerWallet: opts.readerWallet || null,
    recipient: opts.recipient,
    note: opts.cover,
    confirm: true,
    createAgentNote: sdk.createAgentNote,
    slack,
    payer,
    gateConfig,
    rpcUrl: opts.rpcUrl,
    linkOut: opts.linkOut || null,
    cleanup: opts.cleanup === true,
  });
  return { ...result, payer: payerAddress };
}

async function main() {
  let opts;
  try {
    opts = parseArgs();
  } catch (err) {
    logError(redactText(err.message || err));
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    logLine(helpText());
    return;
  }
  try {
    const result = publicE2eResult(await runE2e(opts));
    if (containsSecret(result)) {
      logError("refusing to print a result that looks like it contains a note link or token");
      process.exitCode = 1;
      return;
    }
    logLine(JSON.stringify(result, null, 2));
    if (!result.ok || !result.delivered) process.exitCode = 1;
  } catch (err) {
    const payload = err.publicResult ? publicE2eResult(err.publicResult) : null;
    if (payload) logLine(JSON.stringify(payload, null, 2));
    logError(redactText(err.message || err));
    process.exitCode = err.code === "CONFIRM_REQUIRED" || err.code === "INVALID_ARGUMENT" ? 2 : 1;
  }
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) main();
