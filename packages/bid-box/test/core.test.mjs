import test from "node:test";
import assert from "node:assert/strict";
import {
  createQuoteRound, bidWindow, checkBidTiming, buildEnvelope, parseEnvelope, judgeBid, rankBids,
  linkMeta, buildReceipt, parseReveal, parseBidPrice, DOCUMENTED_CAPS, UNLOCK_GRID_PERIOD_SECS,
} from "../src/core.mjs";
import { REQUESTER, BIDDER_A, BIDDER_B, NOW, quoteRound, SECRET_FRAGMENT } from "./helpers.mjs";

test("reveal is aligned to the 3 second grid and parsed from +offsets", () => {
  const t = parseReveal("+600s", NOW);
  assert.ok(t >= NOW + 600 && t < NOW + 600 + UNLOCK_GRID_PERIOD_SECS);
  assert.equal((t - 1692803367) % 3, 0);
});

test("createQuoteRound sets a bid window that keeps notes from opening off-time", () => {
  const a = quoteRound();
  const w = bidWindow({ revealAtUnix: a.revealAtUnix });
  assert.equal(a.bidDeadlineUnix, w.lastBidUnix);
  assert.equal(a.firstBidUnix, w.firstBidUnix);
  // last bid: min lock 60 + safety 30 + grid 3 + slack 20 before reveal
  assert.equal(a.revealAtUnix - a.bidDeadlineUnix, 60 + 30 + 3 + 20);
  assert.equal(a.network, "solana-devnet");
  assert.equal(a.rules.onDuplicate, "last");
  assert.equal(JSON.stringify(a).includes("#k="), false);
});

test("createQuoteRound refuses a reveal that is too close", () => {
  assert.throws(() => createQuoteRound({ requester: REQUESTER, revealAt: NOW + 100, nowUnix: NOW }), /UNLOCK_TOO_SOON/);
});

test("createQuoteRound refuses a deadline after the last safe bid time and bad wallets", () => {
  const reveal = NOW + 600;
  assert.throws(() => createQuoteRound({ requester: REQUESTER, revealAt: reveal, bidDeadline: reveal - 10, nowUnix: NOW }), /DEADLINE_TOO_LATE/);
  assert.throws(() => createQuoteRound({ requester: "nope", revealAt: reveal, nowUnix: NOW }), /base58/);
  const ok = createQuoteRound({ requester: REQUESTER, revealAt: reveal, bidDeadline: "+300s", nowUnix: NOW });
  assert.ok(ok.bidDeadlineUnix <= NOW + 303);
});

test("a reveal beyond max unlock is not open for bids yet (it would be clamped to open early)", () => {
  const a = createQuoteRound({ requester: REQUESTER, revealAt: NOW + DOCUMENTED_CAPS.maxUnlockAfterCreateSecs + 5000, nowUnix: NOW + 5000 - 4000 });
  const early = checkBidTiming(a, NOW);
  assert.equal(early.ok, false);
  assert.equal(early.code, "TOO_EARLY");
  assert.equal(checkBidTiming(a, a.firstBidUnix).ok, true);
  assert.equal(checkBidTiming(a, a.bidDeadlineUnix + 1).code, "BID_DEADLINE_PASSED");
});

test("envelope ties the bid to the quote round and the bidder", () => {
  const a = quoteRound();
  const e = buildEnvelope({ quoteRound: a, bidder: BIDDER_A, fields: { price: 12.5, offer: "summarise 10 urls", quoteRoundId: "spoof" } });
  const obj = JSON.parse(e.text);
  assert.equal(obj.quoteRoundId, a.quoteRoundId);
  assert.equal(obj.bidder, BIDDER_A);
  assert.equal(obj.currency, "SOL");
  const parsed = parseEnvelope(e.text, a);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.price, 12.5);
});

test("envelope refuses non-numeric price, nested fields and oversize bids", () => {
  const a = quoteRound();
  assert.throws(() => buildEnvelope({ quoteRound: a, bidder: BIDDER_A, fields: { price: "abc" } }), /numeric price/);
  assert.throws(() => buildEnvelope({ quoteRound: a, bidder: BIDDER_A, fields: { price: 1, x: { y: 1 } } }), /string, number or boolean/);
  assert.throws(() => buildEnvelope({ quoteRound: a, bidder: BIDDER_A, fields: { price: 1, offer: "x".repeat(500) } }), /TEXT_TOO_LONG/);
});

test("parseEnvelope treats plaintext as untrusted and strips control characters", () => {
  const a = quoteRound();
  const bad = parseEnvelope('{"price":"1","offer":"hi\\u202e\\u0007there"}', a);
  assert.equal(bad.ok, true);
  assert.equal(/[\u202e\u0007]/.test(bad.offer), false);
  assert.equal(parseEnvelope("not json", a).ok, false);
  assert.equal(parseEnvelope("[1]", a).ok, false);
});

