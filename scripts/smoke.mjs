#!/usr/bin/env node
/**
 * HTTP smoke checks for the memodue-services server. Read-only: GET /healthz,
 * GET /health, GET /bidbox and one POST to /slack/commands with an empty body.
 * No secrets are used or printed. Used by CI (a local boot) and by the
 * post-deploy workflow (the live Render service).
 *
 * Usage: node scripts/smoke.mjs <base-url>
 *
 * The URL must be https, except http is allowed on loopback (127.0.0.1,
 * localhost, ::1) so the boot smoke can run against a local process.
 *
 * Environment (all optional):
 *   EXPECT_COMMIT          40-char sha that /healthz must report as "commit".
 *   ALLOW_MISSING_COMMIT   "true": if /healthz answers 200 with a JSON body that
 *                          has no "commit" key (a build from before e739aeb+1,
 *                          or a rollback to one), warn and skip the commit
 *                          check. A failed fetch must not produce that warning
 *                          (MS-I5). A null or different commit still fails.
 *   WAIT_MINUTES           With EXPECT_COMMIT, poll /healthz up to this long
 *                          (default 0) until the commit matches.
 *   EXPECT_SLACK_ENABLED   "false" (default) or "true".
 *   EXPECT_AUTO_REVEAL     "false" (default) or "true".
 *   EXPECT_BIDBOX_STATUS   Comma list of allowed /bidbox statuses.
 *                          Default "503,401": fails closed whether or not an
 *                          OVERVIEW_TOKEN is set. 200 is never allowed.
 *   EXPECT_SECURITY_HEADERS "false" skips the header checks (older builds).
 *                          Default is to require them.
 */
import { parseServiceUrl, why, isPermanentDns, shouldWarnMissingCommit } from "./smoke-lib.mjs";

const raw = (process.argv[2] || "").trim();
if (!raw) {
  console.error("usage: node scripts/smoke.mjs <base-url>");
  process.exit(2);
}

function failConfig(message) {
  console.error(`::error::${message}`);
  process.exit(2);
}

const parsed = parseServiceUrl(raw);
if (!parsed.ok) failConfig(parsed.message);
const { base, host } = parsed;

const expectCommit = (process.env.EXPECT_COMMIT || "").trim().toLowerCase();
const allowMissingCommit = process.env.ALLOW_MISSING_COMMIT === "true";
const waitMinutes = Number(process.env.WAIT_MINUTES || 0);
const expectSlack = (process.env.EXPECT_SLACK_ENABLED || "false") === "true";
const expectReveal = (process.env.EXPECT_AUTO_REVEAL || "false") === "true";
const bidboxOk = (process.env.EXPECT_BIDBOX_STATUS || "503,401").split(",").map((s) => Number(s.trim()));
const expectHeaders = process.env.EXPECT_SECURITY_HEADERS !== "false";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(name);
};

async function call(path, init = {}) {
  const method = init.method || "GET";
  try {
    const res = await fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(20_000), ...init });
    const text = init.method === "HEAD" ? "" : await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not json */
    }
    return { status: res.status, json, text, headers: res.headers, error: null, code: null };
  } catch (err) {
    const code = err?.cause?.code || err?.code || "";
    const reason = why(err);
    return { status: 0, json: null, text: reason, headers: new Headers(), error: reason, code };
  }
}

const tryHealth = () => call("/healthz");

function describeHealth(h) {
  if (h.status === 200) return `serving ${h.json?.commit || "no commit reported"}`;
  if (h.error) return `health status ${h.status} on ${host}: ${h.error}`;
  return `health status ${h.status} on ${host}`;
}

function logPoll(n, h, expected) {
  console.log(`waiting for ${expected.slice(0, 7)} (poll ${n}, host ${host}): ${describeHealth(h)}`);
}

console.log(`checking ${base} (host ${host})`);

if (expectCommit && !/^[0-9a-f]{40}$/.test(expectCommit)) {
  failConfig("EXPECT_COMMIT must be a full 40-char sha");
}

// 1. Wait for the expected commit (Render deploys take a few minutes, and a
//    service with a disk is briefly unreachable while it swaps over).
//    Permanent DNS / URL failures fail within about one minute, not 15.
let first = await tryHealth();
if (first.code && isPermanentDns(first.code)) {
  console.error(`::error::SERVICE_URL host does not resolve: ${host} (${first.code})`);
  process.exit(2);
}

if (expectCommit) {
  const deadline = Date.now() + waitMinutes * 60_000;
  let n = 0;
  while (first.json?.commit !== expectCommit && Date.now() < deadline) {
    n += 1;
    if (n === 1 || n % 6 === 0 || first.error) logPoll(n, first, expectCommit);
    if (first.code && isPermanentDns(first.code)) {
      console.error(`::error::SERVICE_URL host does not resolve: ${host} (${first.code})`);
      process.exit(2);
    }
    await sleep(10_000);
    first = await tryHealth();
  }
  if (first.json?.commit !== expectCommit && first.error) {
    logPoll(n + 1, first, expectCommit);
  }
}

