import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createQuoteRound, normaliseMode, buildEnvelope, parseEnvelope, cleanContact, MAX_CONTACT_CHARS } from "../src/core.mjs";
import { submitBid, addBid, openBids, tally } from "../src/box.mjs";
import { readLinkFor, listReceipts } from "../src/store.mjs";
import { base58Encode, base58Decode, deliveryMessage, signDelivery, walletFromSecretKey, verifyDeliverySignature, fileDelivery, makeChainVerifier } from "../src/delivery.mjs";
import { publicQuoteRound, publicQuoteRoundView } from "../src/public-view.mjs";
import { buildOverview } from "../src/overview.mjs";
import { fetchQuoteRound, deliverToHost, normaliseServerUrl } from "../src/remote.mjs";
import { loadConfig } from "../src/config.mjs";
import { REQUESTER, BIDDER_A, NOW, quoteRound, tmp, keypair, stubCreate, realWallet, createTx, noteStatusFor } from "./helpers.mjs";

const NO_LINK = (v) => {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  assert.equal(/#k=|SECRETKEY|"link"/.test(text), false, "no link or key material");
};

// ---------- private mode (default) ----------

test("private is the default mode and any other mode is refused", () => {
  const a = quoteRound();
  assert.equal(a.rules.mode, "private");
  assert.equal(normaliseMode(undefined), "private");
  assert.equal(normaliseMode(""), "private");
  assert.throws(() => normaliseMode("open"), /MODE_NOT_SUPPORTED|not built yet/);
  assert.throws(() => quoteRound({ rules: { mode: "sealed-public", win: "lowest" } }), /not built yet/);
  assert.equal(createQuoteRound({ requester: REQUESTER, revealAt: NOW + 600, rules: { mode: "private" }, nowUnix: NOW }).rules.mode, "private");
});

// ---------- sealed contact (3A) ----------

test("cleanContact trims, collapses whitespace, strips control characters, caps length", () => {
  assert.equal(cleanContact(null), null);
  assert.equal(cleanContact("   "), null);
  assert.equal(cleanContact("  me@example.com \n\t now "), "me@example.com now");
  assert.equal(/[\u0000-\u001f\u202e]/.test(cleanContact("a\u0000b\u202ec")), false);
  assert.throws(() => cleanContact("x".repeat(MAX_CONTACT_CHARS + 1)), /CONTACT_TOO_LONG|limit/);
  assert.throws(() => cleanContact({ a: 1 }), /short text/);
});

test("contact rides inside the sealed envelope and is optional", () => {
  const a = quoteRound();
  const without = JSON.parse(buildEnvelope({ quoteRound: a, bidder: BIDDER_A, fields: { price: 3 } }).text);
  assert.equal("contact" in without, false);
  const withC = JSON.parse(buildEnvelope({ quoteRound: a, bidder: BIDDER_A, fields: { price: 3, contact: " @agent on example " } }).text);
  assert.equal(withC.contact, "@agent on example");
  const parsed = parseEnvelope(JSON.stringify(withC), a);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.contact, "@agent on example");
  assert.equal(parseEnvelope(JSON.stringify(without), a).contact, null);
});

test("contact shows only in the requester's tally after open, never in the overview or the public view", async () => {
  const a = quoteRound();
  const bidderDir = await tmp();
  const aucDir = await tmp();
  const create = stubCreate(a);
  const res = await submitBid({ quoteRound: a, fields: { price: 7, contact: "reach me at agent-7" }, baseDir: bidderDir, createAgentNote: create, payer: keypair(BIDDER_A), confirm: true, nowUnix: NOW + 5 });
  assert.equal(JSON.stringify(res).includes("agent-7"), false, "submit result does not echo the contact");
  await addBid({ quoteRound: a, receipt: res.receipt, link: await readLinkFor(bidderDir, a, res.receipt.account), baseDir: aucDir });
  const chain = {
    noteStatus: async () => ({ exists: true, complete: true, readerBound: true, unlockUnix: a.revealAtUnix, expiryUnix: a.revealAtUnix + 86400, takedown: "none", phase: "waiting", createdUnix: NOW }),
    getTransaction: async () => ({ err: null, accountKeys: [BIDDER_A, res.receipt.account], feePayer: BIDDER_A, blockTime: NOW + 10 }),
  };
  // Before open: overview and public view hold nothing of the contact.
  const before = JSON.stringify(await buildOverview({ baseDir: aucDir, chain: false }));
  assert.equal(before.includes("agent-7"), false);
  const readNote = async () => ({ ok: true, account: res.receipt.account, plaintext: create.calls[0].text, gate: { costLamports: 1 } });
  const opened = await openBids({ quoteRound: a, baseDir: aucDir, readNote, ...chain, readerKeypair: keypair(REQUESTER), confirm: true, nowUnix: a.revealAtUnix + 3 });
  assert.equal(opened.ok, true);
  const t = await tally({ quoteRound: a, baseDir: aucDir });
  assert.equal(t.ranked[0].contact, "reach me at agent-7");
  assert.match(t.contactNote, /untrusted/);
  assert.match(t.contactNote, /Nothing was sent/);
  const after = JSON.stringify(await buildOverview({ baseDir: aucDir, chain: false }));
  assert.equal(after.includes("agent-7"), false, "the overview never carries a contact");
  assert.equal(JSON.stringify(publicQuoteRoundView(a, { nowUnix: a.revealAtUnix + 9 })).includes("agent-7"), false);
});

