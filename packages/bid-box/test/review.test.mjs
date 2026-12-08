import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile, stat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { submitBid, openBids, readInstructions, makeGetTransaction, instructionData } from "../src/box.mjs";
import { base58Decode, createConcurrencyGate, createTxProblems, deliveryMessage, fileDelivery, makeChainVerifier, noteProgramId, signDelivery, withQuoteRoundLock, MEMODUE_PROGRAM_ID, VERIFY_UNAVAILABLE_MESSAGE } from "../src/delivery.mjs";
import { getPublicQuoteRound, listPublicQuoteRounds } from "../src/public-view.mjs";
import { atomicWrite, fsOps, listReceipts, listReceiptsById, readLinkFor, saveQuoteRound, saveLink, saveOpened, saveReceipt } from "../src/store.mjs";
import { REQUESTER, NOW, SYSTEM_PROGRAM, quoteRound, createTx, keypair, noteStatusFor, realWallet, stubCreate, tmp } from "./helpers.mjs";

const counter = { n: 100 };

async function bidder(a, { price = 5, w = null, hostDir = null } = {}) {
  const wallet = w ?? (await realWallet());
  const dir = await tmp();
  const create = stubCreate(a, { counter });
  const sub = await submitBid({ quoteRound: a, fields: { price }, baseDir: dir, createAgentNote: create, payer: keypair(wallet.wallet), confirm: true, nowUnix: NOW + 5 });
  const link = await readLinkFor(dir, a, sub.receipt.account);
  const sign = (l = link) => signDelivery({ secretKey: wallet.secretKey, message: deliveryMessage({ quoteRoundId: a.quoteRoundId, account: sub.receipt.account, bidder: wallet.wallet, link: l }) });
  return { wallet, receipt: sub.receipt, link, signature: sign(), sign, hostDir };
}

// A chain where every note is a genuine MemoDue create paid by its bidder.
function honestChain(a, bidders, { delayMs = 0, onCall = null } = {}) {
  const byAccount = new Map(bidders.map((b) => [b.receipt.account, b]));
  return makeChainVerifier({
    noteStatus: async ({ account }) => {
      onCall?.();
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return byAccount.has(account) ? noteStatusFor(a) : { exists: false };
    },
    getTransaction: async (sig) => {
      const b = [...byAccount.values()].find((x) => sig.includes(x.receipt.account));
      return b ? createTx({ wallet: b.wallet.wallet, account: b.receipt.account }) : null;
    },
  });
}

const deliver = (a, b, hostDir, verifyChain, over = {}) =>
  fileDelivery({ quoteRound: a, receipt: b.receipt, link: b.link, signature: b.signature, baseDir: hostDir, verifyChain, nowUnix: NOW + 20, ...over });

// ---------- H1 ----------

test("H1: an attacker who lists a rival's note in their own transaction cannot file it first", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const victim = await bidder(a);
  const attacker = await realWallet();
  // The attacker's receipt names the victim's public note account, with a junk link and their own tx.
  const junkLink = victim.link.replace(/#k=[^&]*/, "#k=JUNKJUNKJUNK");
  const forged = { ...victim.receipt, bidder: attacker.wallet, createSignature: `Sg${victim.receipt.account}${"9".repeat(30)}` };
  const forgedSig = signDelivery({ secretKey: attacker.secretKey, message: deliveryMessage({ quoteRoundId: a.quoteRoundId, account: forged.account, bidder: attacker.wallet, link: junkLink }) });
  // Their tx is paid by them and merely lists the victim's account (as a plain transfer would).
  const attackerTx = await createTx({ wallet: attacker.wallet, account: victim.receipt.account });
  attackerTx.instructions = [{ programId: SYSTEM_PROGRAM, accounts: [attacker.wallet, victim.receipt.account], data: Buffer.alloc(12) }];
  const verifyChain = makeChainVerifier({ noteStatus: async () => noteStatusFor(a), getTransaction: async () => attackerTx });
  await assert.rejects(fileDelivery({ quoteRound: a, receipt: forged, link: junkLink, signature: forgedSig, baseDir: hostDir, verifyChain, nowUnix: NOW + 20 }), /NOT_CREATE_TX|NOT_MEMODUE_CREATE/);
  assert.equal((await listReceipts(hostDir, a)).length, 0);
  // The real bidder is then filed normally.
  const real = await deliver(a, victim, hostDir, honestChain(a, [victim]));
  assert.equal(real.delivery.state, "filed");
  assert.equal(await readLinkFor(hostDir, a, victim.receipt.account), victim.link);
});