const requiredHeaders = {
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

function checkHeaders(label, res, { html = false, cache = false } = {}) {
  if (!expectHeaders) return;
  if (res.status === 0) {
    check(`${label} returns security headers`, false, res.error || "no response");
    return;
  }
  const h = res.headers;
  for (const [name, want] of Object.entries(requiredHeaders)) {
    const got = h.get(name);
    check(`${label} ${name}`, got === want, `got ${got}`);
  }
  const csp = h.get("content-security-policy") || "";
  if (html) {
    check(`${label} CSP has default-src 'none'`, csp.includes("default-src 'none'"));
    check(`${label} CSP has frame-ancestors 'none'`, csp.includes("frame-ancestors 'none'"));
    check(`${label} CSP does not use unsafe-inline`, !csp.includes("'unsafe-inline'"));
  } else {
    check(`${label} CSP is the JSON policy`, csp === "default-src 'none'; frame-ancestors 'none'", `got ${csp}`);
  }
  if (cache) {
    const cc = (h.get("cache-control") || "").toLowerCase();
    check(`${label} Cache-Control is no-store`, cc.split(",").map((s) => s.trim()).includes("no-store"), `got ${h.get("cache-control")}`);
  }
}

// 2. Health checks on both paths.
for (const path of ["/healthz", "/health"]) {
  const h = path === "/healthz" ? first : await tryHealth();
  check(`GET ${path} is 200`, h.status === 200, h.error ? `status ${h.status}: ${h.error}` : `status ${h.status}`);
  const b = h.json || {};
  check(`${path} ok and service name`, b.ok === true && b.service === "memodue-services");
  check(`${path} is devnet only`, b.network === "solana-devnet" && b.rpcPolicy === "devnet-only");
  check(`${path} slackEnabled is ${expectSlack}`, b.slackEnabled === expectSlack, `got ${b.slackEnabled}`);
  check(`${path} autoReveal is ${expectReveal}`, b.autoReveal === expectReveal, `got ${b.autoReveal}`);
  check(`${path} storage is readable and writable`, b.storage?.bidbox === "ok" && b.storage?.links === "ok", JSON.stringify(b.storage));
  if (shouldWarnMissingCommit({ status: h.status, json: h.json, allowMissingCommit, expectCommit })) {
    console.log(`::warning::${path} does not report a commit (older build). The deployed commit was NOT verified.`);
    console.log(`warn ${path} has no commit key; commit check skipped`);
  } else if (expectCommit) {
    const got = b.commit;
    check(`${path} serves commit ${expectCommit.slice(0, 7)}`, got === expectCommit, got ? `got ${String(got).slice(0, 7)}` : "no commit reported");
  }
  checkHeaders(`GET ${path}`, h);
}

// 3. Slack stays shut when off. When on, an unsigned request must be refused.
const slack = await call("/slack/commands", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: "",
});
if (slack.error) check("POST /slack/commands", false, slack.error);
else if (expectSlack) {
  check("POST /slack/commands refuses an unsigned request (401)", slack.status === 401, `status ${slack.status}`);
} else {
  check("POST /slack/commands is 404 (Slack off)", slack.status === 404, `status ${slack.status}`);
}
checkHeaders("POST /slack/commands", slack);

// 4. The bid-box overview fails closed without credentials.
const bidbox = await call("/bidbox");
if (bidbox.error) check("GET /bidbox", false, bidbox.error);
else check(`GET /bidbox without a token is ${bidboxOk.join(" or ")}`, bidboxOk.includes(bidbox.status), `status ${bidbox.status}`);
if (bidbox.status === 401) {
  const wa = bidbox.headers.get("www-authenticate") || "";
  check(
    "GET /bidbox 401 sends a Basic challenge",
    wa === 'Basic realm="memodue-services bid box", charset="UTF-8"',
    `got ${wa}`,
  );
}
checkHeaders("GET /bidbox", bidbox, { html: bidbox.status === 200, cache: true });
const overviewJson = await call("/bidbox/overview.json");
if (overviewJson.error) check("GET /bidbox/overview.json", false, overviewJson.error);
else check("GET /bidbox/overview.json without a token is not 200", overviewJson.status !== 200, `status ${overviewJson.status}`);
if (overviewJson.status === 401) {
  const wa = overviewJson.headers.get("www-authenticate") || "";
  check(
    "GET /bidbox/overview.json 401 sends a Basic challenge",
    wa === 'Basic realm="memodue-services bid box", charset="UTF-8"',
    `got ${wa}`,
  );
}
checkHeaders("GET /bidbox/overview.json", overviewJson, { cache: true });

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed against ${base} (host ${host})`);
  process.exit(1);
}
console.log(`\nall checks passed against ${base}`);