// ---------- base58 and signature ----------

test("base58 round-trips and rejects junk", () => {
  for (const hex of ["00", "0000ff", "ff", "0102030405060708090a0b0c0d0e0f1011121314151617181920212223242526"]) {
    const bytes = Buffer.from(hex, "hex");
    assert.deepEqual(base58Decode(base58Encode(bytes)), bytes);
  }
  assert.throws(() => base58Decode("0OIl"), /base58/);
  assert.throws(() => base58Decode(""), /base58/);
});

test("delivery signature verifies only for the right wallet, message and link", async () => {
  const { secretKey, wallet } = await realWallet();
  const other = await realWallet();
  assert.equal(walletFromSecretKey(secretKey), wallet);
  assert.equal(walletFromSecretKey(secretKey.subarray(0, 32)), wallet, "a 32-byte seed also works");
  const base = { quoteRoundId: "bidbox_abcdefgh", account: "Acct1111111111111111111111111111", bidder: wallet, link: "https://x.test/r?account=A#k=SECRET" };
  const message = deliveryMessage(base);
  assert.equal(message.includes("SECRET"), false, "the message names the link only by hash");
  const sig = signDelivery({ secretKey, message });
  assert.equal(verifyDeliverySignature({ bidder: wallet, message, signature: sig }), true);
  assert.equal(verifyDeliverySignature({ bidder: other.wallet, message, signature: sig }), false);
  assert.equal(verifyDeliverySignature({ bidder: wallet, message: deliveryMessage({ ...base, link: `${base.link}2` }), signature: sig }), false);
  assert.equal(verifyDeliverySignature({ bidder: wallet, message: deliveryMessage({ ...base, quoteRoundId: "bidbox_zzzzzzzz" }), signature: sig }), false);
  assert.equal(verifyDeliverySignature({ bidder: wallet, message, signature: "nope" }), false);
  assert.equal(verifyDeliverySignature({ bidder: wallet, message, signature: undefined }), false);
  assert.throws(() => signDelivery({ secretKey: Buffer.alloc(5), message }), /32 or 64/);
});

// ---------- fileDelivery (1A, host side) ----------

async function deliveryFixture({ bidderWallet = null } = {}) {
  const a = quoteRound();
  const wallet = bidderWallet ?? (await realWallet());
  const bidderDir = await tmp();
  const hostDir = await tmp();
  const create = stubCreate(a);
  const res = await submitBid({ quoteRound: a, fields: { price: 9 }, baseDir: bidderDir, createAgentNote: create, payer: keypair(wallet.wallet), confirm: true, nowUnix: NOW + 5 });
  const link = await readLinkFor(bidderDir, a, res.receipt.account);
  const receipt = res.receipt;
  const message = deliveryMessage({ quoteRoundId: a.quoteRoundId, account: receipt.account, bidder: wallet.wallet, link });
  const signature = signDelivery({ secretKey: wallet.secretKey, message });
  const status = noteStatusFor(a);
  const tx = await createTx({ wallet: wallet.wallet, account: receipt.account, slot: 5 });
  const calls = { status: 0, tx: 0 };
  const verifyChain = makeChainVerifier({
    noteStatus: async () => (calls.status++, status),
    getTransaction: async () => (calls.tx++, tx),
  });
  return { text: create.calls[0].text, a, wallet, bidderDir, hostDir, receipt, link, signature, verifyChain, calls, status, tx, nowUnix: NOW + 20 };
}

