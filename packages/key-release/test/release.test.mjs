import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sealForWallet,
  openAsWallet,
  releaseStatus,
  waitUntilOpenable,
  releaseQuote,
  claimReadRent,
  resolveUnlockUnix,
  validateSecret,
  readerFromLink,
  requireConfirm,
  publicError,
  redactErr,
  assertReaderFunded,
  readCostFromQuote,
  SEAL_CONFIRM_TEXT,
  DOCUMENTED_CAPS,
  DOCUMENTED_READ_FEE_LAMPORTS,
  MAX_SECRET_BYTES,
} from "../src/release.mjs";
import { isOnCurve, base58Decode, parseReaderWallet, generateKeypairJson } from "../src/wallet.mjs";
import { writeSecretFile, readSecretFile, checkOutPath } from "../src/files.mjs";
import { loadConfig, isMainnetRpcUrl } from "../src/config.mjs";
import { redactText, publicResult } from "../src/redact.mjs";
import { parseArgs, toOpArgs } from "../src/cli.mjs";
import { TOOLS, handle, setTestHooks, resetTestHooks } from "../src/mcp.mjs";

const NOW = 1_700_000_000;
// Real ed25519 public keys (generated for these tests; no private keys exist in this repo).
const READER = generateKeypairJson().address;
const OTHER = generateKeypairJson().address;
const SENDER = generateKeypairJson().address;
// Off-curve address (a program-derived address): can never sign.
const PDA = "bwWuUx6Zo8cRHzzGoZZRo3XVS8vJqh7pPCgujQunoBq";
const ACCOUNT = "NoteAccount11111111111111111111111111111";
const SECRET = "correct horse battery staple";
const FAKE_KEY = "FRAGMENT_SECRET_VALUE";
const linkFor = (reader = READER) => `https://devnet.memodue.com/index.html?a=${ACCOUNT}#k=${FAKE_KEY}&g=WRAPPEDK2&r=${reader}`;
const kp = (address) => ({ publicKey: { toBase58: () => address } });

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "key-release-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetTestHooks();
});

function fakeCreate(overrides = {}) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    if (overrides.throw) throw overrides.throw(args);
    const link = linkFor(args.reader);
    args.deps?.onSent?.({ signature: "SIG_CREATE", account: ACCOUNT, link });
    return {
      account: ACCOUNT,
      link,
      unlockUnix: overrides.unlockUnix ?? Date.parse(args.unlockAt) / 1000,
      expiryUnix: 1,
      signatures: ["SIG_CREATE"],
    };
  };
  fn.calls = calls;
  return fn;
}

describe("wallet helpers", () => {
  it("accepts real wallets and rejects PDAs, junk and short strings", () => {
    assert.equal(parseReaderWallet(READER), READER);
    assert.throws(() => parseReaderWallet(PDA), { code: "READER_NOT_A_WALLET" });
    assert.throws(() => parseReaderWallet("not-base58!"), { code: "INVALID_ARGUMENT" });
    assert.throws(() => parseReaderWallet("abc"), { code: "INVALID_ARGUMENT" });
    assert.throws(() => parseReaderWallet(undefined), { code: "INVALID_ARGUMENT" });
  });
  it("isOnCurve agrees with generated keys and rejects the PDA", () => {
    assert.equal(isOnCurve(base58Decode(READER)), true);
    assert.equal(isOnCurve(base58Decode(PDA)), false);
    assert.equal(isOnCurve(new Uint8Array(31)), false);
  });
  it("generateKeypairJson makes a 64-byte secret key whose tail is the public key", () => {
    const { address, secretKeyJson } = generateKeypairJson();
    const arr = JSON.parse(secretKeyJson);
    assert.equal(arr.length, 64);
    assert.deepEqual(Uint8Array.from(arr.slice(32)), base58Decode(address));
  });
});

describe("files", () => {
  it("writes mode 600, refuses to overwrite, refuses missing folder", () => {
    const p = join(dir, "a.txt");
    writeSecretFile(p, "x");
    assert.equal(statSync(p).mode & 0o777, 0o600);
    assert.throws(() => writeSecretFile(p, "y"), { code: "FILE_OUT_INVALID" });
    assert.equal(readFileSync(p, "utf8"), "x");
    assert.throws(() => checkOutPath(join(dir, "nope", "b.txt")), { code: "FILE_OUT_INVALID" });
  });
  it("refuses to read a loose-permission secret file unless allowed", () => {
    const p = join(dir, "s.txt");
    writeFileSync(p, "s", { mode: 0o644 });
    assert.throws(() => readSecretFile(p), { code: "FILE_IN_INSECURE" });
    assert.equal(readSecretFile(p, { allowLoose: true }), "s");
  });
});