const receiptFor = (a, over = {}) => ({ version: 1, kind: "bid-box-receipt", quoteRoundId: a.quoteRoundId, account: "Note1" + "1".repeat(31), bidder: BIDDER_A, unlockUnix: a.revealAtUnix, createSignature: "Sg" + "2".repeat(60), submittedUnix: NOW, ...over });
const goodStatus = (a, over = {}) => ({ exists: true, complete: true, readerBound: true, unlockUnix: a.revealAtUnix, expiryUnix: a.revealAtUnix + 86400, takedown: "none", phase: "waiting", createdUnix: NOW, ...over });
const goodTx = (r, over = {}) => ({ err: null, accountKeys: [BIDDER_A, r.account], feePayer: BIDDER_A, blockTime: NOW + 10, ...over });

test("judgeBid accepts a bound, finished, on-time note whose creator matches the receipt", () => {
  const a = quoteRound();
  const r = receiptFor(a);
  const j = judgeBid({ quoteRound: a, receipt: r, status: goodStatus(a), tx: goodTx(r) });
  assert.equal(j.ok, true);
  assert.equal(j.bidderVerified, true);
  assert.equal(j.bidder, BIDDER_A);
  assert.equal(j.createdUnix, NOW + 10);
});

test("judgeBid flags the ways a bid can be bad", () => {
  const a = quoteRound();
  const r = receiptFor(a);
  const cases = [
    [goodStatus(a, { unlockUnix: a.revealAtUnix - 30 }), goodTx(r), "UNLOCK_MISMATCH"],
    [goodStatus(a, { readerBound: false }), goodTx(r), "NOT_READER_BOUND"],
    [goodStatus(a, { complete: false }), goodTx(r), "NOTE_UNFINISHED"],
    [{ exists: false }, goodTx(r), "NOTE_MISSING"],
    [goodStatus(a), goodTx(r, { blockTime: a.bidDeadlineUnix + 5 }), "LATE_BID"],
    [goodStatus(a), goodTx(r, { feePayer: BIDDER_B }), "BIDDER_MISMATCH"],
    [goodStatus(a), goodTx(r, { accountKeys: [BIDDER_A] }), "TX_NOTE_MISMATCH"],
    [goodStatus(a), goodTx(r, { err: { x: 1 } }), "TX_FAILED"],
  ];
  for (const [status, tx, code] of cases) {
    const j = judgeBid({ quoteRound: a, receipt: r, status, tx });
    assert.equal(j.ok, false, code);
    assert.ok(j.fatal.includes(code), `${code} in ${j.fatal}`);
  }
});

test("without a tx the bidder and time stay unverified but the bid is not rejected for it", () => {
  const a = quoteRound();
  const j = judgeBid({ quoteRound: a, receipt: receiptFor(a), status: goodStatus(a), tx: null });
  assert.equal(j.ok, true);
  assert.equal(j.bidderVerified, false);
  assert.ok(j.problems.some((p) => p.code === "TX_NOT_CHECKED"));
});

test("linkMeta reads the account and bound reader without returning a key", () => {
  const link = `https://devnet.memodue.com/read.html?account=${"Note1" + "1".repeat(31)}#${SECRET_FRAGMENT}&g=GATE&r=${REQUESTER}`;
  const m = linkMeta(link);
  assert.equal(m.account, "Note1" + "1".repeat(31));
  assert.equal(m.reader, REQUESTER);
  assert.equal(m.hasKey, true);
  assert.equal(JSON.stringify(m).includes("SECRETKEY"), false);
  assert.equal(linkMeta(link.replace(`&r=${REQUESTER}`, "")).reader, null);
});

test("buildReceipt flags an unlock that does not match the reveal", () => {
  const a = quoteRound();
  const r = buildReceipt({ quoteRound: a, created: { account: "Note1" + "1".repeat(31), unlockUnix: a.revealAtUnix - 9, signatures: ["Sg" + "2".repeat(60)] }, bidder: BIDDER_A, bytes: 100 });
  assert.equal(r.unlockMatchesReveal, false);
  assert.ok(r.warnings.length > 0);
  assert.equal(JSON.stringify(r).includes("#k="), false);
});

function entry(a, { account, bidder = BIDDER_A, price, createdUnix = NOW + 10, slot = 1, createSignature = "Sig" + account, ok = true, quoteRoundId = a.quoteRoundId, envBidder = bidder, read = true }) {
  const text = JSON.stringify({ v: 1, quoteRoundId: quoteRoundId, bidder: envBidder, price });
  return {
    account,
    verify: { ok, fatal: ok ? [] : ["UNLOCK_MISMATCH"], bidder, bidderVerified: true, createdUnix, slot, createSignature },
    read: read ? { ok: true, plaintext: text } : { ok: false, phase: "before-unlock" },
  };
}

test("rankBids: lowest wins, ties go to the earlier chain time, then account", () => {
  const a = quoteRound();
  const r = rankBids({ quoteRound: a, entries: [
    entry(a, { account: "B2", bidder: BIDDER_B, price: 9, createdUnix: NOW + 30 }),
    entry(a, { account: "A1", bidder: BIDDER_A, price: 9, createdUnix: NOW + 20 }),
    entry(a, { account: "C3", bidder: "11111111111111111111111111111111", price: 12 }),
  ] });
  assert.equal(r.winner.account, "A1");
  assert.equal(r.tie, true);
  assert.deepEqual(r.ranked.map((x) => x.rank), [1, 2, 3]);
});

