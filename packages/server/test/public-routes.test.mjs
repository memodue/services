import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { submitBid } from "../../bid-box/src/box.mjs";
import { makeChainVerifier, deliveryMessage, signDelivery } from "../../bid-box/src/delivery.mjs";
import { fetchQuoteRound, deliverToHost } from "../../bid-box/src/remote.mjs";
import { readLinkFor, saveQuoteRound, saveOpened, saveReceipt, saveLink, listReceipts } from "../../bid-box/src/store.mjs";
import { NOW, quoteRound, keypair, stubCreate, realWallet, SECRET_FRAGMENT, createTx, noteStatusFor } from "../../bid-box/test/helpers.mjs";
import { loadServerConfig, healthPayload } from "../src/config.mjs";
import { startServer, lazyChainVerifier } from "../src/server.mjs";
import { createRateLimiter, clientKey, normaliseIp, createHeaderDebugger } from "../src/rate-limit.mjs";
import { defaultOpenAndTally } from "../src/open-and-tally.mjs";
import { base58Decode } from "../../bid-box/src/delivery.mjs";
import { listReceipts as listRcpts } from "../../bid-box/src/store.mjs";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { JSON_CSP } from "../src/security-headers.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "mdsvc-public-"));
const counter = { n: 0 };
const SECRETISH = /#k=|SECRETKEYPART|TEST_AMOUNT/;

function memLog() {
  const lines = [];
  const add = (...a) => lines.push(a.join(" "));
  return { info: add, warn: add, error: add, lines };
}

async function boot({ env = {}, hooks = {} } = {}) {
  const dir = await tmp();
  const log = memLog();
  const started = await startServer({
    env: { BIDBOX_DIR: join(dir, "bidbox"), MEMODUE_LINK_DIR: join(dir, "links"), PORT: "0", HOST: "127.0.0.1", BIDBOX_PUBLIC_ROUTES: "true", ...env },
    hooks: { nowUnix: () => NOW + 20, log, ...hooks },
    listen: true,
  });
  const port = started.server.address().port;
  return { ...started, port, dir, bidboxDir: join(dir, "bidbox"), url: `http://127.0.0.1:${port}`, log };
}

async function req(url, path, init = {}) {
  const res = await fetch(`${url}${path}`, init);
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, headers: res.headers, body, text };
}