describe("unlock and validation", () => {
  it("enforces min and max lock and aligns to the 3 s grid", () => {
    const ok = resolveUnlockUnix({ lockSeconds: 120, nowUnix: NOW });
    assert.ok(ok.unlockUnix >= NOW + 120 && ok.unlockUnix < NOW + 124);
    assert.throws(() => resolveUnlockUnix({ lockSeconds: 30, nowUnix: NOW }), { code: "UNLOCK_TOO_SOON" });
    assert.throws(() => resolveUnlockUnix({ lockSeconds: DOCUMENTED_CAPS.maxUnlockAfterCreateSecs + 1, nowUnix: NOW }), { code: "UNLOCK_TOO_FAR" });
    assert.throws(() => resolveUnlockUnix({ nowUnix: NOW }), { code: "INVALID_ARGUMENT" });
    assert.throws(() => resolveUnlockUnix({ lockSeconds: 100, unlockAt: "2030-01-01", nowUnix: NOW }), { code: "INVALID_ARGUMENT" });
  });
  it("uses live caps when given", () => {
    assert.throws(() => resolveUnlockUnix({ lockSeconds: 400, nowUnix: NOW, caps: { maxUnlockAfterCreateSecs: 300 } }), {
      code: "UNLOCK_TOO_FAR",
    });
  });
  it("caps the secret at 4096 bytes", () => {
    assert.equal(validateSecret("a".repeat(MAX_SECRET_BYTES)), MAX_SECRET_BYTES);
    assert.throws(() => validateSecret("a".repeat(MAX_SECRET_BYTES + 1)), { code: "TEXT_TOO_LONG" });
    assert.throws(() => validateSecret(""), { code: "INVALID_ARGUMENT" });
  });
  it("reads the reader wallet out of a link without needing the key", () => {
    assert.equal(readerFromLink(linkFor()), READER);
    assert.equal(readerFromLink("https://x/index.html#k=abc"), null);
  });
});