test("rankBids: highest rule flips the order", () => {
  const a = quoteRound({ rules: { win: "highest" } });
  const r = rankBids({ quoteRound: a, entries: [entry(a, { account: "A1", price: 1 }), entry(a, { account: "B2", bidder: BIDDER_B, price: 5 })] });
  assert.equal(r.winner.account, "B2");
});

test("rankBids: multiple bids per wallet are allowed and the last one counts", () => {
  const a = quoteRound();
  const r = rankBids({ quoteRound: a, entries: [
    entry(a, { account: "A1", price: 20, createdUnix: NOW + 10 }),
    entry(a, { account: "A2", price: 1, createdUnix: NOW + 40 }),
    entry(a, { account: "B1", bidder: BIDDER_B, price: 30 }),
  ] });
  assert.equal(r.winner.account, "A2");
  assert.equal(r.winner.price, 1);
  assert.ok(r.excluded.find((x) => x.account === "A1").reason.includes("later bid counts"));
  assert.equal(r.ranked.length, 2);
});

test("last bid is decided by block time, then slot, then signature, then account", () => {
  const a = quoteRound();
  const same = { createdUnix: NOW + 10 };
  const r = rankBids({ quoteRound: a, entries: [
    entry(a, { account: "A1", price: 20, ...same, slot: 5, createSignature: "SigB" }),
    entry(a, { account: "A2", price: 1, ...same, slot: 5, createSignature: "SigC" }),
    entry(a, { account: "A0", price: 7, ...same, slot: 4, createSignature: "SigZ" }),
  ] });
  assert.equal(r.winner.account, "A2", "same time and slot: later signature counts");
  assert.deepEqual(r.excluded.map((x) => x.account).sort(), ["A0", "A1"]);
});

test("judgeBid rejects a bid paid by the requester wallet", () => {
  const a = quoteRound();
  const r = receiptFor(a, { bidder: REQUESTER });
  const j = judgeBid({
    quoteRound: a,
    receipt: r,
    status: goodStatus(a),
    tx: goodTx(r, { feePayer: REQUESTER, accountKeys: [REQUESTER, r.account] }),
  });
  assert.equal(j.ok, false);
  assert.ok(j.fatal.includes("REQUESTER_BLOCKED"));
});

test("parseBidPrice reads JSON or a bare number", () => {
  assert.equal(parseBidPrice('{"price": 4.2}').price, 4.2);
  assert.equal(parseBidPrice("11").price, 11);
  assert.equal(parseBidPrice("nope").ok, false);
});

test("createQuoteRound still works after the package fold", () => {
  const a = createQuoteRound({ requester: REQUESTER, revealAt: NOW + 600, nowUnix: NOW });
  assert.equal(a.network, "solana-devnet");
  assert.equal(a.rules.onDuplicate, "last");
});

test("rankBids excludes failed checks, other quoteRounds, spoofed bidders and unopened bids", () => {
  const a = quoteRound();
  const bad = entry(a, { account: "X1", price: 1, ok: false });
  const other = entry(a, { account: "X2", bidder: BIDDER_B, price: 1, quoteRoundId: "bidbox_other" });
  const spoof = entry(a, { account: "X3", bidder: "11111111111111111111111111111111", price: 1, envBidder: BIDDER_A });
  const unopened = entry(a, { account: "X5", bidder: "SysvarC1ock11111111111111111111111111111111", price: 1, read: false });
  const good = entry(a, { account: "G1", bidder: "Config1111111111111111111111111111111111111", price: 7 });
  const r = rankBids({ quoteRound: a, entries: [bad, other, spoof, unopened, good] });
  assert.equal(r.ranked.length, 1);
  assert.equal(r.winner.account, "G1");
  assert.equal(r.excluded.length, 4);
  assert.equal(r.winner.bidder, "Config1111111111111111111111111111111111111");
  assert.match(r.settlement, /does not hold or move funds/);
});

test("rankBids with no valid bids says so", () => {
  const a = quoteRound();
  const r = rankBids({ quoteRound: a, entries: [] });
  assert.equal(r.ok, false);
  assert.equal(r.winner, null);
});

test("documented caps are the fallback only", () => {
  assert.equal(DOCUMENTED_CAPS.maxUnlockAfterCreateSecs, 2592000);
  assert.equal(quoteRound().capsSource, "documented-fallback");
  assert.equal(quoteRound({ caps: { maxUnlockAfterCreateSecs: 604800 } }).capsSource, "quote");
});

test("publicResult keeps an object that appears twice, cuts cycles, and drops secret keys", async () => {
  const { publicResult } = await import("../src/redact.mjs");
  const shared = { account: "A", price: 1 };
  const loop = { name: "x" };
  loop.self = loop;
  const out = publicResult({ winner: shared, ranked: [shared], loop, link: "https://x/#k=abc", keypair: [1] });
  assert.deepEqual(out.ranked[0], shared);
  assert.equal(out.loop.self, undefined);
  assert.equal("link" in out, false);
  assert.equal("keypair" in out, false);
});