test("H1: an attacker copying the real create instructions still fails: the note must be the bidder's own create", async () => {
  const a = quoteRound();
  const victim = await bidder(a);
  const attacker = await realWallet();
  // Instructions that mention the victim's note but are funded by the victim, in a tx the attacker paid.
  const tx = await createTx({ wallet: victim.wallet.wallet, account: victim.receipt.account });
  tx.feePayer = attacker.wallet;
  const forged = { ...victim.receipt, bidder: attacker.wallet };
  const sig = signDelivery({ secretKey: attacker.secretKey, message: deliveryMessage({ quoteRoundId: a.quoteRoundId, account: forged.account, bidder: attacker.wallet, link: victim.link }) });
  const hostDir = await tmp();
  const verifyChain = makeChainVerifier({ noteStatus: async () => noteStatusFor(a), getTransaction: async () => tx });
  await assert.rejects(fileDelivery({ quoteRound: a, receipt: forged, link: victim.link, signature: sig, baseDir: hostDir, verifyChain, nowUnix: NOW + 20 }), /NOT_CREATE_TX|NOT_MEMODUE_CREATE/);
});

test("H1: createTxProblems demands the System createAccount owned by MemoDue and the begin instruction", async () => {
  const w = (await realWallet()).wallet;
  const acct = "NoteAcct1111111111111111111111111";
  assert.deepEqual(createTxProblems({ tx: await createTx({ wallet: w, account: acct }), account: acct, bidder: w }), []);
  const noSystem = await createTx({ wallet: w, account: acct });
  noSystem.instructions = noSystem.instructions.slice(1);
  assert.deepEqual(createTxProblems({ tx: noSystem, account: acct, bidder: w }), ["NOT_CREATE_TX"]);
  const noBegin = await createTx({ wallet: w, account: acct });
  noBegin.instructions = noBegin.instructions.slice(0, 1);
  assert.deepEqual(createTxProblems({ tx: noBegin, account: acct, bidder: w }), ["NOT_MEMODUE_CREATE"]);
  const otherOwner = await createTx({ wallet: w, account: acct, program: "Vote111111111111111111111111111111111111111" });
  assert.deepEqual(createTxProblems({ tx: otherOwner, account: acct, bidder: w }).sort(), ["NOT_CREATE_TX", "NOT_MEMODUE_CREATE"]);
  assert.deepEqual(createTxProblems({ tx: { instructions: [] }, account: acct, bidder: w }).sort(), ["NOT_CREATE_TX", "NOT_MEMODUE_CREATE"]);
  assert.deepEqual(createTxProblems({ tx: {}, account: acct, bidder: w }).sort(), ["NOT_CREATE_TX", "NOT_MEMODUE_CREATE"]);
  const shortData = await createTx({ wallet: w, account: acct });
  shortData.instructions[0].data = Buffer.alloc(10);
  assert.ok(createTxProblems({ tx: shortData, account: acct, bidder: w }).includes("NOT_CREATE_TX"));
});

test("H1: receipt.programId, the note's owner and its recorded creator are all checked", async () => {
  const a = quoteRound();
  const b = await bidder(a);
  const tx = await createTx({ wallet: b.wallet.wallet, account: b.receipt.account });
  const run = (receipt, status) => makeChainVerifier({ noteStatus: async () => status, getTransaction: async () => tx })({ quoteRound: a, receipt, linkInfo: null });
  assert.equal((await run(b.receipt, noteStatusFor(a))).ok, true);
  assert.ok((await run({ ...b.receipt, programId: "Vote111111111111111111111111111111111111111" }, noteStatusFor(a))).fatal.includes("PROGRAM_MISMATCH"));
  assert.ok((await run({ ...b.receipt, programId: undefined }, noteStatusFor(a))).fatal.includes("PROGRAM_MISMATCH"));
  assert.ok((await run(b.receipt, noteStatusFor(a, { programId: "Vote111111111111111111111111111111111111111" }))).fatal.includes("PROGRAM_MISMATCH"));
  assert.ok((await run(b.receipt, noteStatusFor(a, { creator: REQUESTER }))).fatal.includes("CREATOR_MISMATCH"));
  assert.equal((await run(b.receipt, noteStatusFor(a, { creator: b.wallet.wallet }))).ok, true, "a matching recorded creator passes");
});

