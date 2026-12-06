import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuoteRound } from "../../bid-box/src/core.mjs";
import { saveQuoteRound, saveReceipt, saveOpened, saveLink } from "../../bid-box/src/store.mjs";
import { REQUESTER, BIDDER_A, BIDDER_B } from "../../bid-box/test/helpers.mjs";
import { loadServerConfig, parseBool, secretsForMode, healthPayload, normaliseCommit } from "../src/config.mjs";
import { securityHeaders, JSON_CSP, HTML_CSP, HSTS, cssHash } from "../src/security-headers.mjs";
import { createStorage, STORAGE_KIND_DISK } from "../src/storage.mjs";
import { startServer } from "../src/server.mjs";
import { createScheduler } from "../src/scheduler.mjs";
import { persistLink } from "../src/persist-link.mjs";
import { checkOverviewAuth, unauthorizedHeaders, BASIC_CHALLENGE } from "../src/auth.mjs";
import { OVERVIEW_CSS, renderOverviewPage } from "../src/overview-page.mjs";

const T0 = 1_800_000_000;
const SECRET = "test-signing-secret-not-real";
const TOKEN = "FAKE_TOKEN_FOR_TESTS";
const OVERVIEW = "overview-token-not-real";
const FRAGMENT = "k=TEST_FRAGMENT_do_not_leak";
const NOW = T0 + 200;

function acc(tag) {
  return `${tag}${"1".repeat(32 - tag.length)}`;
}

function rec(quoteRound, { account, bidder, submittedUnix, unlockUnix = null }) {
  const unlock = unlockUnix ?? quoteRound.revealAtUnix;
  return {
    version: 1,
    kind: "bid-box-receipt",
    network: "solana-devnet",
    quoteRoundId: quoteRound.quoteRoundId,
    account,
    bidder,
    unlockUnix: unlock,
    unlockMatchesReveal: unlock === quoteRound.revealAtUnix,
    createSignature: `Sg${account}`,
    signatures: [`Sg${account}`],
    submittedUnix,
    warnings: [],
  };
}

async function tmp(prefix = "mdsvc-server-") {
  return mkdtemp(join(tmpdir(), prefix));
}

async function listenApp(options) {
  const started = await startServer({ env: options.env, hooks: options.hooks || {}, listen: true });
  const addr = started.server.address();
  return { ...started, port: addr.port, host: addr.address };
}

async function get(port, path, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* html or empty */
  }
  return { status: res.status, headers: res.headers, body, text };
}

function sign(body, ts = NOW, secret = SECRET) {
  return `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
}

async function postSlack(port, path, body, { ts = NOW, secret = SECRET, signature } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": String(ts),
      "x-slack-signature": signature ?? sign(body, ts, secret),
    },
    body,
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* empty or text */
  }
  return { status: res.status, body: parsed, text };
}

test("parseBool and SLACK_ENABLED default to false", () => {
  assert.equal(parseBool(undefined, false), false);
  assert.equal(parseBool("", false), false);
  assert.equal(parseBool("true", false), true);
  assert.equal(parseBool("FALSE", false), false);
  const cfg = loadServerConfig({ MEMODUE_NETWORK: "devnet" });
  assert.equal(cfg.slackEnabled, false);
  assert.equal(cfg.autoReveal, false);
  assert.equal(cfg.host, "0.0.0.0");
  assert.deepEqual(secretsForMode(cfg).boot, []);
  assert.deepEqual(secretsForMode(cfg).slack, []);
  assert.deepEqual(secretsForMode(cfg).keypair, []);
});

test("loadServerConfig refuses mainnet labels and RPC URLs", () => {
  assert.throws(() => loadServerConfig({ MEMODUE_NETWORK: "mainnet-beta" }), /REFUSE_MAINNET/);
  assert.throws(() => loadServerConfig({ MEMODUE_RPC_URL: "https://api.mainnet-beta.solana.com" }), /REFUSE_MAINNET/);
});

test("storage interface is disk and can be constructed without secrets", async () => {
  const dir = await tmp();
  const store = createStorage({ bidboxDir: join(dir, "bidbox"), linkDir: join(dir, "links") });
  assert.equal(store.kind, STORAGE_KIND_DISK);
  await store.ensure();
  const health = await store.health();
  assert.equal(health.bidbox, "ok");
  assert.equal(health.links, "ok");
  await rm(dir, { recursive: true, force: true });
});

test("persistLink honours MEMODUE_LINK_DIR and never writes under home by default when set", async () => {
  const dir = await tmp();
  const link = `https://devnet.memodue.com/read.html?account=Acc111111111111111111111111111#${FRAGMENT}&g=G`;
  const out = persistLink(link, { linkDir: dir, account: "Acc111111111111111111111111111" });
  assert.ok(out.path.startsWith(dir));
  const written = await readFile(out.path, "utf8");
  assert.equal(written, link);
  await rm(dir, { recursive: true, force: true });
});