const deliver = (f, over = {}) => fileDelivery({ quoteRound: f.a, receipt: f.receipt, link: f.link, signature: f.signature, baseDir: f.hostDir, verifyChain: f.verifyChain, nowUnix: f.nowUnix, ...over });

test("a signed, chain-checked bid is filed and the answer is for that account only", async () => {
  const f = await deliveryFixture();
  const r = await deliver(f);
  assert.equal(r.ok, true);
  assert.equal(r.delivery.state, "filed");
  assert.equal(r.delivery.idempotentReplay, false);
  assert.deepEqual(r.delivery.checked, { bidderSignature: true, chain: true });
  assert.equal(r.account, f.receipt.account);
  NO_LINK(r);
  assert.equal(JSON.stringify(r).includes("price"), false, "no amount in the acknowledgement");
  // On disk: link 0600, receipt marked delivered, block time trusted over the bidder's claim.
  const linkPath = join(f.hostDir, f.a.quoteRoundId, "links", `${f.receipt.account}.link`);
  assert.equal((await stat(linkPath)).mode & 0o777, 0o600);
  assert.equal(await readLink(f), f.link);
  const [stored] = await listReceipts(f.hostDir, f.a);
  assert.equal(stored.delivered, true);
  assert.equal(stored.submittedUnix, NOW + 10);
  assert.equal(stored.bidder, f.wallet.wallet);
  assert.equal("link" in stored, false);
});

const readLink = (f) => readLinkFor(f.hostDir, f.a, f.receipt.account);

test("a delivered bid flows through the existing open and tally path", async () => {
  const f = await deliveryFixture();
  await deliver(f);
  const readNote = async () => ({ ok: true, account: f.receipt.account, plaintext: f.text, gate: { costLamports: 1 } });
  const opened = await openBids({
    quoteRound: f.a, baseDir: f.hostDir, readNote, noteStatus: async () => f.status, getTransaction: async () => f.tx,
    readerKeypair: keypair(REQUESTER), confirm: true, nowUnix: f.a.revealAtUnix + 3,
  });
  assert.equal(opened.ok, true);
  const t = await tally({ quoteRound: f.a, baseDir: f.hostDir });
  assert.equal(t.ranked[0].price, 9);
  assert.equal(t.ranked[0].bidderVerified, true);
});

test("sending the same bid again is an idempotent replay, not a second filing", async () => {
  const f = await deliveryFixture();
  const first = await deliver(f);
  const again = await deliver(f, { nowUnix: f.nowUnix + 50 });
  assert.equal(again.delivery.state, "filed");
  assert.equal(again.delivery.idempotentReplay, true);
  assert.equal(again.delivery.filedUnix, first.delivery.filedUnix, "keeps the original filing time");
  assert.equal(f.calls.tx, 1, "the replay did not need a second chain check");
  assert.equal((await listReceipts(f.hostDir, f.a)).length, 1);
});

test("a different link for an already-filed note is refused and nothing is overwritten", async () => {
  const f = await deliveryFixture();
  await deliver(f);
  const evil = f.link.replace("SECRETKEYPART", "ATTACKERKEYPART");
  const signature = signDelivery({ secretKey: f.wallet.secretKey, message: deliveryMessage({ quoteRoundId: f.a.quoteRoundId, account: f.receipt.account, bidder: f.wallet.wallet, link: evil }) });
  await assert.rejects(deliver(f, { link: evil, signature }), /ALREADY_FILED/);
  assert.equal(await readLink(f), f.link);
});

test("squatting is refused: a signature from another wallet cannot file someone's note", async () => {
  const f = await deliveryFixture();
  const thief = await realWallet();
  const signature = signDelivery({ secretKey: thief.secretKey, message: deliveryMessage({ quoteRoundId: f.a.quoteRoundId, account: f.receipt.account, bidder: thief.wallet, link: f.link }) });
  await assert.rejects(deliver(f, { signature }), /BAD_SIGNATURE/);
  await assert.rejects(deliver(f, { signature: undefined }), /BAD_SIGNATURE/);
  assert.equal((await listReceipts(f.hostDir, f.a)).length, 0);
  assert.equal(f.calls.tx, 0, "the chain was not even asked");
});

test("a receipt that names a bidder who did not pay is refused by the chain check", async () => {
  const f = await deliveryFixture();
  f.tx.feePayer = (await realWallet()).wallet;
  await assert.rejects(deliver(f), /INVALID_BID/);
  assert.equal((await listReceipts(f.hostDir, f.a)).length, 0);
  await assert.rejects(readLink(f), /ENOENT/);
});