// ---------- M4 ----------

test("M4: a transaction with no block time is refused for hosted delivery", async () => {
  const a = quoteRound();
  const b = await bidder(a);
  const tx = await createTx({ wallet: b.wallet.wallet, account: b.receipt.account, blockTime: null });
  const verifyChain = makeChainVerifier({ noteStatus: async () => noteStatusFor(a), getTransaction: async () => tx });
  await assert.rejects(deliver(a, b, await tmp(), verifyChain), /NO_BLOCK_TIME/);
});

// ---------- H2 ----------

test("H2: six concurrent bidders against a cap of two file exactly two", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const bidders = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => bidder(a, { price: n })));
  const verifyChain = honestChain(a, bidders, { delayMs: 15 });
  const results = await Promise.allSettled(bidders.map((b) => deliver(a, b, hostDir, verifyChain, { maxBids: 2 })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
  assert.equal(results.filter((r) => r.status === "rejected" && /QUOTE_ROUND_FULL/.test(r.reason.message)).length, 4);
  assert.equal((await listReceipts(hostDir, a)).length, 2);
  assert.equal((await readdir(join(hostDir, a.quoteRoundId, "links"))).length, 2, "no orphan links either");
});

test("H2: concurrent identical deliveries file once and the rest are replays", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const b = await bidder(a);
  const verifyChain = honestChain(a, [b], { delayMs: 10 });
  const rs = await Promise.allSettled([1, 2, 3, 4].map(() => deliver(a, b, hostDir, verifyChain)));
  assert.equal(rs.filter((r) => r.status === "fulfilled").length, 4);
  assert.equal(rs.filter((r) => r.value.delivery.idempotentReplay === false).length, 1);
  assert.equal((await listReceipts(hostDir, a)).length, 1);
});

test("H2: the lock serialises work per quoteRound and does not block other quoteRounds", async () => {
  const order = [];
  const slow = withQuoteRoundLock("auc-a", async () => {
    order.push("a1 start");
    await new Promise((r) => setTimeout(r, 30));
    order.push("a1 end");
  });
  const second = withQuoteRoundLock("auc-a", async () => order.push("a2"));
  const other = withQuoteRoundLock("auc-b", async () => order.push("b"));
  await Promise.all([slow, second, other]);
  assert.deepEqual(order.filter((x) => x.startsWith("a")), ["a1 start", "a1 end", "a2"]);
  assert.ok(order.indexOf("b") < order.indexOf("a1 end"));
  // A throwing task releases the lock.
  await assert.rejects(withQuoteRoundLock("auc-c", async () => { throw new Error("x"); }), /x/);
  assert.equal(await withQuoteRoundLock("auc-c", async () => "ok"), "ok");
});

test("H2: the concurrency gate limits running chain checks, queues a few and then says BUSY", async () => {
  const gate = createConcurrencyGate({ max: 2, queue: 2 });
  let running = 0;
  let peak = 0;
  const job = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 20));
    running -= 1;
    return "done";
  };
  const rs = await Promise.allSettled(Array.from({ length: 7 }, () => gate.run(job)));
  assert.equal(peak, 2);
  assert.equal(rs.filter((r) => r.status === "fulfilled").length, 4);
  assert.equal(rs.filter((r) => r.status === "rejected" && r.reason.code === "BUSY").length, 3);
  assert.deepEqual({ running: gate.stats().running, waiting: gate.stats().waiting }, { running: 0, waiting: 0 });
  // A failing job frees its slot.
  await assert.rejects(gate.run(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await gate.run(async () => 1), 1);
});

test("H2: fileDelivery runs its chain checks through the gate", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const bidders = await Promise.all([1, 2, 3, 4, 5].map((n) => bidder(a, { price: n })));
  let inflight = 0;
  let peak = 0;
  const verifyChain = makeChainVerifier({
    noteStatus: async () => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 15));
      inflight -= 1;
      return noteStatusFor(a);
    },
    getTransaction: async (sig) => {
      const x = bidders.find((y) => sig.includes(y.receipt.account));
      return createTx({ wallet: x.wallet.wallet, account: x.receipt.account });
    },
  });
  const checkGate = createConcurrencyGate({ max: 2, queue: 10 });
  const rs = await Promise.all(bidders.map((b) => deliver(a, b, hostDir, verifyChain, { checkGate })));
  assert.equal(rs.length, 5);
  assert.equal(peak, 2);
});

