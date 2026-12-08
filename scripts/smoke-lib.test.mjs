import test from "node:test";
import assert from "node:assert/strict";
import { parseServiceUrl, why, isPermanentDns, shouldWarnMissingCommit } from "./smoke-lib.mjs";

test("parseServiceUrl requires https except on loopback http", () => {
  assert.equal(parseServiceUrl("").ok, false);
  assert.match(parseServiceUrl("not a url").message, /not a valid URL/);
  assert.match(parseServiceUrl("http://example.com").message, /must be https/);
  assert.match(parseServiceUrl("ftp://memodue-services.onrender.com").message, /must be an https URL/);
  assert.match(parseServiceUrl("https://user:pass@example.com").message, /username or password/);
  const live = parseServiceUrl("https://memodue-services.onrender.com/");
  assert.equal(live.ok, true);
  assert.equal(live.host, "memodue-services.onrender.com");
  assert.equal(live.base, "https://memodue-services.onrender.com");
  const local = parseServiceUrl("http://127.0.0.1:3917");
  assert.equal(local.ok, true);
  assert.equal(local.isLoopback, true);
});

test("isPermanentDns catches ENOTFOUND and related codes, not deploy blips", () => {
  assert.equal(isPermanentDns("ENOTFOUND"), true);
  assert.equal(isPermanentDns("ERR_NAME_NOT_RESOLVED"), true);
  assert.equal(isPermanentDns("EAI_AGAIN"), true);
  assert.equal(isPermanentDns("ECONNRESET"), false);
  assert.equal(isPermanentDns("ECONNREFUSED"), false);
  assert.equal(isPermanentDns("ETIMEDOUT"), false);
  assert.equal(isPermanentDns("UND_ERR_CONNECT_TIMEOUT"), false);
});

test("why reports the error code without swallowing it", () => {
  const err = new Error("fetch failed");
  err.cause = Object.assign(new Error("getaddrinfo ENOTFOUND memodue-servicea.onrendwr.com"), { code: "ENOTFOUND" });
  assert.match(why(err), /ENOTFOUND/);
  assert.match(why(err), /memodue-servicea\.onrendwr\.com/);
  assert.equal(isPermanentDns(err.cause.code), true);
});

test("shouldWarnMissingCommit only when /health answered 200 without a commit key (MS-I5)", () => {
  const base = { allowMissingCommit: true, expectCommit: "a".repeat(40) };
  assert.equal(shouldWarnMissingCommit({ ...base, status: 200, json: { ok: true, service: "memodue-services" } }), true);
  assert.equal(shouldWarnMissingCommit({ ...base, status: 200, json: { ok: true, commit: null } }), false);
  assert.equal(shouldWarnMissingCommit({ ...base, status: 200, json: { ok: true, commit: "a".repeat(40) } }), false);
  // Host unreachable: no body, status 0. Must not look like an older build.
  assert.equal(shouldWarnMissingCommit({ ...base, status: 0, json: null }), false);
  assert.equal(shouldWarnMissingCommit({ ...base, status: 0, json: {} }), false);
  assert.equal(shouldWarnMissingCommit({ ...base, status: 503, json: { error: "down" } }), false);
  assert.equal(shouldWarnMissingCommit({ ...base, status: 200, json: null }), false);
  assert.equal(shouldWarnMissingCommit({ status: 200, json: { ok: true }, allowMissingCommit: false, expectCommit: "a".repeat(40) }), false);
  assert.equal(shouldWarnMissingCommit({ status: 200, json: { ok: true }, allowMissingCommit: true, expectCommit: "" }), false);
});