describe("sealForWallet", () => {
  const base = () => ({
    secret: SECRET,
    readerWallet: READER,
    lockSeconds: 120,
    linkOut: join(dir, "link.txt"),
    confirm: true,
    payer: kp(SENDER),
    nowUnix: NOW,
  });

  it("requires confirm and spends nothing without it", async () => {
    const create = fakeCreate();
    await assert.rejects(sealForWallet({ ...base(), confirm: false, createAgentNote: create }), (err) => {
      assert.equal(err.code, "CONFIRM_REQUIRED");
      assert.match(err.message, /no feature to edit its wording or unlock time/i);
      return true;
    });
    assert.equal(create.calls.length, 0);
  });

  it("binds the note to the reader, writes the link 0600 and never returns it", async () => {
    const create = fakeCreate();
    const res = await sealForWallet({ ...base(), createAgentNote: create, rpcUrl: "https://api.devnet.solana.com" });
    assert.equal(create.calls.length, 1);
    assert.equal(create.calls[0].reader, READER);
    assert.equal(create.calls[0].text, SECRET);
    assert.equal(create.calls[0].rpcUrl, "https://api.devnet.solana.com");
    assert.equal(res.ok, true);
    assert.equal(res.readerBound, true);
    assert.equal(res.account, ACCOUNT);
    const file = readFileSync(res.linkFile, "utf8").trim();
    assert.equal(file, linkFor());
    assert.equal(statSync(res.linkFile).mode & 0o777, 0o600);
    const dump = JSON.stringify(res);
    assert.ok(!dump.includes(FAKE_KEY), "result must not contain the key fragment");
    assert.ok(!dump.includes(SECRET), "result must not contain the secret");
    assert.ok(!/#k=/.test(dump));
  });

  it("refuses an unbound call: reader is required", async () => {
    const create = fakeCreate();
    await assert.rejects(sealForWallet({ ...base(), readerWallet: undefined, createAgentNote: create }), { code: "INVALID_ARGUMENT" });
    assert.equal(create.calls.length, 0);
  });

  it("refuses a program-derived reader address before spending", async () => {
    const create = fakeCreate();
    await assert.rejects(sealForWallet({ ...base(), readerWallet: PDA, createAgentNote: create }), { code: "READER_NOT_A_WALLET" });
    assert.equal(create.calls.length, 0);
  });

  it("refuses reader == sender", async () => {
    const create = fakeCreate();
    await assert.rejects(sealForWallet({ ...base(), readerWallet: SENDER, createAgentNote: create }), { code: "READER_IS_SENDER" });
    assert.equal(create.calls.length, 0);
  });

  it("checks the link file path before spending", async () => {
    const create = fakeCreate();
    const p = join(dir, "exists.txt");
    writeFileSync(p, "old");
    await assert.rejects(sealForWallet({ ...base(), linkOut: p, createAgentNote: create }), { code: "FILE_OUT_INVALID" });
    await assert.rejects(sealForWallet({ ...base(), linkOut: undefined, createAgentNote: create }), { code: "FILE_OUT_INVALID" });
    assert.equal(create.calls.length, 0);
    assert.equal(readFileSync(p, "utf8"), "old");
  });

  it("enforces the readable window bounds", async () => {
    const create = fakeCreate();
    await assert.rejects(sealForWallet({ ...base(), readable: "10m", createAgentNote: create }), { code: "READABLE_TOO_SHORT" });
    await assert.rejects(sealForWallet({ ...base(), readable: "30d", createAgentNote: create }), { code: "READABLE_TOO_LONG" });
    assert.equal(create.calls.length, 0);
  });

  it("refuses a mainnet RPC", async () => {
    const create = fakeCreate();
    await assert.rejects(
      sealForWallet({ ...base(), rpcUrl: "https://api.mainnet-beta.solana.com", createAgentNote: create }),
      { code: "MAINNET_REFUSED" },
    );
    assert.equal(create.calls.length, 0);
  });

  it("keeps the link if the create was sent but not confirmed", async () => {
    const link = linkFor();
    const create = async (args) => {
      args.deps.onSent({ signature: "SIG", account: ACCOUNT, link });
      const err = new Error("confirmation timeout");
      err.signature = "SIG";
      throw err;
    };
    await assert.rejects(sealForWallet({ ...base(), createAgentNote: create }), (err) => {
      assert.equal(err.code, "SEAL_UNCONFIRMED");
      assert.ok(!err.message.includes(FAKE_KEY));
      return true;
    });
    assert.equal(readFileSync(join(dir, "link.txt"), "utf8").trim(), link);
  });

  it("does not write a link file if the create failed before it was sent", async () => {
    const create = fakeCreate({ throw: () => new Error("INSUFFICIENT_FUNDS") });
    await assert.rejects(sealForWallet({ ...base(), createAgentNote: create }), /INSUFFICIENT_FUNDS/);
    assert.equal(existsSync(join(dir, "link.txt")), false);
  });

  it("does not leak a link carried in an SDK error message", async () => {
    const create = async () => {
      throw new Error(`boom ${linkFor()}`);
    };
    await assert.rejects(sealForWallet({ ...base(), createAgentNote: create }), (err) => {
      assert.ok(!err.message.includes(FAKE_KEY));
      return true;
    });
  });
});

describe("openAsWallet", () => {
  const okRead = () => {
    const calls = [];
    const fn = async (args) => {
      calls.push(args);
      return { ok: true, account: ACCOUNT, plaintext: SECRET, gate: { readFeeLamports: 1e7 }, expiryUnix: 2 };
    };
    fn.calls = calls;
    return fn;
  };

  it("requires confirm", async () => {
    const read = okRead();
    await assert.rejects(openAsWallet({ link: linkFor(), readerKeypair: kp(READER), readNote: read, confirm: false, out: join(dir, "o") }), {
      code: "CONFIRM_REQUIRED",
    });
    assert.equal(read.calls.length, 0);
  });

  it("opens as the bound wallet, writes the secret 0600 and never returns it", async () => {
    const read = okRead();
    const out = join(dir, "secret.out");
    const res = await openAsWallet({ link: linkFor(), readerKeypair: kp(READER), readNote: read, confirm: true, out });
    assert.equal(read.calls.length, 1);
    assert.equal(res.ok, true);
    assert.equal(res.opened, true);
    assert.equal(readFileSync(out, "utf8"), SECRET);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(res).includes(SECRET));
    assert.equal("secret" in res, false);
  });

  it("refuses the wrong wallet before anything is signed or paid", async () => {
    const read = okRead();
    const res = await openAsWallet({ link: linkFor(READER), readerKeypair: kp(OTHER), readNote: read, confirm: true, out: join(dir, "o") });
    assert.equal(res.ok, false);
    assert.equal(res.phase, "needs-reader-wallet");
    assert.equal(read.calls.length, 0);
    assert.equal(existsSync(join(dir, "o")), false);
  });

  it("refuses a link that is not reader-bound", async () => {
    const read = okRead();
    await assert.rejects(
      openAsWallet({ link: `https://devnet.memodue.com/index.html#k=${FAKE_KEY}`, readerKeypair: kp(READER), readNote: read, confirm: true, out: join(dir, "o") }),
      { code: "NOT_READER_BOUND" },
    );
    assert.equal(read.calls.length, 0);
  });

  it("refuses an existing out file before paying", async () => {
    const read = okRead();
    const out = join(dir, "exists");
    writeFileSync(out, "x");
    await assert.rejects(openAsWallet({ link: linkFor(), readerKeypair: kp(READER), readNote: read, confirm: true, out }), {
      code: "FILE_OUT_INVALID",
    });
    assert.equal(read.calls.length, 0);
  });

  it("passes through a not-yet-unlocked phase without writing a file", async () => {
    const read = async () => ({ ok: false, phase: "waiting", reason: "not before unlock", unlockUnix: 5 });
    const out = join(dir, "o");
    const res = await openAsWallet({ link: linkFor(), readerKeypair: kp(READER), readNote: read, confirm: true, out });
    assert.equal(res.ok, false);
    assert.equal(res.phase, "waiting");
    assert.equal(existsSync(out), false);
  });

  it("returns the secret in memory only when no out file is given (library use)", async () => {
    const res = await openAsWallet({ link: linkFor(), readerKeypair: kp(READER), readNote: okRead(), confirm: true });
    assert.equal(res.secret, SECRET);
  });

  it("forwards claimRent, maxFee and rpcUrl", async () => {
    const read = okRead();
    await openAsWallet({ link: linkFor(), readerKeypair: kp(READER), readNote: read, confirm: true, claimRent: true, maxFee: "20000000", rpcUrl: "https://api.devnet.solana.com", out: join(dir, "o") });
    assert.equal(read.calls[0].claimRent, true);
    assert.equal(read.calls[0].maxFee, "20000000");
    assert.equal(read.calls[0].rpcUrl, "https://api.devnet.solana.com");
  });
});