// ---------- M2 ----------

test("M2: no new bid is filed at or after the reveal, or once opened; a stored bid still gets its ack before the reveal", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const b = await bidder(a);
  const verifyChain = honestChain(a, [b]);
  await assert.rejects(deliver(a, b, hostDir, verifyChain, { nowUnix: a.revealAtUnix }), /DELIVERY_CLOSED/);
  await assert.rejects(deliver(a, b, hostDir, verifyChain, { nowUnix: a.revealAtUnix + 50 }), /DELIVERY_CLOSED/);
  assert.equal((await listReceipts(hostDir, a)).length, 0);
  assert.equal((await deliver(a, b, hostDir, verifyChain, { nowUnix: a.revealAtUnix - 1 })).delivery.state, "filed");
  // Already opened: everything is refused, even a replay.
  await saveOpened(hostDir, a, { entries: [], openedUnix: NOW + 700 });
  await assert.rejects(deliver(a, b, hostDir, verifyChain), /DELIVERY_CLOSED/);
});

test("M2: the opened check is repeated under the lock after a slow chain check", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const b = await bidder(a);
  const base = honestChain(a, [b]);
  const verifyChain = async (args) => {
    const r = await base(args);
    await saveOpened(hostDir, a, { entries: [], openedUnix: NOW + 700 }); // the quote round is opened while we were checking
    return r;
  };
  await assert.rejects(deliver(a, b, hostDir, verifyChain), /DELIVERY_CLOSED/);
  assert.equal((await listReceipts(hostDir, a)).length, 0);
});

// ---------- L1 ----------

test("L1: VERIFY_UNAVAILABLE is a fixed message; the detail goes to the server log", async () => {
  const a = quoteRound();
  const b = await bidder(a);
  const lines = [];
  const log = { error: (m) => lines.push(m) };
  const verifyChain = async () => { throw new Error("ENOENT /srv/vendor/memodue-agent-tools/agent/sdk.mjs via https://rpc.example/?api-key=abc"); };
  await assert.rejects(deliver(a, b, await tmp(), verifyChain, { log }), (e) => e.code === "VERIFY_UNAVAILABLE" && e.message.includes(VERIFY_UNAVAILABLE_MESSAGE) && !/vendor|rpc\.example|api-key/.test(e.message));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /sdk\.mjs/);
  await assert.rejects(deliver(a, b, await tmp(), null), (e) => e.message.includes(VERIFY_UNAVAILABLE_MESSAGE));
});

// ---------- L3 ----------

test("L3: a wallet can file only maxPerBidder bids per quoteRound; replays do not count", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const w = await realWallet();
  const bids = [];
  for (let i = 0; i < 4; i++) bids.push(await bidder(a, { w, price: i + 1 }));
  const verifyChain = honestChain(a, bids);
  for (const b of bids.slice(0, 3)) await deliver(a, b, hostDir, verifyChain, { maxPerBidder: 3 });
  await deliver(a, bids[0], hostDir, verifyChain, { maxPerBidder: 3 }); // replay: fine
  await assert.rejects(deliver(a, bids[3], hostDir, verifyChain, { maxPerBidder: 3 }), /BIDDER_LIMIT/);
  assert.equal((await listReceipts(hostDir, a)).length, 3);
  // Another wallet is unaffected.
  const other = await bidder(a);
  assert.equal((await deliver(a, other, hostDir, honestChain(a, [other]), { maxPerBidder: 3 })).delivery.state, "filed");
});

test("L3: a client key can file only its cap per quoteRound; the count is memory only", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const bids = await Promise.all([1, 2, 3].map((n) => bidder(a, { price: n })));
  const verifyChain = honestChain(a, bids);
  const counts = new Map();
  const client = { key: "203.0.113.9", max: 2, counts };
  await deliver(a, bids[0], hostDir, verifyChain, { client });
  await deliver(a, bids[1], hostDir, verifyChain, { client });
  await assert.rejects(deliver(a, bids[2], hostDir, verifyChain, { client }), /CLIENT_LIMIT/);
  assert.equal(counts.get(`${a.quoteRoundId}|203.0.113.9`), 2);
  assert.equal((await deliver(a, bids[2], hostDir, verifyChain, { client: { key: "198.51.100.1", max: 2, counts } })).delivery.state, "filed");
  for (const f of await readdir(join(hostDir, a.quoteRoundId, "receipts"))) {
    assert.equal((await readFile(join(hostDir, a.quoteRoundId, "receipts", f), "utf8")).includes("203.0.113"), false, "no IP on disk");
  }
});