test("chain failures refuse the bid: missing note, wrong unlock, not reader bound, late, missing tx", async () => {
  for (const [patch, re] of [
    [{ exists: false }, /NOTE_MISSING/],
    [{ unlockUnix: 1 }, /UNLOCK_MISMATCH/],
    [{ readerBound: false }, /NOT_READER_BOUND/],
  ]) {
    const f = await deliveryFixture();
    Object.assign(f.status, patch);
    await assert.rejects(deliver(f), re);
  }
  const late = await deliveryFixture();
  late.tx.blockTime = late.a.bidDeadlineUnix + 5;
  await assert.rejects(deliver(late), /LATE_BID/);
  const noTx = await deliveryFixture();
  const verifyChain = makeChainVerifier({ noteStatus: async () => noTx.status, getTransaction: async () => null });
  await assert.rejects(deliver(noTx, { verifyChain }), /TX_NOT_FOUND/);
});

test("without a chain verifier, or when the RPC throws, nothing is filed", async () => {
  const f = await deliveryFixture();
  await assert.rejects(deliver(f, { verifyChain: null }), /VERIFY_UNAVAILABLE/);
  await assert.rejects(deliver(f, { verifyChain: async () => { throw new Error("rpc down https://x/#k=SECRET"); } }), (e) => e.code === "VERIFY_UNAVAILABLE" && !/#k=SECRET/.test(e.message));
  assert.equal((await listReceipts(f.hostDir, f.a)).length, 0);
  assert.throws(() => makeChainVerifier({}), /required/);
});

test("input checks: https link, key fragment, same note, bound to requester, not the requester, closed, full", async () => {
  const f = await deliveryFixture();
  await assert.rejects(deliver(f, { link: "http://devnet.memodue.com/read.html?account=x#k=1" }), /https/);
  await assert.rejects(deliver(f, { link: "not a url" }), /not a URL/);
  await assert.rejects(deliver(f, { link: "x".repeat(3000) }), /at most/);
  await assert.rejects(deliver(f, { link: undefined }), /link is required/);
  await assert.rejects(deliver(f, { link: f.link.replace(/#k=[^&]*/, "#z=1") }), /key fragment/);
  await assert.rejects(deliver(f, { link: f.link.replace(f.receipt.account, "OtherNote11111111111111111111111") }), /different note/);
  await assert.rejects(deliver(f, { link: f.link.replace(`r=${REQUESTER}`, `r=${BIDDER_A}`) }), /not bound to the requester/);
  await assert.rejects(deliver(f, { receipt: { ...f.receipt, quoteRoundId: "bidbox_other1234" } }), /different sealed quote round/);
  await assert.rejects(deliver(f, { receipt: { ...f.receipt, bidder: REQUESTER } }), /requester wallet/);
  await assert.rejects(deliver(f, { receipt: { ...f.receipt, createSignature: undefined } }), /createSignature/);
  await assert.rejects(deliver(f, { receipt: null }), /receipt is required/);
  await assert.rejects(deliver(f, { maxBids: 0 }), /QUOTE_ROUND_FULL|most bids/);
  assert.equal((await listReceipts(f.hostDir, f.a)).length, 0);
  // closed once opened
  await deliver(f);
  const g = await deliveryFixture();
  await openedMarker(g);
  await assert.rejects(deliver(g), /DELIVERY_CLOSED|already been opened/);
});

async function openedMarker(f) {
  const { saveOpened } = await import("../src/store.mjs");
  await saveOpened(f.hostDir, f.a, { entries: [], openedUnix: NOW });
}

test("a link stored without its receipt can be completed by the same sender", async () => {
  const f = await deliveryFixture();
  const { saveLink } = await import("../src/store.mjs");
  await saveLink(f.hostDir, f.a, f.receipt.account, f.link);
  const r = await deliver(f);
  assert.equal(r.delivery.state, "filed");
  assert.equal(r.delivery.idempotentReplay, false);
  assert.equal((await listReceipts(f.hostDir, f.a)).length, 1);
});

// ---------- public view (2A) ----------

test("public quoteRound is an allow-list: terms yes; receipts, links, counts, amounts, paths no", async () => {
  const a = quoteRound({ rules: { win: "lowest", currency: "SOL", title: "Translate 2 pages" } });
  const f = await deliveryFixture();
  void f;
  a.dataDir = "/secret/path";
  a.internalNote = "do not leak";
  a.rules.hiddenThing = "no";
  const pub = publicQuoteRound(a);
  const text = JSON.stringify(pub);
  for (const bad of ["secret/path", "do not leak", "hiddenThing", "receipts", "links"]) assert.equal(text.includes(bad), false, bad);
  assert.equal(pub.requester, REQUESTER);
  assert.equal(pub.rules.mode, "private");
  assert.equal(pub.rules.title, "Translate 2 pages");
  const view = publicQuoteRoundView(a, { nowUnix: NOW + 5 });
  assert.equal(view.ok, true);
  assert.equal(view.schema, "bidbox-quote-round.v1");
  assert.equal(view.status, "open_for_bids");
  assert.equal(view.acceptingBids, true);
  assert.equal(view.resultsVisibility, "requester");
  assert.equal(view.secondsToDeadline, a.bidDeadlineUnix - (NOW + 5));
  const keys = Object.keys(view).join(",");
  for (const bad of ["bidCount", "bids", "winner", "price", "ranked", "token", "count"]) assert.equal(keys.includes(bad), false, bad);
  assert.equal(publicQuoteRoundView(a, { nowUnix: a.revealAtUnix + 1 }).acceptingBids, false);
  assert.equal(publicQuoteRoundView(a, { nowUnix: a.revealAtUnix + 1 }).status, "revealable");
  assert.equal(publicQuoteRoundView(a, { nowUnix: a.revealAtUnix + 1, opened: {} }).status, "opened_tallied");
  assert.equal(publicQuoteRoundView(a, { nowUnix: a.revealAtUnix + 1, opened: {} }).secondsToReveal, null);
});

// ---------- remote client (2A + 1A, bidder side) ----------

const fakeFetch = (handler) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body } = await handler(url, init);
    return { status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
  };
  fn.calls = calls;
  return fn;
};

test("normaliseServerUrl: https only (http for localhost), no creds, no mainnet", () => {
  assert.equal(normaliseServerUrl("https://host.example/path?x=1"), "https://host.example");
  assert.equal(normaliseServerUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.throws(() => normaliseServerUrl("http://host.example"), /https/);
  assert.throws(() => normaliseServerUrl(""), /BIDBOX_SERVER_URL/);
  assert.throws(() => normaliseServerUrl(null), /BIDBOX_SERVER_URL/);
  assert.throws(() => normaliseServerUrl("https://u:p@host.example"), /credentials/);
  assert.throws(() => normaliseServerUrl("https://mainnet.example"), /mainnet/);
  assert.throws(() => normaliseServerUrl("nonsense"), /not a URL/);
  assert.equal(loadConfig({ BIDBOX_SERVER_URL: " https://h.example " }).serverUrl, "https://h.example");
  assert.equal(loadConfig({}).serverUrl, null);
});

test("fetchQuoteRound saves the public terms, pins the requester and never calls anything else", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const view = publicQuoteRoundView(a, { nowUnix: NOW + 5 });
  const fetchImpl = fakeFetch(() => ({ body: view }));
  const r = await fetchQuoteRound({ serverUrl: "https://host.example", quoteRoundId: a.quoteRoundId, baseDir: dir, expectRequester: REQUESTER, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.requesterPinned, true);
  assert.equal(r.acceptingBids, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, `https://host.example/bidbox/${a.quoteRoundId}/quote-round.json`);
  assert.equal(fetchImpl.calls[0].init.method, "GET");
  const saved = JSON.parse(await readFile(join(dir, a.quoteRoundId, "quote-round.json"), "utf8"));
  assert.equal(saved.requester, REQUESTER);
  // Refetching the same quote round is fine.
  await fetchQuoteRound({ serverUrl: "https://host.example", quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl });
});

test("fetchQuoteRound refuses a wrong requester, a conflicting id, a bad host reply and a missing host", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const view = publicQuoteRoundView(a, { nowUnix: NOW + 5 });
  const ok = fakeFetch(() => ({ body: view }));
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: a.quoteRoundId, baseDir: dir, expectRequester: BIDDER_A, fetchImpl: ok }), /REQUESTER_MISMATCH|different requester/);
  assert.deepEqual(await readdir(dir), [], "nothing saved on a mismatch");
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: "bad id!", baseDir: dir, fetchImpl: ok }), /not valid/);
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: "bidbox_otherone1", baseDir: dir, fetchImpl: ok }), /different sealed quote round/);
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl: fakeFetch(() => ({ body: { ok: true, schema: "other" } })) }), /did not return/);
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl: fakeFetch(() => ({ status: 404, body: { ok: false, code: "UNKNOWN_QUOTE_ROUND", message: "no" } })) }), /UNKNOWN_QUOTE_ROUND|no/);
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl: fakeFetch(() => ({ body: "<html>" })) }), /host answered/);
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl: async () => { throw new Error("ECONNREFUSED"); } }), /could not reach/);
  await assert.rejects(fetchQuoteRound({ serverUrl: null, quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl: ok }), /BIDBOX_SERVER_URL/);
  // A same-id quoteRound with a different requester already on disk is not overwritten.
  await fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl: ok });
  const swapped = { ...view, quoteRound: { ...view.quoteRound, requester: BIDDER_A } };
  await assert.rejects(fetchQuoteRound({ serverUrl: "https://h.example", quoteRoundId: a.quoteRoundId, baseDir: dir, fetchImpl: fakeFetch(() => ({ body: swapped })) }), /already saved locally/);
});