describe("status, wait, quote, claim", () => {
  it("reports openableNow only in the readable phase", async () => {
    const waiting = await releaseStatus({ account: ACCOUNT, noteStatus: async () => ({ phase: "waiting" }) });
    assert.equal(waiting.openableNow, false);
    const ready = await releaseStatus({ account: ACCOUNT, noteStatus: async () => ({ phase: "readable" }) });
    assert.equal(ready.openableNow, true);
    assert.equal(ready.spent, false);
  });

  it("wait polls until readable, with an injected clock", async () => {
    const phases = ["waiting", "waiting", "readable"];
    let slept = 0;
    const res = await waitUntilOpenable({
      account: ACCOUNT,
      noteStatus: async () => ({ phase: phases.shift() }),
      sleep: async () => {
        slept++;
      },
      timeoutSecs: 100,
      pollSecs: 1,
    });
    assert.equal(res.phase, "readable");
    assert.equal(res.timedOut, false);
    assert.equal(slept, 2);
  });

  it("wait times out", async () => {
    let t = 0;
    const res = await waitUntilOpenable({
      account: ACCOUNT,
      noteStatus: async () => ({ phase: "waiting" }),
      sleep: async () => {
        t += 10_000;
      },
      now: () => t,
      timeoutSecs: 25,
      pollSecs: 10,
    });
    assert.equal(res.timedOut, true);
  });

  it("wait stops on expired or closed", async () => {
    const res = await waitUntilOpenable({ account: ACCOUNT, noteStatus: async () => ({ phase: "expired" }), sleep: async () => {} });
    assert.equal(res.phase, "expired");
  });

  it("quote merges live caps over documented ones and does not spend", async () => {
    const res = await releaseQuote({ quote: async () => ({ maxUnlockAfterCreateSecs: 1000, junk: "x" }) });
    assert.equal(res.caps.maxUnlockAfterCreateSecs, 1000);
    assert.equal(res.caps.minLockAfterCreateSecs, DOCUMENTED_CAPS.minLockAfterCreateSecs);
    assert.equal(res.spent, false);
    assert.equal(res.capsSource, "quote");
    const fallback = await releaseQuote({});
    assert.equal(fallback.capsSource, "documented-fallback");
  });

  it("claim-rent needs confirm and the reader keypair", async () => {
    const claim = async () => ({ claimed: [], failed: [] });
    await assert.rejects(claimReadRent({ claimReadRent: claim, readerKeypair: kp(READER), confirm: false }), { code: "CONFIRM_REQUIRED" });
    await assert.rejects(claimReadRent({ claimReadRent: claim, readerKeypair: null, confirm: true }), { code: "needs-reader-wallet" });
    const res = await claimReadRent({ claimReadRent: claim, readerKeypair: kp(READER), confirm: true });
    assert.equal(res.ok, true);
  });
});