// ---------- M3 ----------

test("M3: a truncated receipt is quarantined, not fatal; the link can then be completed again", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const b = await bidder(a);
  const c = await bidder(a);
  const verifyChain = honestChain(a, [b, c]);
  await deliver(a, b, hostDir, verifyChain);
  const dir = join(hostDir, a.quoteRoundId, "receipts");
  await writeFile(join(dir, `${b.receipt.account}.json`), '{"kind":"bid-box-rec'); // simulate a torn write
  await writeFile(join(dir, "Junk12345678.json"), "[1,2,3]");
  const list = await listReceipts(hostDir, a);
  assert.equal(list.length, 0);
  const names = await readdir(dir);
  assert.equal(names.filter((n) => n.endsWith(".json")).length, 0);
  assert.equal(names.filter((n) => /\.corrupt-\d+$/.test(n)).length, 2);
  // Other bids still file; the damaged one can be re-filed by the same sender (link is still there).
  assert.equal((await deliver(a, c, hostDir, verifyChain)).delivery.state, "filed");
  assert.equal((await deliver(a, b, hostDir, verifyChain)).delivery.state, "filed");
  assert.equal((await listReceipts(hostDir, a)).length, 2);
});

test("M3: writes are atomic: exclusive create never overwrites, no temp files are left, modes are 0600", async () => {
  const a = quoteRound();
  const dir = await tmp();
  await saveLink(dir, a, "NoteOne12345", "https://x.example/a#k=1");
  await assert.rejects(saveLink(dir, a, "NoteOne12345", "https://x.example/b#k=2"), /EEXIST/);
  assert.equal(await readLinkFor(dir, a, "NoteOne12345"), "https://x.example/a#k=1");
  await saveReceipt(dir, a, { account: "NoteOne12345", kind: "bid-box-receipt" });
  await assert.rejects(saveReceipt(dir, a, { account: "NoteOne12345", kind: "other" }), /EEXIST/);
  await saveReceipt(dir, a, { account: "NoteOne12345", kind: "replaced" }, { overwrite: true });
  assert.equal((await listReceipts(dir, a))[0].kind, "replaced");
  await saveOpened(dir, a, { n: 1 });
  await saveOpened(dir, a, { n: 2 });
  for (const sub of ["links", "receipts", "."]) {
    const names = await readdir(join(dir, a.quoteRoundId, sub));
    assert.equal(names.some((n) => n.includes(".tmp-")), false, `no temp left in ${sub}`);
  }
  assert.equal((await stat(join(dir, a.quoteRoundId, "links", "NoteOne12345.link"))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, a.quoteRoundId, "opened.json"))).mode & 0o777, 0o600);
  // Concurrent exclusive writers: exactly one wins.
  const rs = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => saveLink(dir, a, "NoteTwo12345", `https://x.example/${i}#k=${i}`)));
  assert.equal(rs.filter((r) => r.status === "fulfilled").length, 1);
});

// ---------- H3 helper bits ----------