test("deliverToHost signs, posts the link once to the configured host, and returns only the filed state", async () => {
  const f = await deliveryFixture();
  const fetchImpl = fakeFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    const filed = await fileDelivery({ quoteRound: f.a, receipt: body.receipt, link: body.link, signature: body.signature, baseDir: f.hostDir, verifyChain: f.verifyChain, nowUnix: f.nowUnix });
    return { body: filed };
  });
  await assert.rejects(deliverToHost({ serverUrl: "https://h.example", quoteRound: f.a, account: f.receipt.account, baseDir: f.bidderDir, secretKey: f.wallet.secretKey, fetchImpl }), /confirm/);
  assert.equal(fetchImpl.calls.length, 0, "nothing was sent without confirm");
  const r = await deliverToHost({ serverUrl: "https://h.example", quoteRound: f.a, account: f.receipt.account, baseDir: f.bidderDir, secretKey: f.wallet.secretKey, confirm: true, fetchImpl });
  assert.equal(r.delivery.state, "filed");
  assert.equal(r.sentTo, "https://h.example");
  NO_LINK(r);
  assert.equal(fetchImpl.calls[0].url, `https://h.example/bidbox/${f.a.quoteRoundId}/bids`);
  assert.equal(fetchImpl.calls[0].init.method, "POST");
  assert.equal(fetchImpl.calls.length, 1);
  // The same call again is a replay.
  const again = await deliverToHost({ serverUrl: "https://h.example", quoteRound: f.a, account: f.receipt.account, baseDir: f.bidderDir, secretKey: f.wallet.secretKey, confirm: true, fetchImpl });
  assert.equal(again.delivery.idempotentReplay, true);
});