describe("config and redaction", () => {
  it("refuses mainnet RPC URLs", () => {
    assert.equal(isMainnetRpcUrl("https://api.mainnet-beta.solana.com"), true);
    assert.throws(() => loadConfig({ MEMODUE_RPC_URL: "https://api.mainnet-beta.solana.com" }), { code: "MAINNET_REFUSED" });
    assert.equal(loadConfig({}).rpcUrl, null);
  });
  it("redacts note links and key fragments", () => {
    const t = redactText(`x ${linkFor()} y #k=ABC`);
    assert.ok(!t.includes(FAKE_KEY));
    assert.ok(!t.includes("#k=ABC"));
    assert.equal("link" in publicResult({ link: "x", account: "a" }), false);
  });
});

describe("CLI parsing", () => {
  it("parses seal flags and maps them to op args", () => {
    const parsed = parseArgs(["seal", "--reader", READER, "--in", "120s", "--secret-file", "/tmp/s", "--link-out", "/tmp/l", "--confirm"]);
    const a = toOpArgs(parsed);
    assert.equal(a.readerWallet, READER);
    assert.equal(a.lockSeconds, "120s");
    assert.equal(a.confirm, true);
    assert.equal(a.secretFile, "/tmp/s");
    assert.equal(a.slackRecipient, undefined);
  });
  it("parses --dm and --cover on seal and resend-dm", () => {
    const seal = toOpArgs(parseArgs(["seal", "--reader", READER, "--in", "120s", "--secret-file", "/tmp/s", "--link-out", "/tmp/l", "--dm", "U0EXAMPLE01", "--cover", "handoff", "--confirm"]));
    assert.equal(seal.slackRecipient, "U0EXAMPLE01");
    assert.equal(seal.slackNote, "handoff");
    const resend = toOpArgs(parseArgs(["resend-dm", "--link-file", "/tmp/l", "--dm", "U012ABCDEF", "--confirm"]));
    assert.equal(resend.linkFile, "/tmp/l");
    assert.equal(resend.slackRecipient, "U012ABCDEF");
    assert.equal(resend.confirm, true);
  });
  it("has no flag that takes a secret or a key on the command line", () => {
    assert.throws(() => parseArgs(["seal", "--secret", "hunter2"]), { code: "bad-flag" });
    assert.throws(() => parseArgs(["open", "--keypair", "x"]), { code: "bad-flag" });
    assert.throws(() => parseArgs(["nope"]), { code: "bad-command" });
  });
  it("seal rejects --at together with --in", () => {
    assert.throws(() => toOpArgs(parseArgs(["seal", "--at", "2030-01-01T00:00:00Z", "--in", "5m"])), { code: "INVALID_ARGUMENT" });
  });
});