test("H3: openBids writes nothing when every bid fails to be checked, so it can be retried", async () => {
  const a = quoteRound();
  const hostDir = await tmp();
  const b = await bidder(a);
  await deliver(a, b, hostDir, honestChain(a, [b]));
  let reads = 0;
  const r = await openBids({
    quoteRound: a, baseDir: hostDir, readNote: async () => (reads++, { ok: false }),
    noteStatus: async () => { throw new Error("rpc down"); }, getTransaction: async () => null,
    readerKeypair: keypair(REQUESTER), confirm: true, nowUnix: a.revealAtUnix + 3,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, "CHECK_FAILED");
  assert.equal(reads, 0);
  await assert.rejects(readFile(join(hostDir, a.quoteRoundId, "opened.json")), /ENOENT/);
  // A partial failure still opens: one bid checked fine is not "every entry".
});

test("makeGetTransaction returns real instructions from a web3-shaped transaction; ALT indexes fail closed", async () => {
  const w = (await realWallet()).wallet;
  const acct = "NoteAcct1111111111111111111111111";
  const sys = Buffer.alloc(52);
  base58Decode(MEMODUE_PROGRAM_ID).copy(sys, 20);
  const k = (s) => ({ toBase58: () => s });
  const keys = [k(w), k(acct), k(SYSTEM_PROGRAM), k(MEMODUE_PROGRAM_ID)];
  const msg = {
    staticAccountKeys: keys,
    compiledInstructions: [
      { programIdIndex: 2, accountKeyIndexes: [0, 1], data: Uint8Array.from(sys) },
      { programIdIndex: 3, accountKeyIndexes: [1, 0, 9], data: Uint8Array.from([0]) },
    ],
  };
  const get = makeGetTransaction({ getTransaction: async () => ({ transaction: { message: msg }, meta: { err: null }, blockTime: 5, slot: 6 }) });
  const tx = await get("sig");
  assert.deepEqual(createTxProblems({ tx, account: acct, bidder: w }), []);
  assert.equal(tx.instructions[1].accounts[2], null, "an index beyond the static keys becomes null");
  assert.deepEqual(readInstructions({ instructions: [{ programIdIndex: 0, accounts: [0], data: "abc" }] }, [w]).map((i) => i.data.length), [0], "a string that is neither base64 of itself nor hex stays empty (fail closed)");
});

test("(d) legacy message.instructions keep their data, so a pre-v0 create still passes the chain check", async () => {
  const w = (await realWallet()).wallet;
  const acct = "NoteAcct1111111111111111111111111";
  const sys = Buffer.alloc(52);
  base58Decode(MEMODUE_PROGRAM_ID).copy(sys, 20);
  const k = (s) => ({ toBase58: () => s });
  // Legacy (pre-v0) web3.js: programId and accounts are PublicKey objects, data is a Buffer.
  const legacy = {
    accountKeys: [k(w), k(acct), k("11111111111111111111111111111111"), k(MEMODUE_PROGRAM_ID)],
    instructions: [
      { programId: k("11111111111111111111111111111111"), accounts: [k(w), k(acct)], data: sys },
      { programId: k(MEMODUE_PROGRAM_ID), accounts: [k(acct), k(w)], data: Buffer.from([0]) },
    ],
  };
  const get = makeGetTransaction({ getTransaction: async () => ({ transaction: { message: legacy }, meta: { err: null }, blockTime: 5, slot: 6 }) });
  const tx = await get("sig");
  assert.equal(tx.instructions[0].data.length, 52);
  assert.deepEqual(createTxProblems({ tx, account: acct, bidder: w }), []);
  // Same path, but the RPC returned the instruction data as base64 (JSON getTransaction).
  const asB64 = {
    accountKeys: legacy.accountKeys,
    instructions: [
      { programIdIndex: 2, accounts: [0, 1], data: sys.toString("base64") },
      { programIdIndex: 3, accounts: [1, 0], data: Buffer.from([0]).toString("base64") },
    ],
  };
  const getB64 = makeGetTransaction({ getTransaction: async () => ({ transaction: { message: asB64 }, meta: { err: null }, blockTime: 5, slot: 6 }) });
  assert.deepEqual(createTxProblems({ tx: await getB64("sig"), account: acct, bidder: w }), []);
  assert.deepEqual(instructionData(sys), sys);
  assert.deepEqual(instructionData(Uint8Array.from(sys)), sys);
  assert.deepEqual(instructionData([...sys]), sys);
  // JSON getTransaction form (standard base64, padded).
  assert.deepEqual(instructionData(sys.toString("base64")), sys);
  assert.equal(instructionData("$$$").length, 0);
  assert.equal(instructionData(null).length, 0);
  assert.equal(instructionData("abc").length, 0, "not padded base64");
});

test("(b) FACT: official noteStatus returns programId (from raw.owner); owner is accepted as an alias", async () => {
  // FACT, vendored official SDK: packages/slack-dm-sender/vendor/memodue-agent-tools/agent/sdk.mjs
  // lines 334-339: `const program = { programId: raw.owner };` then
  // `return { account, exists: true, ...program, ...summary, phase, text }`.
  // There is no top-level `owner` and no `creator`. We still accept `owner` as an alias.
  const a = quoteRound();
  const b = await bidder(a);
  const tx = await createTx({ wallet: b.wallet.wallet, account: b.receipt.account });
  const run = (status) => makeChainVerifier({ noteStatus: async () => status, getTransaction: async () => tx })({ quoteRound: a, receipt: b.receipt, linkInfo: null });
  const official = { exists: true, complete: true, readerBound: true, unlockUnix: a.revealAtUnix, expiryUnix: a.revealAtUnix + 86400, takedown: "none", phase: "waiting", createdUnix: NOW, programId: MEMODUE_PROGRAM_ID };
  assert.equal((await run(official)).ok, true, "the official shape (programId only) is accepted");
  assert.equal(noteProgramId(official), MEMODUE_PROGRAM_ID);
  const ownerOnly = { ...official };
  delete ownerOnly.programId;
  ownerOnly.owner = MEMODUE_PROGRAM_ID;
  assert.equal((await run(ownerOnly)).ok, true, "owner is accepted as an alias");
  assert.equal(noteProgramId(ownerOnly), MEMODUE_PROGRAM_ID);
  const both = { ...official, owner: "Vote111111111111111111111111111111111111111" };
  assert.equal((await run(both)).ok, true, "programId wins when both are present");
  const wrongOwner = { ...official };
  delete wrongOwner.programId;
  wrongOwner.owner = "Vote111111111111111111111111111111111111111";
  assert.ok((await run(wrongOwner)).fatal.includes("PROGRAM_MISMATCH"));
  const missing = { ...official };
  delete missing.programId;
  assert.ok((await run(missing)).fatal.includes("PROGRAM_MISMATCH"));
});

test("(a) when link() is not supported, atomicWrite falls back to an exclusive create of the final path", async () => {
  const dir = await tmp();
  const path = join(dir, "exclusive.txt");
  const realLink = fsOps.link;
  let saw = 0;
  fsOps.link = async () => {
    saw += 1;
    const err = new Error("operation not permitted");
    err.code = "EPERM";
    throw err;
  };
  try {
    await atomicWrite(path, "hello\n", { mode: 0o600 });
    assert.equal(saw, 1);
    assert.equal(await readFile(path, "utf8"), "hello\n");
    const { stat } = await import("node:fs/promises");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await assert.rejects(atomicWrite(path, "other\n"), /EEXIST/);
    assert.equal(await readFile(path, "utf8"), "hello\n", "the fallback is still exclusive");
    const leftover = (await readdir(dir)).filter((n) => n.includes(".tmp-"));
    assert.deepEqual(leftover, [], "the temp file is cleaned up after the fallback");
  } finally {
    fsOps.link = realLink;
  }
  // Other link errors still fail and clean up.
  const path2 = join(dir, "other.txt");
  fsOps.link = async () => {
    const err = new Error("disk full");
    err.code = "ENOSPC";
    throw err;
  };
  try {
    await assert.rejects(atomicWrite(path2, "x"), (e) => e.code === "ENOSPC");
    assert.equal((await readdir(dir)).includes("other.txt"), false);
    assert.deepEqual((await readdir(dir)).filter((n) => n.includes(".tmp-")), []);
  } finally {
    fsOps.link = realLink;
  }
  // ENOTSUP and EXDEV also take the fallback.
  for (const code of ["ENOTSUP", "EXDEV"]) {
    const p3 = join(dir, `via-${code}.txt`);
    fsOps.link = async () => {
      const err = new Error(code);
      err.code = code;
      throw err;
    };
    try {
      await atomicWrite(p3, code);
      assert.equal(await readFile(p3, "utf8"), code);
    } finally {
      fsOps.link = realLink;
    }
  }
});

test("(a) a failed fallback write is unlinked, so a retry can succeed", async () => {
  const dir = await tmp();
  const path = join(dir, "retry.txt");
  const realLink = fsOps.link;
  const realRename = fsOps.rename;
  const realOpen = fsOps.open;
  fsOps.link = async () => {
    const err = new Error("operation not permitted");
    err.code = "EPERM";
    throw err;
  };
  // Force the in-place write path: rename after the exclusive reserve also fails.
  fsOps.rename = async () => {
    const err = new Error("cross-device");
    err.code = "EXDEV";
    throw err;
  };
  let writes = 0;
  fsOps.open = async (p, flags, mode) => {
    const h = await realOpen(p, flags, mode);
    if (p === path && flags === "w") {
      writes += 1;
      if (writes === 1) {
        return {
          writeFile: async () => {
            const err = new Error("disk full");
            err.code = "ENOSPC";
            throw err;
          },
          sync: async () => {},
          close: () => h.close(),
        };
      }
    }
    return h;
  };
  try {
    await assert.rejects(atomicWrite(path, "first\n"), (e) => e.code === "ENOSPC");
    await assert.rejects(stat(path), (e) => e.code === "ENOENT", "the partial dest was removed");
    assert.deepEqual((await readdir(dir)).filter((n) => n.includes(".tmp-")), [], "temps were cleaned up");
    await atomicWrite(path, "second\n");
    assert.equal(await readFile(path, "utf8"), "second\n");
    assert.equal(writes, 2);
  } finally {
    fsOps.link = realLink;
    fsOps.rename = realRename;
    fsOps.open = realOpen;
  }
});

test("(c) listReceiptsById quarantines a truncated receipt the same way as listReceipts, so overview cannot 500", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const b = await bidder(a);
  await deliver(a, b, dir, honestChain(a, [b]));
  const recDir = join(dir, a.quoteRoundId, "receipts");
  await writeFile(join(recDir, `${b.receipt.account}.json`), '{"kind":"bid-box-rec');
  await writeFile(join(recDir, "JunkById123.json"), "[1,2]");
  const listed = await listReceiptsById(dir, a.quoteRoundId);
  assert.equal(listed.length, 0);
  const names = await readdir(recDir);
  assert.equal(names.filter((n) => n.endsWith(".json")).length, 0);
  assert.equal(names.filter((n) => /\.corrupt-\d+$/.test(n)).length, 2);
  // And it agrees with listReceipts.
  assert.deepEqual(await listReceipts(dir, a), listed);
});


