#!/usr/bin/env node
/**
 * Short devnet check: seal a reader-bound note and deliver the link by Slack DM.
 *
 *   sender   = MEMODUE_E2E_SENDER (default ~/.secrets/memodue-devnet-test.json)
 *   reader   = MEMODUE_E2E_READER (default the existing throwaway
 *              ~/.secrets/key-release-recipient-20261205005927.json)
 *   Slack    = MEMODUE_E2E_SLACK_TO (Slack user id or email; required, no default)
 *   token    = SLACK_BOT_TOKEN or ~/.secrets/memodue_slack_bot_token (never printed)
 *
 * Does not pre-fund the reader (the recipient pays the later read). Lock is at least 120 s.
 * Prints the note account, create signature, Slack ts and the link-file path.
 * Never prints keys, the Slack token, the secret, or #k= fragments.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const CLI = join(pkg, "src/cli.mjs");
const SECRETS = join(homedir(), ".secrets");
const SENDER_KEY = process.env.MEMODUE_E2E_SENDER || join(SECRETS, "memodue-devnet-test.json");
const READER_KEY = process.env.MEMODUE_E2E_READER || join(SECRETS, "key-release-recipient-20261205005927.json");
const SLACK_TO = process.env.MEMODUE_E2E_SLACK_TO;
if (!SLACK_TO) throw new Error("Set MEMODUE_E2E_SLACK_TO to a Slack user id or email");
const TOKEN_FILE = process.env.MEMODUE_E2E_SLACK_TOKEN_FILE || join(SECRETS, "memodue_slack_bot_token");
const RPC = process.env.MEMODUE_RPC_URL || "https://api.devnet.solana.com";
const LOCK = process.env.MEMODUE_E2E_LOCK || "120s";

if (/mainnet/i.test(RPC)) throw new Error("devnet only");
if (!existsSync(SENDER_KEY)) throw new Error("sender keypair file not found");
if (!existsSync(READER_KEY)) throw new Error("reader keypair file not found");

const slackToken = process.env.SLACK_BOT_TOKEN || (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : "");
if (!slackToken) throw new Error("Set SLACK_BOT_TOKEN or provide ~/.secrets/memodue_slack_bot_token");

const { base58Encode } = await import(new URL("../src/wallet.mjs", import.meta.url));
const readerSecret = JSON.parse(readFileSync(READER_KEY, "utf8"));
const readerAddr = base58Encode(Uint8Array.from(readerSecret).slice(32));

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const work = join(SECRETS, `key-release-e2e-dm-${stamp}`);
mkdirSync(work, { recursive: true, mode: 0o700 });
chmodSync(work, 0o700);

const env = {
  ...process.env,
  MEMODUE_RPC_URL: RPC,
  MEMODUE_KEYPAIR: SENDER_KEY,
  MEMODUE_READER_KEYPAIR: READER_KEY,
  SLACK_BOT_TOKEN: slackToken,
};

function cli(args) {
  const r = spawnSync("node", [CLI, ...args], { env, encoding: "utf8", timeout: 180_000 });
  let body = null;
  try {
    body = JSON.parse((r.stdout || "").trim().split("\n").filter(Boolean).pop() || "null");
  } catch {
    /* not JSON */
  }
  let errBody = null;
  try {
    errBody = JSON.parse((r.stderr || "").trim().split("\n").filter(Boolean).pop() || "null");
  } catch {
    /* not JSON */
  }
  const blob = `${r.stdout || ""}\n${r.stderr || ""}`;
  if (/#k=/.test(blob) || /xox[abposr]-/i.test(blob)) {
    throw new Error("refusing to continue: CLI output looked like it contained a link fragment or token");
  }
  return { code: r.status, body, errBody, stderrTail: (r.stderr || "").trim().split("\n").slice(-3).join(" | ") };
}

console.log(`network: devnet   rpc: ${new URL(RPC).host}`);
console.log(`reader wallet: ${readerAddr}`);
console.log(`slack recipient: ${SLACK_TO}`);

const quoted = cli(["quote"]);
if (quoted.code !== 0 || !quoted.body?.ok) {
  console.log(`FAIL  quote  (${quoted.errBody ? JSON.stringify(quoted.errBody) : quoted.stderrTail})`);
  process.exit(1);
}
console.log(`PASS  quote (caps from ${quoted.body.capsSource})`);

const secret = `e2e-dm-${randomBytes(18).toString("hex")}`;
const secretFile = join(work, "secret.in");
writeFileSync(secretFile, secret, { mode: 0o600 });
const linkFile = join(work, "note.link");

const sealed = cli([
  "seal",
  "--reader",
  readerAddr,
  "--in",
  LOCK,
  "--readable",
  "2h",
  "--secret-file",
  secretFile,
  "--link-out",
  linkFile,
  "--dm",
  SLACK_TO,
  "--cover",
  "Devnet key-release test (reader-bound). The link is in this DM.",
  "--confirm",
]);

if (sealed.code !== 0 || !sealed.body?.ok || !sealed.body.delivered) {
  const detail = sealed.body || sealed.errBody || { error: sealed.stderrTail, code: sealed.code };
  console.log(`FAIL  seal+dm  ${JSON.stringify({ ok: detail.ok, sealed: detail.sealed, delivered: detail.delivered, code: detail.code, account: detail.account, linkFile: detail.linkFile, error: detail.error })}`);
  process.exit(1);
}

const st = statSync(linkFile);
if ((st.mode & 0o777) !== 0o600) {
  console.log("FAIL  link file is not mode 600");
  process.exit(1);
}
const link = readFileSync(linkFile, "utf8").trim();
if (!link.includes(`&r=${readerAddr}`)) {
  console.log("FAIL  link file is not bound to the reader wallet");
  process.exit(1);
}
if (JSON.stringify(sealed.body).includes("#k=") || JSON.stringify(sealed.body).includes(secret)) {
  console.log("FAIL  seal result leaked a link or the secret");
  process.exit(1);
}

console.log("PASS  sealed and Slack DM delivered");
console.log(`note account: ${sealed.body.account}`);
console.log(`create signatures: ${JSON.stringify(sealed.body.signatures)}`);
console.log(`unlock: ${sealed.body.unlockAt} (unix ${sealed.body.unlockUnix})`);
console.log(`slack channel: ${sealed.body.slackChannel}`);
console.log(`slack ts: ${sealed.body.slackTs}`);
console.log(`slack user: ${sealed.body.slackUserId}`);
console.log(`link file (mode 600, not printed): ${linkFile}`);

const status = cli(["status", sealed.body.account]);
console.log(`status phase: ${status.body?.phase ?? "n/a"}`);

console.log(`scratch dir: ${work}`);
process.exit(0);