const post = (url, path, body, headers = { "content-type": "application/json" }) =>
  req(url, path, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

async function bidderFixture(a, { price = 9, w: given = null } = {}) {
  const w = given ?? (await realWallet());
  const bidderDir = await tmp();
  const create = stubCreate(a, { counter });
  const sub = await submitBid({ quoteRound: a, fields: { price, contact: "agent-9" }, baseDir: bidderDir, createAgentNote: create, payer: keypair(w.wallet), confirm: true, nowUnix: NOW + 5 });
  await saveQuoteRound(bidderDir, a);
  const link = await readLinkFor(bidderDir, a, sub.receipt.account);
  const status = noteStatusFor(a);
  const tx = await createTx({ wallet: w.wallet, account: sub.receipt.account });
  return { text: create.calls[0].text, w, bidderDir, sub, link, status, tx, receipt: sub.receipt };
}

const verifierFor = (f) => makeChainVerifier({ noteStatus: async () => f.status, getTransaction: async () => f.tx });
const signed = (a, f, link = f.link) => signDelivery({ secretKey: f.w.secretKey, message: deliveryMessage({ quoteRoundId: a.quoteRoundId, account: f.receipt.account, bidder: f.w.wallet, link }) });

test("config: public routes are off by default; limits parse; health reports the flag", () => {
  const off = loadServerConfig({});
  assert.equal(off.bidboxPublicRoutes, false);
  assert.equal(off.bidboxMaxBidsPerQuoteRound, 200);
  assert.equal(off.bidboxRateLimitPerMin, 30);
  assert.equal(off.autoReveal, false);
  const on = loadServerConfig({ BIDBOX_PUBLIC_ROUTES: "true", BIDBOX_MAX_BIDS_PER_QUOTE_ROUND: "5", BIDBOX_RATE_LIMIT_PER_MIN: "0" });
  assert.equal(on.bidboxPublicRoutes, true);
  assert.equal(on.bidboxMaxBidsPerQuoteRound, 5);
  assert.equal(off.bidboxMaxBidsPerBidder, 5);
  assert.equal(off.bidboxMaxBidsPerClient, 10);
  assert.equal(off.bidboxMaxConcurrentChecks, 4);
  assert.equal(off.bidboxDebugHeaders, false);
  const tuned = loadServerConfig({ BIDBOX_MAX_BIDS_PER_BIDDER: "2", BIDBOX_MAX_BIDS_PER_CLIENT: "3", BIDBOX_MAX_CONCURRENT_CHECKS: "0", BIDBOX_DEBUG_HEADERS: "true" });
  assert.equal(tuned.bidboxMaxBidsPerBidder, 2);
  assert.equal(tuned.bidboxMaxBidsPerClient, 3);
  assert.equal(tuned.bidboxMaxConcurrentChecks, 1, "never below 1");
  assert.equal(tuned.bidboxDebugHeaders, true);
  assert.equal(on.bidboxRateLimitPerMin, 0);
  assert.equal(loadServerConfig({ BIDBOX_MAX_BIDS_PER_QUOTE_ROUND: "-3" }).bidboxMaxBidsPerQuoteRound, 200);
  assert.equal(healthPayload(on).bidboxPublicRoutes, true);
  assert.equal(healthPayload(off).bidboxPublicRoutes, false);
});

test("rate limiter: sliding window (no 2x burst), retry-after, disabled at 0, evicts the oldest only", () => {
  let t = 0;
  const rl = createRateLimiter({ max: 2, windowMs: 1000, now: () => t, maxKeys: 3 });
  assert.equal(rl.take("a").ok, true); // t=0
  t = 900;
  assert.equal(rl.take("a").ok, true); // t=900
  const blocked = rl.take("a");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterSecs, 1);
  assert.equal(rl.take("b").ok, true, "another key is separate");
  t = 1001; // the t=0 hit has aged out, the t=900 hit has not
  assert.equal(rl.take("a").ok, true);
  assert.equal(rl.take("a").ok, false, "a fixed window would have allowed a burst of 4 around the boundary");
  // Eviction: the oldest-used key goes, the rest keep their counts (no clear()).
  t = 1100;
  rl.take("c");
  rl.take("d"); // size would be 4 (a, b, c, d): "b" is the least recently used
  assert.equal(rl.size(), 3);
  assert.equal(rl.take("a").ok, false, "a heavy key is not forgotten when others are added");
  assert.equal(createRateLimiter({ max: 0 }).take("x").ok, true);
});