describe("MCP", () => {
  it("lists tools, none of which takes a key or an inline secret", async () => {
    const res = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = res.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      "key_release_quote",
      "key_release_seal",
      "key_release_status",
      "key_release_wait",
      "key_release_open",
      "key_release_claim_rent",
      "key_release_resend_dm",
    ]);
    const seal = TOOLS.find((t) => t.name === "key_release_seal");
    assert.match(seal.inputSchema.properties.confirm.description, /no feature to edit its wording or unlock time/i);
    assert.ok(seal.inputSchema.properties.slack_recipient);
    for (const t of TOOLS) {
      for (const p of Object.keys(t.inputSchema.properties)) {
        assert.ok(!/^(secret|keypair|seed|link|plaintext|private_?key)$/i.test(p), `${t.name} exposes ${p}`);
      }
    }
  });

  function hooks(overrides = {}) {
    const create = fakeCreate();
    const read = async () => ({ ok: true, account: ACCOUNT, plaintext: SECRET, gate: {} });
    return {
      config: { senderKeypairPath: "/s", readerKeypairPath: "/r", rpcUrl: null, slackBotToken: "FAKE_TOKEN_FOR_TESTS" },
      gateConfig: { tier1: {} },
      getBalance: async () => 100_000_000,
      quoteResult: { readFeeLamports: 10_000_000, readCostLamports: 21_000, readRentLamports: 1_851_425 },
      sdk: {
        quote: async () => ({ caps: { ...DOCUMENTED_CAPS } }),
        loadKeypair: (path) => kp(path === "/s" ? SENDER : READER),
        createAgentNote: create,
        readNote: read,
        noteStatus: async () => ({ phase: "waiting" }),
        claimReadRent: async () => ({ claimed: [], failed: [] }),
      },
      create,
      ...overrides,
    };
  }

  it("seal then open through MCP never exposes the link or the secret", async () => {
    const h = hooks();
    setTestHooks(h);
    const secretFile = join(dir, "secret.in");
    writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
    const linkOut = join(dir, "link.out");
    const sealed = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "key_release_seal", arguments: { secret_file: secretFile, reader_wallet: READER, lock_seconds: 3600, link_out: linkOut, confirm: true } },
    });
    assert.equal(sealed.result.isError, false);
    assert.equal(h.create.calls[0].text, SECRET); // trailing newline stripped
    assert.equal(h.create.calls[0].reader, READER);
    const dump = JSON.stringify(sealed);
    assert.ok(!dump.includes(FAKE_KEY) && !dump.includes(SECRET));

    const outFile = join(dir, "secret.out");
    const opened = await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "key_release_open", arguments: { link_file: linkOut, out: outFile, confirm: true } },
    });
    assert.equal(opened.result.isError, false);
    assert.equal(readFileSync(outFile, "utf8"), SECRET);
    const dump2 = JSON.stringify(opened);
    assert.ok(!dump2.includes(FAKE_KEY) && !dump2.includes(SECRET));
  });

  it("refuses a loose-permission secret file and unknown arguments", async () => {
    setTestHooks(hooks());
    const secretFile = join(dir, "loose");
    writeFileSync(secretFile, SECRET, { mode: 0o644 });
    const loose = await handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "key_release_seal", arguments: { secret_file: secretFile, reader_wallet: READER, lock_seconds: 3600, link_out: join(dir, "l"), confirm: true } },
    });
    assert.equal(loose.result.isError, true);
    const extra = await handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "key_release_seal", arguments: { secret: "inline", confirm: true } },
    });
    assert.equal(extra.result.isError, true);
    assert.match(extra.result.content[0].text, /missing argument|unknown argument/);
  });

  it("the wrong reader wallet is refused through MCP and pays nothing", async () => {
    const h = hooks();
    let reads = 0;
    h.sdk.readNote = async () => {
      reads++;
      return { ok: true, plaintext: SECRET };
    };
    h.sdk.loadKeypair = () => kp(OTHER);
    setTestHooks(h);
    const linkFile = join(dir, "l.txt");
    writeFileSync(linkFile, linkFor(READER));
    const res = await handle({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "key_release_open", arguments: { link_file: linkFile, out: join(dir, "o"), confirm: true } },
    });
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.phase, "needs-reader-wallet");
    assert.equal(reads, 0);
  });

  it("status and quote work through MCP", async () => {
    setTestHooks(hooks());
    const q = await handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "key_release_quote", arguments: {} } });
    assert.equal(q.result.structuredContent.spent, false);
    const s = await handle({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "key_release_status", arguments: { account: ACCOUNT } } });
    assert.equal(s.result.structuredContent.phase, "waiting");
  });
});


describe("confirm and public errors", () => {
  it("seal confirm text says wording and unlock time cannot be edited", () => {
    assert.match(SEAL_CONFIRM_TEXT, /no feature to edit its wording or unlock time/i);
    assert.throws(() => requireConfirm({ confirm: false }, { kind: "seal" }), (err) => {
      assert.equal(err.code, "CONFIRM_REQUIRED");
      assert.match(err.message, /no feature to edit its wording or unlock time/i);
      return true;
    });
  });
  it("publicError keeps the original MemoDue code and redacts link fragments", () => {
    const err = new Error(`gate-unavailable: status not OK https://devnet.memodue.com/index.html#k=${FAKE_KEY}`);
    err.code = "gate-unavailable";
    const payload = publicError(err);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "gate-unavailable");
    assert.match(payload.error, /gate-unavailable/);
    assert.ok(!payload.error.includes(FAKE_KEY));
    const wrapped = redactErr(err);
    assert.equal(wrapped.code, "gate-unavailable");
    assert.ok(!wrapped.message.includes(FAKE_KEY));
  });
});