test("deliverToHost refuses the wrong key, an unknown bid, a missing host, and a host that does not say filed", async () => {
  const f = await deliveryFixture();
  const other = await realWallet();
  const base = { serverUrl: "https://h.example", quoteRound: f.a, account: f.receipt.account, baseDir: f.bidderDir, secretKey: f.wallet.secretKey, confirm: true };
  const never = fakeFetch(() => ({ body: { ok: true } }));
  await assert.rejects(deliverToHost({ ...base, secretKey: other.secretKey, fetchImpl: never }), /BIDDER_KEY_MISMATCH|not the wallet/);
  await assert.rejects(deliverToHost({ ...base, account: "Nope1111111111111111111111111111", fetchImpl: never }), /no receipt/);
  await assert.rejects(deliverToHost({ ...base, serverUrl: null, fetchImpl: never }), /BIDBOX_SERVER_URL/);
  await assert.rejects(deliverToHost({ ...base, secretKey: null, fetchImpl: never }), /MEMODUE_KEYPAIR/);
  assert.equal(never.calls.length, 0);
  await assert.rejects(deliverToHost({ ...base, fetchImpl: never }), /host answered|HOST_ERROR/);
  await assert.rejects(deliverToHost({ ...base, fetchImpl: fakeFetch(() => ({ status: 409, body: { ok: false, code: "ALREADY_FILED", message: "bid is already filed" } })) }), /already filed/);
  // A host error that echoes a link is redacted.
  await assert.rejects(deliverToHost({ ...base, fetchImpl: fakeFetch(() => ({ status: 400, body: { ok: false, code: "INVALID", message: "bad https://x.example/r?account=A#k=SECRETKEYPART" } })) }), (e) => !/SECRETKEYPART/.test(e.message));
  // A missing link file.
  const { rm } = await import("node:fs/promises");
  await rm(join(f.bidderDir, f.a.quoteRoundId, "links", `${f.receipt.account}.link`));
  await assert.rejects(deliverToHost({ ...base, fetchImpl: never }), /link file/);
});