// ---------- listing helpers ----------

test("getPublicQuoteRound / listPublicQuoteRounds return only the public projection and never read bids", async () => {
  const dir = await tmp();
  const a = quoteRound({ rules: { win: "lowest", currency: "SOL", title: "Task A" } });
  const b = quoteRound({ rules: { win: "lowest", title: "Task B" } }, NOW + 100);
  b.quoteRoundId = "bidbox_second0001";
  await saveQuoteRound(dir, a);
  await saveQuoteRound(dir, b);
  const bid = await bidder(a);
  await deliver(a, bid, dir, honestChain(a, [bid]));
  await saveOpened(dir, b, { entries: [{ read: { plaintext: '{"price": 424242}' } }], openedUnix: NOW + 900 });
  await mkdir(join(dir, "not-a-quote-round"), { recursive: true });
  await mkdir(join(dir, "bidbox_broken0001"), { recursive: true });
  await writeFile(join(dir, "bidbox_broken0001", "quote-round.json"), "{truncated");
  const one = await getPublicQuoteRound(dir, a.quoteRoundId, { nowUnix: NOW + 20 });
  assert.equal(one.schema, "bidbox-quote-round.v1");
  assert.equal(one.status, "open_for_bids");
  assert.equal(one.quoteRound.rules.title, "Task A");
  assert.deepEqual(one, (await import("../src/public-view.mjs")).publicQuoteRoundView(a, { nowUnix: NOW + 20, opened: null }), "same projection as quote-round.json");
  const all = await listPublicQuoteRounds(dir, { nowUnix: NOW + 20 });
  assert.deepEqual(all.map((v) => v.quoteRound.quoteRoundId), [b.quoteRoundId, a.quoteRoundId], "newest reveal first; broken and non-quote-round folders skipped");
  assert.equal(all.find((v) => v.quoteRound.quoteRoundId === b.quoteRoundId).status, "opened_tallied");
  const text = JSON.stringify(all);
  for (const bad of ["424242", bid.receipt.account, bid.wallet.wallet, "#k=", dir, "/links/", "receipts", "contact"]) assert.equal(text.includes(bad), false, bad);
  assert.equal(await getPublicQuoteRound(dir, "../etc"), null);
  assert.equal(await getPublicQuoteRound(dir, "bidbox_nothere001"), null);
  assert.equal(await getPublicQuoteRound(dir, "bidbox_broken0001"), null);
  assert.deepEqual(await listPublicQuoteRounds(join(dir, "missing")), []);
});
