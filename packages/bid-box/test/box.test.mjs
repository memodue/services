import test from "node:test";
import assert from "node:assert/strict";
import { stat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { submitBid, addBid, verifyAll, listBids, openBids, tally, probeEarlyOpen } from "../src/box.mjs";
import { readLinkFor } from "../src/store.mjs";
import { REQUESTER, BIDDER_A, BIDDER_B, NOW, quoteRound, tmp, keypair, stubCreate, SECRET_FRAGMENT } from "./helpers.mjs";

const NOT_SECRET = (value) => assert.equal(JSON.stringify(value).includes("SECRETKEY"), false, "no key material in output");

async function seal(a, dir, wallet, price, counter, extra = {}) {
  const create = stubCreate(a, { counter, ...extra });
  const res = await submitBid({
    quoteRound: a, fields: { price, offer: `offer ${price}` }, baseDir: dir, createAgentNote: create,
    payer: keypair(wallet), confirm: true, nowUnix: NOW + 5,
  });
  return { res, create };
}

function chainFor(a, bidders) {
  // bidders: Map account -> wallet
  const noteStatus = async ({ account }) => ({ exists: true, complete: true, readerBound: true, unlockUnix: a.revealAtUnix, expiryUnix: a.revealAtUnix + 86400, takedown: "none", phase: "waiting", createdUnix: NOW });
  const getTransaction = async (sig) => {
    const account = [...bidders.keys()].find((k) => sig.includes(k));
    if (!account) return null;
    return { err: null, accountKeys: [bidders.get(account), account], feePayer: bidders.get(account), blockTime: NOW + 10 };
  };
  return { noteStatus, getTransaction };
}

test("submit needs confirm and refuses outside the bid window", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const create = stubCreate(a);
  await assert.rejects(submitBid({ quoteRound: a, fields: { price: 1 }, baseDir: dir, createAgentNote: create, payer: keypair(BIDDER_A), nowUnix: NOW + 5 }), /CONFIRM_REQUIRED/);
  await assert.rejects(submitBid({ quoteRound: a, fields: { price: 1 }, baseDir: dir, createAgentNote: create, payer: keypair(BIDDER_A), confirm: true, nowUnix: a.bidDeadlineUnix + 1 }), /BID_DEADLINE_PASSED/);
  assert.equal(create.calls.length, 0, "nothing was created");
});

test("submit seals a reader-bound note at the reveal time and keeps the link out of the result", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const { res, create } = await seal(a, dir, BIDDER_A, 12.5, { n: 0 });
  assert.equal(create.calls.length, 1);
  const call = create.calls[0];
  assert.equal(call.reader, REQUESTER);
  assert.equal(call.unlockAt, a.revealAt);
  const env = JSON.parse(call.text);
  assert.equal(env.quoteRoundId, a.quoteRoundId);
  assert.equal(env.bidder, BIDDER_A);
  assert.equal(res.receipt.unlockMatchesReveal, true);
  NOT_SECRET(res);
  assert.equal(JSON.stringify(res).includes("#k="), false);
  // link file 0600
  const mode = (await stat(res.linkFile)).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.ok((await readLinkFor(dir, a, res.receipt.account)).includes(SECRET_FRAGMENT));
});

test("submit passes rpcUrl through to the SDK and refuses mainnet", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const create = stubCreate(a);
  await submitBid({ quoteRound: a, fields: { price: 1 }, baseDir: dir, createAgentNote: create, payer: keypair(BIDDER_A), confirm: true, nowUnix: NOW + 5, rpcUrl: "https://api.devnet.solana.com" });
  assert.equal(create.calls[0].rpcUrl, "https://api.devnet.solana.com");
  await assert.rejects(submitBid({ quoteRound: a, fields: { price: 1 }, baseDir: dir, createAgentNote: create, payer: keypair(BIDDER_A), confirm: true, nowUnix: NOW + 5, rpcUrl: "https://api.mainnet-beta.solana.com" }), /MAINNET_REFUSED/);
});

test("a note that comes back with a different unlock is flagged on the receipt", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const { res } = await seal(a, dir, BIDDER_A, 5, { n: 0 }, { unlockOffset: -30 });
  assert.equal(res.receipt.unlockMatchesReveal, false);
  assert.ok(res.receipt.warnings.some((w) => w.includes("does not match")));
});

