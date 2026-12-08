#!/usr/bin/env node
/**
 * Devnet end-to-end check for wallet-bound key release. Uses the CLI as a subprocess.
 *
 *   sender   = MEMODUE_E2E_SENDER   (default ~/.secrets/memodue-devnet-test.json), funded devnet wallet
 *   reader   = a fresh throwaway keypair saved to ~/.secrets/key-release-recipient-<ts>.json (mode 600)
 *   wrong    = the sender wallet itself (funded; the creator must NOT be able to open it)
 *
 * Checks: wrong wallet refused (client check), right wallet refused before unlock and pays nothing,
 * wrong wallet forced past the client check is refused by MemoDue's gate, right wallet opens after
 * unlock and gets the exact secret, read rent claim.
 *
 * Spends devnet SOL only. Prints accounts and transaction signatures. Never prints keys, links,
 * link fragments or the secret.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const CLI = join(pkg, "src/cli.mjs");
const VENDOR = join(pkg, "vendor/memodue-agent-tools");
const SECRETS = join(homedir(), ".secrets");
const SENDER_KEY = process.env.MEMODUE_E2E_SENDER || join(SECRETS, "memodue-devnet-test.json");
const RPC = process.env.MEMODUE_RPC_URL || "https://api.devnet.solana.com";
const FUND_LAMPORTS = Number(process.env.MEMODUE_E2E_FUND_LAMPORTS || 100_000_000); // 0.1 SOL
const LOCK = process.env.MEMODUE_E2E_LOCK || "120s";
// MEMODUE_E2E_RESUME=<stamp> MEMODUE_E2E_ACCOUNT=<note account> resumes after the seal step (for example after an RPC blip).
const RESUME = process.env.MEMODUE_E2E_RESUME || null;
const stamp = RESUME || new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const work = join(SECRETS, `key-release-e2e-${stamp}`);
const results = [];

if (/mainnet/i.test(RPC)) throw new Error("devnet only");
if (!existsSync(SENDER_KEY)) throw new Error("sender keypair file not found");
mkdirSync(work, { recursive: true, mode: 0o700 });
chmodSync(work, 0o700);

const web3 = await import(pathToFileURL(join(VENDOR, "node_modules/@solana/web3.js/lib/index.esm.mjs")).href).catch(() =>
  import(pathToFileURL(join(VENDOR, "node_modules/@solana/web3.js/lib/index.cjs.js")).href),
);
const W = web3.default?.Connection ? web3.default : web3;
const conn = new W.Connection(RPC, "confirmed");
async function retry(fn, tries = 6) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries - 1) throw err;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
}
const balanceOf = (pk) => retry(() => conn.getBalance(pk));
const load = (p) => W.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));

function cli(args, { senderKey, readerKey } = {}) {
  const env = { ...process.env, MEMODUE_RPC_URL: RPC };
  if (senderKey) env.MEMODUE_KEYPAIR = senderKey;
  if (readerKey) env.MEMODUE_READER_KEYPAIR = readerKey;
  const r = spawnSync("node", [CLI, ...args], { env, encoding: "utf8", timeout: 600_000 });
  let body = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    /* not JSON */
  }
  return { code: r.status, body, stderr: (r.stderr || "").trim().split("\n").slice(-3).join(" | ") };
}