test("Slack-off boot needs no secrets: /health and /healthz work, Slack routes 404, overview fails closed", async () => {
  const dir = await tmp();
  const env = {
    PORT: "0",
    MEMODUE_NETWORK: "devnet",
    SLACK_ENABLED: "false",
    AUTO_REVEAL: "false",
    BIDBOX_DIR: join(dir, "bidbox"),
    MEMODUE_LINK_DIR: join(dir, "links"),
  };
  const started = await listenApp({ env });
  try {
    assert.equal(started.config.slackEnabled, false);
    assert.equal(started.server.address().address, "0.0.0.0");
    const healthz = await get(started.port, "/healthz");
    const health = await get(started.port, "/health");
    assert.equal(healthz.status, 200);
    assert.equal(health.status, 200);
    assert.equal(healthz.body.ok, true);
    assert.equal(healthz.body.slackEnabled, false);
    assert.equal(healthz.body.autoReveal, false);
    assert.equal(healthz.body.overviewAuthConfigured, false);
    assert.equal(healthz.body.keypairPathConfigured, false);
    assert.equal(health.body.service, healthz.body.service);
    for (const path of ["/slack/command", "/slack/commands", "/slack/interactions"]) {
      const res = await postSlack(started.port, path, "command=/memodue&user_id=U1");
      assert.equal(res.status, 404, path);
    }
    const overview = await get(started.port, "/bidbox");
    const json = await get(started.port, "/bidbox/overview.json");
    assert.equal(overview.status, 503);
    assert.equal(json.status, 503);
  } finally {
    started.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("overview is 401 without a token header and 200 with Bearer or Basic; amounts stay hidden until tally", async () => {
  const dir = await tmp();
  const baseDir = join(dir, "bidbox");
  const open = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 3600,
    nowUnix: T0,
    quoteRoundId: "bidbox_serveropen001",
    rules: { title: "Host a summariser", win: "lowest", currency: "SOL" },
  });
  const early = rec(open, { account: acc("SrvA1"), bidder: BIDDER_A, submittedUnix: T0 + 60 });
  const later = rec(open, { account: acc("SrvA2"), bidder: BIDDER_A, submittedUnix: T0 + 120 });
  const other = rec(open, { account: acc("SrvB1"), bidder: BIDDER_B, submittedUnix: T0 + 90 });
  await saveQuoteRound(baseDir, open);
  for (const r of [early, later, other]) {
    await saveReceipt(baseDir, open, r);
    await saveLink(baseDir, open, r.account, `https://devnet.memodue.com/read.html?account=${r.account}#${FRAGMENT}&g=G&r=${REQUESTER}`);
  }
  const past = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 500,
    nowUnix: T0 - 100,
    quoteRoundId: "bidbox_serverhist001",
    rules: { title: "Last week's RFQ", win: "lowest", currency: "SOL" },
  });
  const winText = JSON.stringify({ v: 1, quoteRoundId: past.quoteRoundId, bidder: BIDDER_A, price: 7 });
  const loseText = JSON.stringify({ v: 1, quoteRoundId: past.quoteRoundId, bidder: BIDDER_B, price: 12 });
  const winRec = rec(past, { account: acc("HistA"), bidder: BIDDER_A, submittedUnix: T0 });
  const loseRec = rec(past, { account: acc("HistB"), bidder: BIDDER_B, submittedUnix: T0 + 1 });
  await saveQuoteRound(baseDir, past);
  await saveReceipt(baseDir, past, winRec);
  await saveReceipt(baseDir, past, loseRec);
  await saveOpened(baseDir, past, {
    version: 1,
    quoteRoundId: past.quoteRoundId,
    openedUnix: T0 + 600,
    entries: [
      { account: winRec.account, counted: true, verify: { ok: true }, read: { ok: true, plaintext: winText } },
      { account: loseRec.account, counted: true, verify: { ok: true }, read: { ok: true, plaintext: loseText } },
    ],
  });

  const env = {
    PORT: "0",
    MEMODUE_NETWORK: "devnet",
    OVERVIEW_TOKEN: OVERVIEW,
    BIDBOX_DIR: baseDir,
    MEMODUE_LINK_DIR: join(dir, "links"),
    SLACK_ENABLED: "false",
  };
  const started = await listenApp({ env, hooks: { nowUnix: () => T0 + 200 } });
  try {
    const denied = await get(started.port, "/bidbox/overview.json");
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get("www-authenticate"), BASIC_CHALLENGE);
    const deniedPage = await get(started.port, "/bidbox");
    assert.equal(deniedPage.status, 401);
    assert.equal(deniedPage.headers.get("www-authenticate"), BASIC_CHALLENGE);
    const wrong = await get(started.port, "/bidbox", { authorization: "Bearer no" });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("www-authenticate"), BASIC_CHALLENGE);
    const bearer = await get(started.port, "/bidbox/overview.json", { authorization: `Bearer ${OVERVIEW}` });
    assert.equal(bearer.status, 200);
    const active = bearer.body.active.find((a) => a.quoteRoundId === open.quoteRoundId);
    assert.ok(active);
    assert.equal(active.counts.counted, 2);
    assert.equal(active.counts.uniqueBidders, 2);
    const activeDump = JSON.stringify(active);
    assert.doesNotMatch(activeDump, /"price"\s*:/);
    assert.doesNotMatch(activeDump, /#k=/);
    assert.doesNotMatch(activeDump, /TEST_FRAGMENT/);
    const hist = bearer.body.history.find((a) => a.quoteRoundId === past.quoteRoundId);
    assert.ok(hist?.outcome?.winner);
    const basic = Buffer.from(`requester:${OVERVIEW}`).toString("base64");
    const page = await get(started.port, "/bidbox", { authorization: `Basic ${basic}` });
    assert.equal(page.status, 200);
    assert.match(page.text, /Host a summariser/);
    assert.match(page.text, /Last week's RFQ/);
    assert.match(page.text, /Winner/);
    assert.doesNotMatch(page.text, /style\s*=/i);
    assert.doesNotMatch(page.text, /<script/i);
    assert.match(page.text, /<rect class="bar /);
    const styleBody = page.text.match(/<style>([\s\S]*?)<\/style>/);
    assert.ok(styleBody);
    const pageHash = `sha256-${createHash("sha256").update(styleBody[1], "utf8").digest("base64")}`;
    assert.equal(pageHash, cssHash(OVERVIEW_CSS));
    assert.ok(page.headers.get("content-security-policy").includes(`'${pageHash}'`));
  } finally {
    started.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SLACK_ENABLED=true serves /slack/command as /slack/commands and keeps /slack/interactions; bad signatures are 401", async () => {
  const dir = await tmp();
  const views = [];
  const env = {
    PORT: "0",
    MEMODUE_NETWORK: "devnet",
    SLACK_ENABLED: "true",
    SLACK_BOT_TOKEN: TOKEN,
    SLACK_SIGNING_SECRET: SECRET,
    MEMODUE_SLASH_ALLOWED_USERS: "U123",
    BIDBOX_DIR: join(dir, "bidbox"),
    MEMODUE_LINK_DIR: join(dir, "links"),
    AUTO_REVEAL: "false",
  };
  const started = await listenApp({
    env,
    hooks: {
      nowUnix: () => NOW,
      slack: {
        viewsOpen: async (args) => {
          views.push(args);
          return { ok: true };
        },
        conversationsOpen: async () => ({ channel: { id: "D1" } }),
        chatPostMessage: async () => ({ ok: true, ts: "1.0" }),
      },
      official: {
        quote: async () => ({ caps: {}, feeLamports: 1, readFeeLamports: 1 }),
        createAgentNote: async () => {
          throw new Error("should not seal in this test");
        },
      },
    },
  });
  try {
    const health = await get(started.port, "/healthz");
    assert.equal(health.body.slackEnabled, true);
    assert.equal(health.body.keypairPathConfigured, false);
    const body = "command=%2Fmemodue&user_id=U123&channel_id=C1&trigger_id=T1.abc";
    const a = await postSlack(started.port, "/slack/command", body);
    const b = await postSlack(started.port, "/slack/commands", body);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(views.length, 2);
    const bad = await postSlack(started.port, "/slack/command", body, { signature: "v0=" + "ab".repeat(32) });
    assert.equal(bad.status, 401);
    const interaction = new URLSearchParams({
      payload: JSON.stringify({ type: "view_submission", user: { id: "U123" }, view: { callback_id: "unknown", private_metadata: "{}" } }),
    }).toString();
    const inter = await postSlack(started.port, "/slack/interactions", interaction);
    assert.equal(inter.status, 200);
  } finally {
    started.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("startServer refuses Slack-on boot when Slack secrets are missing", async () => {
  await assert.rejects(
    () =>
      startServer({
        env: { PORT: "0", SLACK_ENABLED: "true", MEMODUE_NETWORK: "devnet" },
        listen: false,
      }),
    /SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN/,
  );
});

test("auto-reveal scheduler is idempotent and no-ops when AUTO_REVEAL is off", async () => {
  const dir = await tmp();
  const quoteRound = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 2000,
    nowUnix: T0,
    quoteRoundId: "bidbox_schedulertest1",
  });
  await saveQuoteRound(dir, quoteRound);
  let calls = 0;
  let resolveFirst;
  const firstGate = new Promise((r) => {
    resolveFirst = r;
  });
  const openAndTally = async () => {
    calls += 1;
    if (calls === 1) {
      resolveFirst();
      await new Promise((r) => {
        // wait until we say so
        openAndTally._release = r;
      });
    }
  };
  const sched = createScheduler({
    enabled: true,
    bidboxDir: dir,
    nowUnix: () => T0 + 2500,
    openAndTally,
  });
  const first = sched.tick();
  await firstGate;
  const second = await sched.tick();
  assert.deepEqual(second.ran, []);
  openAndTally._release();
  const result = await first;
  assert.deepEqual(result.ran, [quoteRound.quoteRoundId]);
  assert.equal(calls, 1);
  await saveOpened(dir, quoteRound, { version: 1, quoteRoundId: quoteRound.quoteRoundId, openedUnix: T0 + 2600, entries: [] });
  const third = await sched.tick();
  assert.deepEqual(third.ran, []);
  assert.equal(calls, 1);

  const off = createScheduler({ enabled: false, bidboxDir: dir, openAndTally: async () => { calls += 1; } });
  const skipped = await off.tick();
  assert.equal(skipped.skipped, true);
  assert.equal(calls, 1);
  await rm(dir, { recursive: true, force: true });
});

test("checkOverviewAuth accepts Bearer and Basic password", () => {
  assert.equal(checkOverviewAuth({ headers: {} }, "").ok, false);
  assert.equal(checkOverviewAuth({ headers: { authorization: `Bearer ${OVERVIEW}` } }, OVERVIEW).ok, true);
  const basic = Buffer.from(`user:${OVERVIEW}`).toString("base64");
  assert.equal(checkOverviewAuth({ headers: { authorization: `Basic ${basic}` } }, OVERVIEW).ok, true);
  assert.equal(checkOverviewAuth({ headers: { authorization: "Bearer no" } }, OVERVIEW).ok, false);
  assert.equal(checkOverviewAuth({ headers: {} }, OVERVIEW).ok, false);
});

test("unauthorizedHeaders sends a Basic challenge for the browser login prompt", () => {
  assert.equal(BASIC_CHALLENGE, 'Basic realm="memodue-services bid box", charset="UTF-8"');
  assert.equal(unauthorizedHeaders()["www-authenticate"], BASIC_CHALLENGE);
});

test("overview HTML has no style attributes and the CSP hash matches the style block", () => {
  const html = renderOverviewPage({
    generatedUnix: T0,
    source: "local",
    schema: "test",
    summary: { active: 1, history: 0 },
    active: [
      {
        quoteRoundId: "bidbox_stylecheck001",
        title: "Style check",
        status: "open_for_bids",
        statusLabel: "Open for bids",
        bidDeadlineUnix: T0 + 1000,
        firstBidUnix: T0,
        bidActivity: [
          { unix: T0, kind: "counted" },
          { unix: T0 + 500, kind: "superseded" },
          { unix: T0 + 800, kind: "rejected" },
        ],
        counts: { counted: 1, receipts: 3, uniqueBidders: 2 },
      },
    ],
    history: [],
  });
  assert.doesNotMatch(html, /style\s*=/i);
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /class="dot counted"/);
  assert.match(html, /class="dot superseded"/);
  assert.match(html, /class="dot rejected"/);
  assert.match(html, /<rect class="bar counted" x="0\.0%"/);
  assert.match(html, /<rect class="bar superseded" x="50\.0%"/);
  assert.match(html, /<rect class="bar rejected" x="80\.0%"/);
  const styleBody = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(styleBody);
  const hash = `sha256-${createHash("sha256").update(styleBody[1], "utf8").digest("base64")}`;
  assert.equal(hash, cssHash(OVERVIEW_CSS));
  assert.ok(HTML_CSP.includes(`'${hash}'`));
  assert.doesNotMatch(HTML_CSP, /unsafe-hashes/);
  assert.doesNotMatch(HTML_CSP, /'unsafe-inline'/);
  assert.doesNotMatch(HTML_CSP, /script-src/);
});

test("healthPayload never includes secret values", () => {
  const cfg = loadServerConfig({
    SLACK_ENABLED: "true",
    SLACK_BOT_TOKEN: TOKEN,
    SLACK_SIGNING_SECRET: SECRET,
    OVERVIEW_TOKEN: OVERVIEW,
    MEMODUE_KEYPAIR: "/etc/secrets/memodue-keypair.json",
  });
  const payload = JSON.stringify(healthPayload(cfg));
  assert.doesNotMatch(payload, /FAKE_TOKEN_FOR_TESTS/);
  assert.doesNotMatch(payload, /test-signing-secret/);
  assert.doesNotMatch(payload, /overview-token-not-real/);
});

test("normaliseCommit keeps only a full 40-char hex sha", () => {
  const sha = "e739aeb0d1c2b3a4958677665544332211aabbcc";
  assert.equal(normaliseCommit(sha), sha);
  assert.equal(normaliseCommit(` ${sha.toUpperCase()}\n`), sha);
  assert.equal(normaliseCommit(""), null);
  assert.equal(normaliseCommit(undefined), null);
  assert.equal(normaliseCommit("e739aeb"), null);
  assert.equal(normaliseCommit("not-a-sha; drop table"), null);
});

test("/healthz and /health expose RENDER_GIT_COMMIT as commit, and null when unset", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const dir = await tmp();
  const base = {
    PORT: "0",
    MEMODUE_NETWORK: "devnet",
    BIDBOX_DIR: join(dir, "bidbox"),
    MEMODUE_LINK_DIR: join(dir, "links"),
  };
  const withCommit = await listenApp({ env: { ...base, RENDER_GIT_COMMIT: sha } });
  try {
    for (const path of ["/healthz", "/health"]) {
      const res = await get(withCommit.port, path);
      assert.equal(res.status, 200);
      assert.equal(res.body.commit, sha);
    }
  } finally {
    withCommit.shutdown();
  }
  const without = await listenApp({ env: { ...base } });
  try {
    const res = await get(without.port, "/healthz");
    assert.equal(res.status, 200);
    assert.equal(res.body.commit, null);
  } finally {
    without.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});


const REQUIRED = {
  "strict-transport-security": HSTS,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

function assertSecurityHeaders(headers, { html = false } = {}) {
  for (const [name, want] of Object.entries(REQUIRED)) {
    assert.equal(headers.get(name), want, name);
  }
  const csp = headers.get("content-security-policy");
  if (html) {
    assert.equal(csp, HTML_CSP);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /'unsafe-inline'/);
    assert.ok(csp.includes(`'${cssHash(OVERVIEW_CSS)}'`), 'CSP includes the CSS hash');
    assert.doesNotMatch(csp, /unsafe-hashes/);
  } else {
    assert.equal(csp, JSON_CSP);
  }
}

test("securityHeaders uses the JSON CSP for JSON and the HTML CSP for HTML", () => {
  assert.equal(securityHeaders()["content-security-policy"], JSON_CSP);
  assert.equal(securityHeaders("text/html; charset=utf-8")["content-security-policy"], HTML_CSP);
  assert.equal(securityHeaders()["strict-transport-security"], "max-age=31536000");
  assert.doesNotMatch(securityHeaders()["strict-transport-security"], /preload/);
  assert.doesNotMatch(HTML_CSP, /unsafe-hashes/);
  assert.doesNotMatch(HTML_CSP, /'unsafe-inline'/);
  assert.doesNotMatch(HTML_CSP, /script-src/);
  assert.ok(HTML_CSP.includes(`style-src '${cssHash(OVERVIEW_CSS)}'`));
});

test("every Slack-off response carries the security headers, and HEAD works on GET routes", async () => {
  const dir = await tmp();
  const started = await listenApp({
    env: {
      PORT: "0",
      MEMODUE_NETWORK: "devnet",
      SLACK_ENABLED: "false",
      AUTO_REVEAL: "false",
      BIDBOX_DIR: join(dir, "bidbox"),
      MEMODUE_LINK_DIR: join(dir, "links"),
    },
  });
  try {
    for (const path of ["/healthz", "/health"]) {
      const res = await get(started.port, path);
      assert.equal(res.status, 200);
      assertSecurityHeaders(res.headers);
    }
    const head = await fetch(`http://127.0.0.1:${started.port}/healthz`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assertSecurityHeaders(head.headers);

    const slack = await fetch(`http://127.0.0.1:${started.port}/slack/commands`, { method: "POST", body: "" });
    assert.equal(slack.status, 404);
    assertSecurityHeaders(slack.headers);

    const bidbox = await get(started.port, "/bidbox");
    assert.equal(bidbox.status, 503);
    assertSecurityHeaders(bidbox.headers); // JSON error body
    assert.equal(bidbox.headers.get("cache-control"), "no-store");
    assert.equal(bidbox.headers.get("www-authenticate"), null);

    const overview = await get(started.port, "/bidbox/overview.json");
    assert.equal(overview.status, 503);
    assertSecurityHeaders(overview.headers);
    assert.equal(overview.headers.get("cache-control"), "no-store");
    assert.equal(overview.headers.get("www-authenticate"), null);
  } finally {
    started.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a 200 bidbox HTML page uses the hashed CSS CSP and Cache-Control no-store", async () => {
  const dir = await tmp();
  const started = await listenApp({
    env: {
      PORT: "0",
      MEMODUE_NETWORK: "devnet",
      OVERVIEW_TOKEN: OVERVIEW,
      BIDBOX_DIR: join(dir, "bidbox"),
      MEMODUE_LINK_DIR: join(dir, "links"),
    },
  });
  try {
    const res = await get(started.port, "/bidbox", { authorization: `Bearer ${OVERVIEW}` });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/html/);
    assertSecurityHeaders(res.headers, { html: true });
    assert.match(res.text, /<style>/);
    assert.doesNotMatch(res.text, /style\s*=/i);
    assert.doesNotMatch(res.text, /<script/i);
    const styleBody = res.text.match(/<style>([\s\S]*?)<\/style>/);
    assert.ok(styleBody);
    assert.equal(`sha256-${createHash("sha256").update(styleBody[1], "utf8").digest("base64")}`, cssHash(OVERVIEW_CSS));
    const json = await get(started.port, "/bidbox/overview.json", { authorization: `Bearer ${OVERVIEW}` });
    assert.equal(json.status, 200);
    assertSecurityHeaders(json.headers);
    const head = await fetch(`http://127.0.0.1:${started.port}/bidbox`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${OVERVIEW}` },
    });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assertSecurityHeaders(head.headers, { html: true });
  } finally {
    started.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