test("addBid checks the link belongs to the receipt and to the requester", async () => {
  const a = quoteRound();
  const bidderDir = await tmp();
  const aucDir = await tmp();
  const { res } = await seal(a, bidderDir, BIDDER_A, 5, { n: 0 });
  const link = await readLinkFor(bidderDir, a, res.receipt.account);
  const added = await addBid({ quoteRound: a, receipt: res.receipt, link, baseDir: aucDir });
  assert.equal(added.ok, true);
  NOT_SECRET(added);
  await assert.rejects(addBid({ quoteRound: a, receipt: res.receipt, link, baseDir: aucDir }), /ALREADY_FILED/);
  const other = link.replace(res.receipt.account, "Other1" + "1".repeat(30));
  await assert.rejects(addBid({ quoteRound: a, receipt: res.receipt, link: other, baseDir: await tmp() }), /LINK_ACCOUNT_MISMATCH/);
  const wrongReader = link.replace(`&r=${REQUESTER}`, `&r=${BIDDER_B}`);
  await assert.rejects(addBid({ quoteRound: a, receipt: res.receipt, link: wrongReader, baseDir: await tmp() }), /LINK_NOT_BOUND_TO_REQUESTER/);
  const otherQuoteRound = { ...res.receipt, quoteRoundId: "bidbox_other" };
  await assert.rejects(addBid({ quoteRound: a, receipt: otherQuoteRound, link, baseDir: await tmp() }), /WRONG_QUOTE_ROUND/);
});

async function setup(bids) {
  const a = quoteRound();
  const bidderDir = await tmp();
  const aucDir = await tmp();
  const counter = { n: 0 };
  const owners = new Map();
  for (const [wallet, price] of bids) {
    const { res } = await seal(a, bidderDir, wallet, price, counter);
    const link = await readLinkFor(bidderDir, a, res.receipt.account);
    await addBid({ quoteRound: a, receipt: res.receipt, link, baseDir: aucDir });
    owners.set(res.receipt.account, wallet);
  }
  return { a, aucDir, owners, bidderDir };
}

test("list checks every filed bid against chain facts without spending", async () => {
  const { a, aucDir, owners } = await setup([[BIDDER_A, 10], [BIDDER_B, 8]]);
  const out = await listBids({ quoteRound: a, baseDir: aucDir, ...chainFor(a, owners) });
  assert.equal(out.count, 2);
  assert.ok(out.bids.every((b) => b.ok && b.counted && b.bidderVerified));
  NOT_SECRET(out);
});

test("list reports a bid whose note unlocks off-time and one whose tx is missing", async () => {
  const { a, aucDir, owners } = await setup([[BIDDER_A, 10], [BIDDER_B, 8]]);
  const chain = chainFor(a, owners);
  const [first] = [...owners.keys()];
  const entries = await verifyAll({
    quoteRound: a, baseDir: aucDir,
    noteStatus: async (args) => ({ ...(await chain.noteStatus(args)), ...(args.account === first ? { unlockUnix: a.revealAtUnix - 60 } : {}) }),
    getTransaction: async () => null,
  });
  assert.ok(entries.every((e) => !e.verify.ok));
  assert.ok(entries.find((e) => e.account === first).verify.fatal.includes("UNLOCK_MISMATCH"));
  assert.ok(entries.every((e) => e.verify.fatal.includes("TX_NOT_FOUND")));
});

test("a chain lookup error stops that bid from being read instead of crashing", async () => {
  const { a, aucDir } = await setup([[BIDDER_A, 10]]);
  const entries = await verifyAll({ quoteRound: a, baseDir: aucDir, noteStatus: async () => { throw new Error("rpc down"); } });
  assert.equal(entries[0].verify.ok, false);
  assert.equal(entries[0].counted, false);
  assert.deepEqual(entries[0].verify.fatal, ["CHECK_ERROR"]);
});

function readerStub(owners, plaintexts, opts = {}) {
  const calls = [];
  const fn = async ({ link, readerKeypair }) => {
    calls.push({ readerKeypair });
    const account = [...owners.keys()].find((k) => link.includes(k));
    if (opts.early) return { ok: false, phase: "before-unlock", reason: "the unlock time has not been reached yet" };
    return { ok: true, account, plaintext: plaintexts.get(account), gate: { costLamports: 13_652_520, signatures: ["Sg" + "3".repeat(60)] } };
  };
  fn.calls = calls;
  return fn;
}

test("open before the reveal reads nothing and pays nothing", async () => {
  const { a, aucDir, owners } = await setup([[BIDDER_A, 10]]);
  const readNote = readerStub(owners, new Map());
  const r = await openBids({ quoteRound: a, baseDir: aucDir, readNote, noteStatus: chainFor(a, owners).noteStatus, readerKeypair: keypair(REQUESTER), confirm: true, nowUnix: a.revealAtUnix - 1 });
  assert.equal(r.ok, false);
  assert.equal(r.phase, "waiting");
  assert.equal(readNote.calls.length, 0);
});

test("probeEarlyOpen asks the official read and reports it refused", async () => {
  const { a, aucDir, owners } = await setup([[BIDDER_A, 10]]);
  const readNote = readerStub(owners, new Map(), { early: true });
  const p = await probeEarlyOpen({ quoteRound: a, baseDir: aucDir, readNote, readerKeypair: keypair(REQUESTER), nowUnix: a.revealAtUnix - 20 });
  assert.equal(p.opened, false);
  assert.equal(p.phase, "before-unlock");
  assert.equal(readNote.calls.length, 1);
  await assert.rejects(probeEarlyOpen({ quoteRound: a, baseDir: aucDir, readNote, readerKeypair: keypair(REQUESTER), nowUnix: a.revealAtUnix + 1 }), /not an early probe/);
});