describe("reader pays / underfunded pre-check", () => {
  it("computes a documented need around 0.01 SOL plus fees and rent", () => {
    const costs = readCostFromQuote(null);
    assert.equal(costs.source, "documented-fallback");
    assert.equal(costs.feeLamports, DOCUMENTED_READ_FEE_LAMPORTS);
    assert.ok(costs.neededLamports > DOCUMENTED_READ_FEE_LAMPORTS);
  });
  it("refuses an underfunded reader before calling readNote", async () => {
    let reads = 0;
    const read = async () => {
      reads++;
      return { ok: true, plaintext: SECRET };
    };
    await assert.rejects(
      openAsWallet({
        link: linkFor(),
        readerKeypair: kp(READER),
        readNote: read,
        confirm: true,
        out: join(dir, "o"),
        getBalance: async () => 1_000,
      }),
      (err) => {
        assert.equal(err.code, "READER_UNDERFUNDED");
        assert.match(err.message, /recipient wallet, not the sender/);
        assert.equal(err.publicResult.balanceLamports, 1_000);
        assert.ok(err.publicResult.neededLamports > 1_000);
        return true;
      },
    );
    assert.equal(reads, 0);
    assert.equal(existsSync(join(dir, "o")), false);
  });
  it("lets a funded reader through the pre-check", async () => {
    const res = await openAsWallet({
      link: linkFor(),
      readerKeypair: kp(READER),
      readNote: async () => ({ ok: true, account: ACCOUNT, plaintext: SECRET, gate: {} }),
      confirm: true,
      out: join(dir, "funded.out"),
      getBalance: async () => 50_000_000,
    });
    assert.equal(res.ok, true);
    assert.equal(readFileSync(join(dir, "funded.out"), "utf8"), SECRET);
  });
  it("assertReaderFunded uses live quote figures when given", async () => {
    await assert.rejects(
      assertReaderFunded({
        readerWallet: READER,
        getBalance: async () => 10_500_000,
        quote: { readFeeLamports: 10_000_000, readCostLamports: 0, readRentLamports: 2_000_000, walletKeepLamports: 0 },
      }),
      { code: "READER_UNDERFUNDED" },
    );
    const ok = await assertReaderFunded({
      readerWallet: READER,
      getBalance: async () => 12_000_000,
      quote: { readFeeLamports: 10_000_000, readCostLamports: 0, readRentLamports: 2_000_000, walletKeepLamports: 0 },
    });
    assert.equal(ok.neededLamports, 12_000_000);
    assert.equal(ok.source, "quote");
  });
});