function check(name, pass, detail = "") {
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  return pass;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => createHash("sha256").update(s).digest("hex");

const sender = load(SENDER_KEY);
const senderAddr = sender.publicKey.toBase58();
console.log(`network: devnet   rpc: ${new URL(RPC).host}`);
console.log(`sender wallet: ${senderAddr}`);
const senderBefore = await balanceOf(sender.publicKey);
console.log(`sender balance: ${(senderBefore / 1e9).toFixed(4)} SOL`);
if (senderBefore < FUND_LAMPORTS + 60_000_000) throw new Error("sender needs more devnet SOL");

const readerKeyFile = join(SECRETS, `key-release-recipient-${stamp}.json`);
const linkFile = join(work, "note.link");
const secretFile = join(work, "secret.in");
let readerAddr;
let account;
let secret;
let sealed = { body: { unlockUnix: 0 } };

if (RESUME) {
  readerAddr = load(readerKeyFile).publicKey.toBase58();
  account = process.env.MEMODUE_E2E_ACCOUNT;
  secret = readFileSync(secretFile, "utf8");
  const st0 = cli(["status", account]);
  sealed = { body: { unlockUnix: Number(st0.body?.status?.revealUnix ?? 0) || Math.floor(Date.now() / 1000) } };
  console.log(`RESUMING stamp=${stamp} note=${account} recipient=${readerAddr}`);
} else {
// 1. Throwaway recipient keypair (mode 600 under ~/.secrets).
const kg = cli(["keygen", "--out", readerKeyFile]);
readerAddr = kg.body?.address;
check("recipient keypair generated (mode 600)", kg.code === 0 && !!readerAddr, readerAddr);
check("recipient keypair file is mode 600", (await import("node:fs")).statSync(readerKeyFile).mode % 0o1000 === 0o600);
console.log(`recipient wallet: ${readerAddr}`);
console.log(`recipient keypair file: ${readerKeyFile}`);

// 2. Fund the recipient from the sender wallet so it can pay the read.
{
  const tx = new W.Transaction().add(W.SystemProgram.transfer({ fromPubkey: sender.publicKey, toPubkey: new W.PublicKey(readerAddr), lamports: FUND_LAMPORTS }));
  const sig = await W.sendAndConfirmTransaction(conn, tx, [sender], { commitment: "confirmed" });
  console.log(`fund tx: ${sig}  (${FUND_LAMPORTS / 1e9} SOL to recipient)`);
  const bal = await balanceOf(new W.PublicKey(readerAddr));
  check("recipient funded", bal >= FUND_LAMPORTS, `${(bal / 1e9).toFixed(4)} SOL`);
}

// 3. Seal. The secret is a random value written to a mode-600 file. It is never printed.
secret = `e2e-${randomBytes(18).toString("hex")}`;
writeFileSync(secretFile, secret, { mode: 0o600 });
const t0 = Math.floor(Date.now() / 1000);
sealed = cli(["seal", "--reader", readerAddr, "--in", LOCK, "--readable", "2h", "--secret-file", secretFile, "--link-out", linkFile, "--confirm"], { senderKey: SENDER_KEY });
account = sealed.body?.account;
check("seal succeeded", sealed.code === 0 && sealed.body?.ok === true && !!account, sealed.code === 0 ? "" : sealed.stderr);
if (!account) {
  console.log("sealed output:", JSON.stringify(sealed.body), sealed.stderr);
  process.exit(1);
}
console.log(`note account: ${account}`);
console.log(`create signatures: ${JSON.stringify(sealed.body.signatures)}`);
console.log(`unlock: ${sealed.body.unlockAt} (unix ${sealed.body.unlockUnix}); sealed ${sealed.body.unlockUnix - t0} s after start`);
check("seal output holds no link or secret", !JSON.stringify(sealed.body).includes("#k=") && !JSON.stringify(sealed.body).includes(secret));
check("link file written, mode 600", existsSync(linkFile) && (await import("node:fs")).statSync(linkFile).mode % 0o1000 === 0o600);
check("link names the recipient wallet only", readFileSync(linkFile, "utf8").includes(`&r=${readerAddr}`));

// 4. Status says waiting.
const st = cli(["status", account]);
check("status: waiting before unlock", st.body?.phase === "waiting", st.body?.phase);

// 5. Wrong wallet (the sender) is refused by the client-side binding check. No spend.
const senderBal1 = await balanceOf(sender.publicKey);
const wrong1 = cli(["open", "--link-file", linkFile, "--out", join(work, "wrong1.out"), "--confirm"], { readerKey: SENDER_KEY });
check("wrong wallet (sender) refused: needs-reader-wallet", wrong1.body?.phase === "needs-reader-wallet" && wrong1.code === 1, wrong1.body?.phase);
check("wrong wallet paid nothing", (await balanceOf(sender.publicKey)) === senderBal1);
check("wrong wallet got no secret file", !existsSync(join(work, "wrong1.out")));

// 6. Right wallet BEFORE unlock: refused, no spend.
const readerBal0 = await balanceOf(new W.PublicKey(readerAddr));
const early = cli(["open", "--link-file", linkFile, "--out", join(work, "early.out"), "--confirm"], { readerKey: readerKeyFile });
check("right wallet before unlock: not opened", early.body?.ok === false && !existsSync(join(work, "early.out")), early.body?.phase);
check("right wallet before unlock: paid nothing", (await balanceOf(new W.PublicKey(readerAddr))) === readerBal0);

}

// 7. Wait for unlock (no fee).
const waitSecs = Math.max(10, sealed.body.unlockUnix - Math.floor(Date.now() / 1000) + 120);
console.log(`waiting for unlock (up to ${waitSecs} s)...`);
const waited = cli(["wait", account, "--timeout", `${waitSecs}s`, "--poll", "5"]);
check("wait: note became readable", waited.body?.phase === "readable" && waited.body?.timedOut === false, waited.body?.phase);
// give the unlock-grid round and the chain clock a moment past unlock
const remain = sealed.body.unlockUnix + 6 - Math.floor(Date.now() / 1000);
if (remain > 0) await sleep(remain * 1000);

// 8. Wrong wallet forced PAST the client check: edit the link's &r= to the sender wallet so the SDK
//    lets the sender sign. MemoDue's gate must still refuse, because the note is bound to the real reader.
{
  const forged = readFileSync(linkFile, "utf8").trim().replace(`&r=${readerAddr}`, `&r=${senderAddr}`);
  const forgedFile = join(work, "forged.link");
  writeFileSync(forgedFile, `${forged}\n`, { mode: 0o600 });
  const wrongOut = join(work, "wrong2.out");
  const before = await balanceOf(sender.publicKey);
  const wrong2 = cli(["open", "--link-file", forgedFile, "--out", wrongOut, "--confirm"], { readerKey: SENDER_KEY });
  const after = await balanceOf(sender.publicKey);
  const leaked = existsSync(wrongOut) && readFileSync(wrongOut, "utf8") === secret;
  check("wrong wallet with forged link: gate did NOT release the secret", !leaked, `phase=${wrong2.body?.phase ?? "n/a"} code=${wrong2.code}`);
  console.log(`  forged-link attempt: phase=${wrong2.body?.phase ?? "n/a"} reason="${String(wrong2.body?.reason ?? wrong2.stderr ?? "").slice(0, 160)}" spent=${((before - after) / 1e9).toFixed(5)} SOL`);
  if (wrong2.body?.gate?.signatures || wrong2.body?.signatures) console.log(`  forged-link signatures: ${JSON.stringify(wrong2.body.gate?.signatures ?? wrong2.body.signatures)}`);
}

// 9. Right wallet after unlock opens and the secret matches.
const out = join(work, "secret.out");
const opened = cli(["open", "--link-file", linkFile, "--out", out, "--claim-rent", "--confirm"], { readerKey: readerKeyFile });
const got = existsSync(out) ? readFileSync(out, "utf8") : null;
check("right wallet opens after unlock", opened.code === 0 && opened.body?.opened === true, opened.body?.phase ?? opened.stderr);
check("opened secret matches the sealed secret (sha256 compared, not printed)", got !== null && sha(got) === sha(secret));
check("open output holds no secret or link", !JSON.stringify(opened.body).includes(secret) && !JSON.stringify(opened.body).includes("#k="));
if (opened.body?.gate) {
  console.log(`read signatures: ${JSON.stringify(opened.body.gate.signatures)}`);
  console.log(`read cost lamports: ${opened.body.gate.costLamports}  net of rent: ${opened.body.gate.netCostLamports}`);
  if (opened.body.gate.rentClaim) console.log(`rent claim: ${JSON.stringify(opened.body.gate.rentClaim).slice(0, 300)}`);
}

// 10. Cleanup of plaintext/link scratch files (the recipient keypair is kept on purpose).
for (const f of ["secret.in", "secret.out", "forged.link", "wrong2.out"]) rmSync(join(work, f), { force: true });

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log(`scratch dir (link kept for audit, mode 600): ${work}`);
process.exit(failed.length ? 1 : 0);