test("client key: cf-connecting-ip, then the second-to-last X-Forwarded-For hop, then the socket; IPv6 /64 and ::ffff: normalised", () => {
  const sock = { remoteAddress: "9.9.9.9" };
  assert.equal(clientKey({ headers: { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "5.5.5.5, 6.6.6.6, 7.7.7.7" }, socket: sock }), "1.2.3.4");
  assert.equal(clientKey({ headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2, 3.3.3.3" }, socket: sock }), "2.2.2.2");
  assert.equal(clientKey({ headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2" }, socket: sock }), "1.1.1.1");
  assert.equal(clientKey({ headers: { "x-forwarded-for": "2.2.2.2" }, socket: sock }), "9.9.9.9", "one hop is only the proxy: use the socket");
  assert.equal(clientKey({ headers: {}, socket: sock }), "9.9.9.9");
  assert.equal(clientKey({ headers: {}, socket: {} }), "unknown");
  assert.equal(normaliseIp("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(normaliseIp("::FFFF:203.0.113.7"), "203.0.113.7");
  const a = normaliseIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
  const b = normaliseIp("2001:0db8:0001:0002::1");
  assert.equal(a, "2001:0db8:0001:0002::/64");
  assert.equal(a, b, "the same /64 is one bucket");
  assert.notEqual(a, normaliseIp("2001:db8:1:3::1"));
  assert.equal(normaliseIp("fe80::1%eth0"), "fe80:0000:0000:0000::/64");
  assert.equal(normaliseIp("[2001:db8::1]"), "2001:0db8:0000:0000::/64");
  assert.equal(normaliseIp("203.0.113.7"), "203.0.113.7");
  assert.equal(clientKey({ headers: { "cf-connecting-ip": "2001:db8:1:2::9" }, socket: sock }), "2001:0db8:0001:0002::/64");
});

test("header debug log is opt-in, bounded, address headers only, never bodies, urls or cookies", () => {
  const lines = [];
  const log = { info: (m) => lines.push(m) };
  const req = { headers: { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "1.2.3.4, 10.0.0.1", cookie: "session=SECRETCOOKIE", authorization: "Bearer SECRETTOKEN", "cf-ray": "abc" }, url: "/bidbox/x/bids?token=SECRETQUERY", socket: { remoteAddress: "10.0.0.2" } };
  const off = createHeaderDebugger({ enabled: false, log });
  off.note(req);
  assert.equal(lines.length, 0);
  const on = createHeaderDebugger({ enabled: true, limit: 3, log });
  for (let i = 0; i < 10; i++) on.note(req);
  assert.equal(lines.length, 3, "stops after the limit");
  assert.match(lines[0], /cf-connecting-ip=1\.2\.3\.4/);
  assert.match(lines[0], /cf-ray=present/);
  assert.match(lines[0], /key=1\.2\.3\.4/);
  assert.equal(lines.some((l) => /SECRET/.test(l)), false);
});

test("with BIDBOX_PUBLIC_ROUTES off (default) both routes are 404 and nothing is written", async () => {
  const a = quoteRound();
  const s = await boot({ env: { BIDBOX_PUBLIC_ROUTES: "false" } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    assert.equal((await req(s.url, `/bidbox/${a.quoteRoundId}/quote-round.json`)).status, 404);
    const r = await post(s.url, `/bidbox/${a.quoteRoundId}/bids`, {});
    assert.equal(r.status, 404);
    assert.equal((await req(s.url, "/healthz")).body.bidboxPublicRoutes, false);
  } finally {
    s.shutdown();
  }
});

test("GET quote-round.json is public, needs no token, and carries terms only", async () => {
  const a = quoteRound({ rules: { win: "lowest", currency: "SOL", title: "Quote: translate 2 pages" } });
  const s = await boot({ env: { OVERVIEW_TOKEN: "overview-token-not-real" } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    // Put sensitive material on the same disk: a receipt with a link, and an opened file with an amount.
    const f = await bidderFixture(a);
    await saveReceipt(s.bidboxDir, a, f.receipt);
    await saveLink(s.bidboxDir, a, f.receipt.account, f.link);
    await saveOpened(s.bidboxDir, a, { openedUnix: NOW + 700, entries: [{ account: f.receipt.account, read: { plaintext: '{"price": TEST_AMOUNT}' } }] });
    const r = await req(s.url, `/bidbox/${a.quoteRoundId}/quote-round.json`);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.schema, "bidbox-quote-round.v1");
    assert.equal(r.body.mode, "private");
    assert.equal(r.body.status, "opened_tallied");
    assert.equal(r.body.acceptingBids, false);
    assert.equal(r.body.quoteRound.requester, a.requester);
    assert.equal(r.body.quoteRound.rules.title, "Quote: translate 2 pages");
    assert.equal(SECRETISH.test(r.text), false);
    assert.equal(r.text.includes(f.receipt.account), false, "no bid account is listed");
    assert.equal(r.text.includes(f.w.wallet), false, "no bidder is listed");
    assert.equal(r.text.includes(s.bidboxDir), false, "no file path");
    assert.equal(/token|secret|keypair/i.test(r.text), false);
    assert.equal(r.headers.get("content-security-policy"), JSON_CSP);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.match(r.headers.get("strict-transport-security"), /max-age/);
    // Open for bids when nothing has been opened.
    const b = quoteRound({ rules: { win: "lowest" } }, NOW);
    b.quoteRoundId = "bidbox_openone0001";
    await saveQuoteRound(s.bidboxDir, b);
    const open = await req(s.url, `/bidbox/${b.quoteRoundId}/quote-round.json`);
    assert.equal(open.body.status, "open_for_bids");
    assert.equal(open.body.acceptingBids, true);
    assert.equal(open.body.secondsToDeadline, b.bidDeadlineUnix - (NOW + 20));
    // HEAD works, unknown ids are 404, wrong method is 405, odd ids fall through to 404.
    assert.equal((await req(s.url, `/bidbox/${b.quoteRoundId}/quote-round.json`, { method: "HEAD" })).status, 200);
    const unknown = await req(s.url, "/bidbox/bidbox_doesnotexist/quote-round.json");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, "UNKNOWN_QUOTE_ROUND");
    assert.equal((await req(s.url, `/bidbox/${b.quoteRoundId}/quote-round.json`, { method: "POST" })).status, 405);
    assert.equal((await req(s.url, `/bidbox/${b.quoteRoundId}/bids`)).status, 405);
    assert.equal((await req(s.url, "/bidbox/..%2F..%2Fetc/quote-round.json")).status, 404);
    // The authenticated overview is untouched.
    assert.equal((await req(s.url, "/bidbox/overview.json")).status, 401);
  } finally {
    s.shutdown();
  }
});

test("end to end over HTTP: get-quote-round, seal, deliver, filed; replay is idempotent; logs hold no link", async () => {
  const a = quoteRound();
  const f = await bidderFixture(a);
  const s2 = await boot({ hooks: { verifyChain: verifierFor(f) } });
  try {
    await saveQuoteRound(s2.bidboxDir, a);
    // The bidder side is a different machine with its own directory.
    const got = await fetchQuoteRound({ serverUrl: s2.url, quoteRoundId: a.quoteRoundId, baseDir: await tmp(), expectRequester: a.requester });
    assert.equal(got.acceptingBids, true);
    const first = await deliverToHost({ serverUrl: s2.url, quoteRound: a, account: f.receipt.account, baseDir: f.bidderDir, secretKey: f.w.secretKey, confirm: true });
    assert.equal(first.delivery.state, "filed");
    assert.equal(first.delivery.idempotentReplay, false);
    const again = await deliverToHost({ serverUrl: s2.url, quoteRound: a, account: f.receipt.account, baseDir: f.bidderDir, secretKey: f.w.secretKey, confirm: true });
    assert.equal(again.delivery.idempotentReplay, true);
    const [stored] = await listReceipts(s2.bidboxDir, a);
    assert.equal(stored.bidder, f.w.wallet);
    assert.equal(await readLinkFor(s2.bidboxDir, a, f.receipt.account), f.link);
    assert.equal(s2.log.lines.some((l) => SECRETISH.test(l) || l.includes(SECRET_FRAGMENT)), false, "logs never hold a link or key");
    assert.equal(s2.log.lines.some((l) => l.includes("bid filed")), true);
    // The public view still shows nothing about it.
    const view = await req(s2.url, `/bidbox/${a.quoteRoundId}/quote-round.json`);
    assert.equal(view.text.includes(f.receipt.account), false);
    assert.equal(view.body.status, "open_for_bids");
  } finally {
    s2.shutdown();
  }
});

test("POST refusals: bad signature, wrong bidder, chain failure, no verifier, closed, full", async () => {
  const a = quoteRound();
  const f = await bidderFixture(a);
  const other = await realWallet();
  const s = await boot({ env: { BIDBOX_MAX_BIDS_PER_QUOTE_ROUND: "1" }, hooks: { verifyChain: verifierFor(f) } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const path = `/bidbox/${a.quoteRoundId}/bids`;
    const body = { receipt: f.receipt, link: f.link, signature: signed(a, f) };
    // signature from another wallet
    const thief = signDelivery({ secretKey: other.secretKey, message: deliveryMessage({ quoteRoundId: a.quoteRoundId, account: f.receipt.account, bidder: other.wallet, link: f.link }) });
    const bad = await post(s.url, path, { ...body, signature: thief });
    assert.equal(bad.status, 403);
    assert.equal(bad.body.code, "BAD_SIGNATURE");
    assert.equal(bad.text.includes("#k="), false);
    assert.equal((await post(s.url, path, { ...body, signature: undefined })).body.code, "BAD_SIGNATURE");
    assert.equal((await post(s.url, path, { ...body, link: undefined })).status, 400);
    assert.equal((await post(s.url, path, { link: f.link, signature: body.signature })).status, 400, "no receipt");
    assert.equal((await listReceipts(s.bidboxDir, a)).length, 0);
    // chain failure
    f.tx.feePayer = other.wallet;
    const chain = await post(s.url, path, body);
    assert.equal(chain.status, 422);
    assert.equal(chain.body.code, "INVALID_BID");
    f.tx.feePayer = f.w.wallet;
    // good, then a second bid hits the cap
    assert.equal((await post(s.url, path, body)).status, 200);
    const g = await bidderFixture(a, { price: 3 });
    const second = await post(s.url, path, { receipt: g.receipt, link: g.link, signature: signed(a, g) });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, "QUOTE_ROUND_FULL");
    // different link for the same account is refused
    const evil = f.link.replace("SECRETKEYPART", "ATTACKERKEYPART");
    const squat = await post(s.url, path, { receipt: f.receipt, link: evil, signature: signed(a, f, evil) });
    assert.equal(squat.status, 409);
    assert.equal(squat.body.code, "ALREADY_FILED");
    assert.equal(await readLinkFor(s.bidboxDir, a, f.receipt.account), f.link);
    // closed after open
    const c = quoteRound({}, NOW);
    c.quoteRoundId = "bidbox_closedone01";
    await saveQuoteRound(s.bidboxDir, c);
    await saveOpened(s.bidboxDir, c, { entries: [], openedUnix: NOW + 700 });
    const h = await bidderFixture(c);
    const closed = await post(s.url, `/bidbox/${c.quoteRoundId}/bids`, { receipt: h.receipt, link: h.link, signature: signed(c, h) });
    assert.equal(closed.status, 409);
    assert.equal(closed.body.code, "DELIVERY_CLOSED");
    // unknown quote round
    assert.equal((await post(s.url, "/bidbox/bidbox_nothere0001/bids", body)).status, 404);
  } finally {
    s.shutdown();
  }
});

test("POST with no chain verifier available is a 503 and files nothing", async () => {
  const a = quoteRound();
  const f = await bidderFixture(a);
  const s = await boot({ env: { MEMODUE_TOOLS_SDK: "/nonexistent/sdk.mjs" } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const r = await post(s.url, `/bidbox/${a.quoteRoundId}/bids`, { receipt: f.receipt, link: f.link, signature: signed(a, f) });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, "VERIFY_UNAVAILABLE");
    assert.equal(r.text.includes("#k="), false);
    assert.equal((await listReceipts(s.bidboxDir, a)).length, 0);
  } finally {
    s.shutdown();
  }
});

test("POST body handling: media type, size, malformed JSON never echoes input", async () => {
  const a = quoteRound();
  const s = await boot({});
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const path = `/bidbox/${a.quoteRoundId}/bids`;
    const wrongType = await post(s.url, path, "{}", { "content-type": "text/plain" });
    assert.equal(wrongType.status, 415);
    const big = await post(s.url, path, JSON.stringify({ link: "x".repeat(40_000) }));
    assert.equal(big.status, 413);
    const bad = await post(s.url, path, '{"link":"https://x.example/r#k=SECRETKEYPART","oops"');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "INVALID_JSON");
    assert.equal(bad.text.includes("SECRETKEYPART"), false);
    assert.equal((await post(s.url, path, "[1,2]")).body.code, "INVALID_JSON");
    assert.equal((await post(s.url, path, "null")).body.code, "INVALID_JSON");
    assert.equal(s.log.lines.some((l) => l.includes("SECRETKEYPART")), false);
  } finally {
    s.shutdown();
  }
});

test("rate limit: POST returns 429 with Retry-After after the per-minute budget", async () => {
  const a = quoteRound();
  const s = await boot({ env: { BIDBOX_RATE_LIMIT_PER_MIN: "3" } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const path = `/bidbox/${a.quoteRoundId}/bids`;
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await post(s.url, path, {})).status);
    assert.deepEqual(codes.slice(0, 3), [400, 400, 400]);
    assert.deepEqual(codes.slice(3), [429, 429]);
    const last = await post(s.url, path, {});
    assert.ok(Number(last.headers.get("retry-after")) >= 1);
    assert.equal(last.body.code, "RATE_LIMITED");
    // GET has its own, larger budget, and the healthcheck is never limited.
    assert.equal((await req(s.url, `/bidbox/${a.quoteRoundId}/quote-round.json`)).status, 200);
    for (let i = 0; i < 20; i++) assert.equal((await req(s.url, "/healthz")).status, 200);
  } finally {
    s.shutdown();
  }
});

test("lazyChainVerifier loads the SDK per call, reads only, and closes the connection; no keypair is touched", async () => {
  const a = quoteRound();
  const f = await bidderFixture(a);
  const log = [];
  const sdk = {
    loadAgentGateConfig: async () => (log.push("gate"), { gate: true }),
    noteStatus: async ({ account }) => (log.push(`status:${account === f.receipt.account}`), noteStatusFor(a)),
    closeAgentRpc: () => log.push("closed"),
    loadKeypair: () => { throw new Error("must not load a keypair"); },
    createAgentNote: () => { throw new Error("must not spend"); },
  };
  const wireTx = await createTx({ wallet: f.w.wallet, account: f.receipt.account });
  const names = [f.w.wallet, f.receipt.account, "11111111111111111111111111111111", "AQXQkQQ9ot5habVHuM9gtGnqL8kpud1ufavgwxZkDExE"];
  const connection = {
    getTransaction: async () => ({
      transaction: { message: { staticAccountKeys: names.map((n) => ({ toBase58: () => n })), compiledInstructions: [
        { programIdIndex: 2, accountKeyIndexes: [0, 1], data: Uint8Array.from(wireTx.instructions[0].data) },
        { programIdIndex: 3, accountKeyIndexes: [1, 0], data: Uint8Array.from([0]) },
      ] } },
      meta: { err: null }, blockTime: NOW + 10, slot: 4,
    }),
  };
  const verify = lazyChainVerifier({ memodueRpcUrl: null }, { loadSdk: async () => ({ sdk, connectAgentRpc: async () => ({ connection }) }) });
  const r = await verify({ quoteRound: a, receipt: f.receipt, linkInfo: null });
  assert.equal(r.ok, true);
  assert.equal(r.bidderVerified, true);
  assert.equal(r.bidder, f.w.wallet);
  assert.deepEqual(log, ["gate", "status:true", "closed"]);
  // A failure still closes.
  const broken = lazyChainVerifier({}, { loadSdk: async () => ({ sdk: { ...sdk, noteStatus: async () => { throw new Error("rpc down"); } }, connectAgentRpc: async () => ({ connection }) }) });
  await assert.rejects(broken({ quoteRound: a, receipt: f.receipt }), /rpc down/);
  assert.equal(log.at(-1), "closed");
});

// ---------- review fixes over real HTTP ----------

const chainFor = (a, fixtures) =>
  makeChainVerifier({
    noteStatus: async () => noteStatusFor(a),
    getTransaction: async (sig) => {
      const f = fixtures.find((x) => sig.includes(x.receipt.account));
      return f ? createTx({ wallet: f.w.wallet, account: f.receipt.account }) : null;
    },
  });
const body = (a, f, link = f.link) => ({ receipt: f.receipt, link, signature: signed(a, f, link) });

test("H1 over HTTP: the attacker files first with the victim's note account and is refused; the victim then files", async () => {
  const a = quoteRound();
  const victim = await bidderFixture(a);
  const attacker = await realWallet();
  const s = await boot({ hooks: { verifyChain: chainFor(a, [victim]) } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const path = `/bidbox/${a.quoteRoundId}/bids`;
    const junk = victim.link.replace(/#k=[^&]*/, "#k=JUNKJUNK");
    const forgedReceipt = { ...victim.receipt, bidder: attacker.wallet };
    const sig = signDelivery({ secretKey: attacker.secretKey, message: deliveryMessage({ quoteRoundId: a.quoteRoundId, account: victim.receipt.account, bidder: attacker.wallet, link: junk }) });
    const r1 = await post(s.url, path, { receipt: forgedReceipt, link: junk, signature: sig });
    assert.equal(r1.status, 422);
    assert.equal(r1.body.code, "INVALID_BID");
    assert.equal((await listRcpts(s.bidboxDir, a)).length, 0);
    const r2 = await post(s.url, path, body(a, victim));
    assert.equal(r2.status, 200);
    assert.equal(await readLinkFor(s.bidboxDir, a, victim.receipt.account), victim.link);
  } finally {
    s.shutdown();
  }
});

test("H2 over HTTP: six concurrent bids against a cap of two store exactly two, and the chain checks are limited", async () => {
  const a = quoteRound();
  const fixtures = [];
  for (let i = 1; i <= 6; i++) fixtures.push(await bidderFixture(a, { price: i }));
  let inflight = 0;
  let peak = 0;
  const verifyChain = makeChainVerifier({
    noteStatus: async () => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 20));
      inflight -= 1;
      return noteStatusFor(a);
    },
    getTransaction: async (sig) => {
      const f = fixtures.find((x) => sig.includes(x.receipt.account));
      return createTx({ wallet: f.w.wallet, account: f.receipt.account });
    },
  });
  const s = await boot({ env: { BIDBOX_MAX_BIDS_PER_QUOTE_ROUND: "2", BIDBOX_RATE_LIMIT_PER_MIN: "0", BIDBOX_MAX_BIDS_PER_CLIENT: "0", BIDBOX_MAX_CONCURRENT_CHECKS: "2" }, hooks: { verifyChain } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const rs = await Promise.all(fixtures.map((f) => post(s.url, `/bidbox/${a.quoteRoundId}/bids`, body(a, f))));
    assert.equal(rs.filter((r) => r.status === 200).length, 2);
    assert.equal(rs.filter((r) => r.status === 409 && r.body.code === "QUOTE_ROUND_FULL").length, 4);
    assert.equal((await listRcpts(s.bidboxDir, a)).length, 2);
    assert.ok(peak <= 2, `at most 2 chain checks at once, saw ${peak}`);
  } finally {
    s.shutdown();
  }
});

test("L1 over HTTP: a chain-check failure is a fixed 503; the detail is only in the server log", async () => {
  const a = quoteRound();
  const f = await bidderFixture(a);
  const s = await boot({ hooks: { verifyChain: async () => { throw new Error("SDK_NOT_FETCHED at /opt/render/project/vendor/sdk.mjs using https://rpc.example/?key=abc"); } } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const r = await post(s.url, `/bidbox/${a.quoteRoundId}/bids`, body(a, f));
    assert.equal(r.status, 503);
    assert.equal(r.body.code, "VERIFY_UNAVAILABLE");
    assert.equal(/opt\/render|rpc\.example|SDK_NOT_FETCHED|key=abc/.test(r.text), false);
    assert.equal(s.log.lines.some((l) => /opt\/render/.test(l)), true, "the detail is logged server-side");
    assert.equal(s.log.lines.some((l) => SECRETISH.test(l)), false);
  } finally {
    s.shutdown();
  }
});

test("L3 over HTTP: per-wallet and per-client caps", async () => {
  const a = quoteRound();
  const w = await realWallet();
  const mine = [];
  for (let i = 1; i <= 3; i++) mine.push(await bidderFixture(a, { w, price: i }));
  const s = await boot({ env: { BIDBOX_MAX_BIDS_PER_BIDDER: "2", BIDBOX_RATE_LIMIT_PER_MIN: "0" }, hooks: { verifyChain: chainFor(a, mine) } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const path = `/bidbox/${a.quoteRoundId}/bids`;
    assert.equal((await post(s.url, path, body(a, mine[0]))).status, 200);
    assert.equal((await post(s.url, path, body(a, mine[1]))).status, 200);
    const third = await post(s.url, path, body(a, mine[2]));
    assert.equal(third.status, 409);
    assert.equal(third.body.code, "BIDDER_LIMIT");
    assert.equal((await post(s.url, path, body(a, mine[0]))).body.delivery.idempotentReplay, true);
  } finally {
    s.shutdown();
  }
  const b = quoteRound();
  b.quoteRoundId = "bidbox_clientcap01";
  const others = [];
  for (let i = 1; i <= 3; i++) others.push(await bidderFixture(b, { price: i }));
  const s2 = await boot({ env: { BIDBOX_MAX_BIDS_PER_CLIENT: "2", BIDBOX_RATE_LIMIT_PER_MIN: "0" }, hooks: { verifyChain: chainFor(b, others) } });
  try {
    await saveQuoteRound(s2.bidboxDir, b);
    const path = `/bidbox/${b.quoteRoundId}/bids`;
    assert.equal((await post(s2.url, path, body(b, others[0]))).status, 200);
    assert.equal((await post(s2.url, path, body(b, others[1]))).status, 200);
    const third = await post(s2.url, path, body(b, others[2]));
    assert.equal(third.status, 429);
    assert.equal(third.body.code, "CLIENT_LIMIT");
    // A different client address (behind Cloudflare) is unaffected.
    const viaCf = await post(s2.url, path, body(b, others[2]), { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" });
    assert.equal(viaCf.status, 200);
  } finally {
    s2.shutdown();
  }
});

test("M2 over HTTP: after the reveal a new bid is 409 DELIVERY_CLOSED; M3: a corrupt receipt does not break requests", async () => {
  const a = quoteRound();
  const f = await bidderFixture(a);
  const g = await bidderFixture(a, { price: 2 });
  let now = NOW + 20;
  const s = await boot({ hooks: { verifyChain: chainFor(a, [f, g]), nowUnix: () => now } });
  try {
    await saveQuoteRound(s.bidboxDir, a);
    const path = `/bidbox/${a.quoteRoundId}/bids`;
    assert.equal((await post(s.url, path, body(a, f))).status, 200);
    // Corrupt the stored receipt: the next request must not 500.
    await writeFile(join(s.bidboxDir, a.quoteRoundId, "receipts", `${f.receipt.account}.json`), '{"broken');
    const ok = await post(s.url, path, body(a, g));
    assert.equal(ok.status, 200);
    const names = await readdir(join(s.bidboxDir, a.quoteRoundId, "receipts"));
    assert.equal(names.some((n) => /\.corrupt-\d+$/.test(n)), true);
    assert.equal((await req(s.url, "/healthz")).status, 200);
    now = a.revealAtUnix + 5;
    const h = await bidderFixture(a, { price: 3 });
    const late = await post(s.url, path, body(a, h));
    assert.equal(late.status, 409);
    assert.equal(late.body.code, "DELIVERY_CLOSED");
  } finally {
    s.shutdown();
  }
});

// ---------- H3: defaultOpenAndTally with real-shaped SDK stubs ----------

async function openFixture() {
  const a = quoteRound();
  const dir = await tmp();
  const f = await bidderFixture(a, { price: 7 });
  await saveQuoteRound(dir, a);
  const hostDirChain = chainFor(a, [f]);
  const { fileDelivery } = await import("../../bid-box/src/delivery.mjs");
  await fileDelivery({ quoteRound: a, receipt: f.receipt, link: f.link, signature: signed(a, f), baseDir: dir, verifyChain: hostDirChain, nowUnix: NOW + 20 });
  return { a, dir, f };
}

function realShapedSdk({ a, f, calls, failStatus = false, plaintext }) {
  const wire = createTx({ wallet: f.w.wallet, account: f.receipt.account });
  return async () => {
    const tx = await wire;
    const names = [f.w.wallet, f.receipt.account, "11111111111111111111111111111111", "AQXQkQQ9ot5habVHuM9gtGnqL8kpud1ufavgwxZkDExE"];
    const connection = {
      getTransaction: async (sig, opts) => {
        calls.push(`getTransaction:${opts?.maxSupportedTransactionVersion}`);
        return {
          transaction: { message: { staticAccountKeys: names.map((n) => ({ toBase58: () => n })), compiledInstructions: [
            { programIdIndex: 2, accountKeyIndexes: [0, 1], data: Uint8Array.from(tx.instructions[0].data) },
            { programIdIndex: 3, accountKeyIndexes: [1, 0], data: Uint8Array.from([0]) },
          ] } },
          meta: { err: null }, blockTime: NOW + 10, slot: 4,
        };
      },
    };
    return {
      connectAgentRpc: async (args) => (calls.push(`connect:${Object.keys(args).join(",")}`), { connection }),
      sdk: {
        loadKeypair: () => ({ publicKey: { toBase58: () => a.requester } }),
        loadAgentGateConfig: async () => ({ gate: true }),
        // The real SDK takes ONE options object and reads options.account.
        noteStatus: async (opts) => {
          calls.push(`noteStatus:${typeof opts?.account}`);
          if (failStatus || typeof opts?.account !== "string") throw new Error("noteStatus got a non-string account");
          return noteStatusFor(a);
        },
        readNote: async ({ link }) => (calls.push("readNote"), { ok: true, phase: "readable", plaintext, gate: { costLamports: 1 } }),
        closeAgentRpc: () => calls.push("closed"),
      },
    };
  };
}

test("H3: defaultOpenAndTally wires noteStatus, getTransaction and closeAgentRpc like the CLI, and ranks the bid", async () => {
  const { a, dir, f } = await openFixture();
  const calls = [];
  // Reuse the envelope text the bidder sealed so the opened bid matches the receipt.
  const loadSdk = realShapedSdk({ a, f, calls, plaintext: f.text });
  const out = await defaultOpenAndTally(a, { baseDir: dir, env: { MEMODUE_READER_KEYPAIR: "/nonexistent/reader.json" }, loadSdk, nowUnix: a.revealAtUnix + 3 });
  assert.equal(out.opened.ok, true);
  assert.equal(out.tally.ranked.length, 1);
  assert.equal(out.tally.ranked[0].price, 7);
  assert.equal(out.tally.ranked[0].bidderVerified, true, "the create tx was checked, so the bidder is verified");
  assert.ok(calls.includes("noteStatus:string"));
  assert.ok(calls.includes("getTransaction:0"));
  assert.equal(calls.at(-1), "closed");
});

test("H3: when every check fails nothing is written, the SDK is still closed, and the next try can succeed", async () => {
  const { a, dir, f } = await openFixture();
  const calls = [];
  const env = { MEMODUE_READER_KEYPAIR: "/nonexistent/reader.json" };
  await assert.rejects(defaultOpenAndTally(a, { baseDir: dir, env, loadSdk: realShapedSdk({ a, f, calls, failStatus: true, plaintext: f.text }), nowUnix: a.revealAtUnix + 3 }), (e) => e.code === "CHECK_FAILED");
  assert.equal(calls.at(-1), "closed");
  assert.equal(calls.includes("readNote"), false, "nothing was read, so nothing was paid");
  await assert.rejects(readFile(join(dir, a.quoteRoundId, "opened.json")), /ENOENT/);
  const again = await defaultOpenAndTally(a, { baseDir: dir, env, loadSdk: realShapedSdk({ a, f, calls: [], plaintext: f.text }), nowUnix: a.revealAtUnix + 3 });
  assert.equal(again.opened.ok, true);
});