describe("Slack DM delivery after seal", () => {
  const slackUser = { id: "U012ABCDEF", name: "reader" };
  function slackStub(overrides = {}) {
    return {
      async lookupByEmail() { return slackUser; },
      async openDm() { return { channel: "D012CHANNEL" }; },
      async postMessage() { return { channel: "D012CHANNEL", ts: "1700000000.000200" }; },
      ...overrides,
    };
  }
  const base = () => ({
    secret: SECRET,
    readerWallet: READER,
    lockSeconds: 120,
    linkOut: join(dir, "link.txt"),
    confirm: true,
    payer: kp(SENDER),
    nowUnix: NOW,
    createAgentNote: fakeCreate(),
    slackRecipient: "U012ABCDEF",
    slack: slackStub(),
    resolveRecipient: async () => slackUser,
  });

  it("sends the link through deliverLink (resendDm) and never returns it", async () => {
    const calls = [];
    const deliverLink = async (args) => {
      calls.push(args);
      assert.ok(args.link.includes(FAKE_KEY));
      assert.equal(args.recipient, "U012ABCDEF");
      assert.equal(args.confirm, true);
      return { delivered: true, slackChannel: "D012CHANNEL", slackTs: "1700000000.000200", slackUserId: "U012ABCDEF" };
    };
    const res = await sealForWallet({ ...base(), deliverLink });
    assert.equal(res.ok, true);
    assert.equal(res.delivered, true);
    assert.equal(res.slackTs, "1700000000.000200");
    assert.equal(res.slackUserId, "U012ABCDEF");
    assert.equal(calls.length, 1);
    const dump = JSON.stringify(res);
    assert.ok(!dump.includes(FAKE_KEY) && !dump.includes("#k="));
    assert.ok(existsSync(res.linkFile));
  });

  it("resolves the Slack user before spending, and refuses a missing token without creating a note", async () => {
    const create = fakeCreate();
    await assert.rejects(
      sealForWallet({ ...base(), createAgentNote: create, slack: null, deliverLink: async () => ({}) }),
      { code: "needs-slack-token" },
    );
    assert.equal(create.calls.length, 0);
  });

  it("on DM failure after create, keeps the link in the mode-600 file and reports the path, never the link", async () => {
    const deliverLink = async () => {
      const err = new Error("SLACK_DELIVERY_FAILED: channel_not_found");
      err.code = "SLACK_DELIVERY_FAILED";
      throw err;
    };
    const res = await sealForWallet({ ...base(), deliverLink });
    assert.equal(res.ok, false);
    assert.equal(res.sealed, true);
    assert.equal(res.delivered, false);
    assert.equal(res.code, "SLACK_DELIVERY_FAILED");
    assert.equal(res.account, ACCOUNT);
    assert.ok(res.linkFile);
    assert.match(res.error, /saved to /);
    assert.ok(!JSON.stringify(res).includes(FAKE_KEY));
    assert.ok(!JSON.stringify(res).includes("#k="));
    assert.equal(readFileSync(res.linkFile, "utf8").trim(), linkFor());
    assert.equal(statSync(res.linkFile).mode & 0o777, 0o600);
  });

  it("MCP seal with slack_recipient delivers and hides the link; a gate error keeps its code", async () => {
    const deliverLink = async () => ({ delivered: true, slackChannel: "D1", slackTs: "1.2", slackUserId: "U012ABCDEF" });
    const h = {
      config: { senderKeypairPath: "/s", readerKeypairPath: "/r", rpcUrl: null, slackBotToken: "FAKE_TOKEN_FOR_TESTS" },
      gateConfig: { tier1: {} },
      slack: slackStub(),
      deliverLink,
      resolveRecipient: async () => slackUser,
      sdk: {
        quote: async () => ({ caps: { ...DOCUMENTED_CAPS } }),
        loadKeypair: () => kp(SENDER),
        createAgentNote: fakeCreate(),
        readNote: async () => ({ ok: true }),
        noteStatus: async () => ({ phase: "waiting" }),
        claimReadRent: async () => ({ claimed: [], failed: [] }),
      },
    };
    setTestHooks(h);
    const secretFile = join(dir, "s.in");
    writeFileSync(secretFile, SECRET, { mode: 0o600 });
    const linkOut = join(dir, "dm.link");
    const sealed = await handle({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "key_release_seal",
        arguments: { secret_file: secretFile, reader_wallet: READER, lock_seconds: 3600, link_out: linkOut, slack_recipient: "U012ABCDEF", confirm: true },
      },
    });
    assert.equal(sealed.result.isError, false);
    assert.equal(sealed.result.structuredContent.delivered, true);
    assert.equal(sealed.result.structuredContent.slackTs, "1.2");
    assert.ok(!JSON.stringify(sealed).includes(FAKE_KEY));

    setTestHooks({
      ...h,
      sdk: {
        ...h.sdk,
        noteStatus: async () => {
          const err = new Error("gate-unavailable: Tier 1 gate status is not OK");
          err.code = "gate-unavailable";
          throw err;
        },
      },
    });
    const failed = await handle({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "key_release_status", arguments: { account: ACCOUNT } },
    });
    assert.equal(failed.result.isError, true);
    assert.equal(failed.result.structuredContent.code, "gate-unavailable");
    assert.match(failed.result.structuredContent.error, /gate-unavailable/);
    assert.match(failed.result.content[0].text, /gate-unavailable/);
  });

  it("MCP open surfaces READER_UNDERFUNDED with balances when the wallet is short", async () => {
    const h = {
      config: { senderKeypairPath: "/s", readerKeypairPath: "/r", rpcUrl: null },
      gateConfig: { tier1: {} },
      getBalance: async () => 500,
      quoteResult: { readFeeLamports: 10_000_000, readCostLamports: 21_000, readRentLamports: 1_851_425 },
      sdk: {
        quote: async () => ({ caps: { ...DOCUMENTED_CAPS }, readFeeLamports: 10_000_000 }),
        loadKeypair: () => kp(READER),
        createAgentNote: fakeCreate(),
        readNote: async () => {
          throw new Error("should not be called");
        },
        noteStatus: async () => ({ phase: "readable" }),
        claimReadRent: async () => ({ claimed: [], failed: [] }),
      },
    };
    setTestHooks(h);
    const linkFile = join(dir, "under.link");
    writeFileSync(linkFile, linkFor(), { mode: 0o600 });
    const res = await handle({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "key_release_open", arguments: { link_file: linkFile, out: join(dir, "under.out"), confirm: true } },
    });
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.code, "READER_UNDERFUNDED");
    assert.equal(res.result.structuredContent.balanceLamports, 500);
    assert.ok(res.result.structuredContent.neededLamports > 500);
    assert.equal(existsSync(join(dir, "under.out")), false);
  });
});