test("open needs confirm and the requester wallet", async () => {
  const { a, aucDir, owners } = await setup([[BIDDER_A, 10]]);
  const readNote = readerStub(owners, new Map());
  const base = { quoteRound: a, baseDir: aucDir, readNote, noteStatus: chainFor(a, owners).noteStatus, nowUnix: a.revealAtUnix + 3 };
  await assert.rejects(openBids({ ...base, readerKeypair: keypair(REQUESTER) }), /CONFIRM_REQUIRED/);
  await assert.rejects(openBids({ ...base, readerKeypair: keypair(BIDDER_B), confirm: true }), /NEEDS_READER_WALLET/);
  assert.equal(readNote.calls.length, 0);
});

test("open then tally ranks bids; a duplicate wallet bid is not even read", async () => {
  const a = quoteRound();
  const bidderDir = await tmp();
  const aucDir = await tmp();
  const owners = new Map();
  const texts = new Map();
  const counter = { n: 0 };
  for (const [wallet, price] of [[BIDDER_A, 20], [BIDDER_B, 8], [BIDDER_A, 1]]) {
    const create = stubCreate(a, { counter });
    const res = await submitBid({ quoteRound: a, fields: { price }, baseDir: bidderDir, createAgentNote: create, payer: keypair(wallet), confirm: true, nowUnix: NOW + 5 });
    texts.set(res.receipt.account, create.calls[0].text);
    owners.set(res.receipt.account, wallet);
    await addBid({ quoteRound: a, receipt: res.receipt, link: await readLinkFor(bidderDir, a, res.receipt.account), baseDir: aucDir });
  }
  let reads = 0;
  const readNote = async ({ link }) => {
    reads += 1;
    const account = [...owners.keys()].find((k) => link.includes(k));
    return { ok: true, account, plaintext: texts.get(account), gate: { costLamports: 1 } };
  };
  const opened = await openBids({ quoteRound: a, baseDir: aucDir, readNote, ...chainFor(a, owners), readerKeypair: keypair(REQUESTER), confirm: true, nowUnix: a.revealAtUnix + 3 });
  assert.equal(opened.ok, true);
  assert.equal(reads, 2, "the earlier bid was skipped, so only two reads were paid");
  NOT_SECRET(opened);
  assert.equal((await stat(opened.openedFile)).mode & 0o777, 0o600);
  const t = await tally({ quoteRound: a, baseDir: aucDir });
  assert.equal(t.ok, true);
  assert.equal(t.winner.price, 1);
  assert.equal(t.winner.bidder, BIDDER_A);
  assert.equal(t.excluded.length, 1);
  assert.ok(t.excluded[0].reason.includes("later bid counts"));
  NOT_SECRET(t);
});

test("addBid refuses a receipt from the requester wallet", async () => {
  const a = quoteRound();
  const bidderDir = await tmp();
  const { res } = await seal(a, bidderDir, BIDDER_A, 5, { n: 0 });
  const link = await readLinkFor(bidderDir, a, res.receipt.account);
  await assert.rejects(
    addBid({ quoteRound: a, receipt: { ...res.receipt, bidder: REQUESTER }, link, baseDir: await tmp() }),
    /REQUESTER_BLOCKED/,
  );
});

test("submit refuses the requester wallet before creating a note", async () => {
  const a = quoteRound();
  const create = stubCreate(a);
  await assert.rejects(
    submitBid({ quoteRound: a, fields: { price: 1 }, baseDir: await tmp(), createAgentNote: create, payer: keypair(REQUESTER), confirm: true, nowUnix: NOW + 5 }),
    /REQUESTER_BLOCKED/,
  );
  assert.equal(create.calls.length, 0);
});

test("tally before open says nothing is opened", async () => {
  const a = quoteRound();
  await assert.rejects(tally({ quoteRound: a, baseDir: await tmp() }), /NOT_OPENED/);
});

test("a read error is recorded for that bid and the others still open", async () => {
  const { a, aucDir, owners } = await setup([[BIDDER_A, 10], [BIDDER_B, 8]]);
  let n = 0;
  const readNote = async () => {
    n += 1;
    if (n === 1) throw new Error("gate down https://x.example/read#k=SECRETKEYPART");
    return { ok: false, phase: "gate-refused", reason: "no" };
  };
  const r = await openBids({ quoteRound: a, baseDir: aucDir, readNote, ...chainFor(a, owners), readerKeypair: keypair(REQUESTER), confirm: true, nowUnix: a.revealAtUnix + 3 });
  assert.equal(r.summary.length, 2);
  assert.equal(r.summary[0].phase, "error");
  assert.equal(JSON.stringify(r).includes("SECRETKEYPART"), false);
  const files = await readdir(join(aucDir, a.quoteRoundId));
  assert.ok(files.includes("opened.json"));
  assert.equal((await readFile(join(aucDir, a.quoteRoundId, "opened.json"), "utf8")).includes("SECRETKEYPART"), false);
});
