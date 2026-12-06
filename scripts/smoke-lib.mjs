#!/usr/bin/env node
/**
 * Shared helpers for scripts/smoke.mjs. Kept separate so they can be tested
 * without starting a server or making a network call.
 */
export const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export const PERMANENT_DNS = new Set([
  "ENOTFOUND",
  "ERR_NAME_NOT_RESOLVED",
  "EAI_AGAIN",
  "ENODATA",
  "ERR_INVALID_URL",
]);

export function why(err) {
  const code = err?.cause?.code || err?.code;
  const msg = err?.cause?.message || err?.message;
  if (code && msg && String(msg) !== String(code)) return `${code}: ${msg}`;
  return String(code || msg || err);
}

export function errorCode(err) {
  return String(err?.cause?.code || err?.code || "");
}

export function isPermanentDns(code) {
  return PERMANENT_DNS.has(String(code || ""));
}

/**
 * Validate the smoke base URL. https is required, except http on loopback.
 * Returns { ok, base, host } or { ok: false, message }.
 */
export function parseServiceUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return { ok: false, message: "SERVICE_URL is empty. Pass an https URL." };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, message: `SERVICE_URL is not a valid URL: ${value}` };
  }
  const host = parsed.hostname || "";
  const isLoopback = LOOPBACK.has(host);
  if (parsed.protocol === "http:") {
    if (!isLoopback) {
      return { ok: false, message: `SERVICE_URL must be https (got http for host ${host})` };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, message: `SERVICE_URL must be an https URL (got ${parsed.protocol} for host ${host})` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "SERVICE_URL must not contain a username or password" };
  }
  return { ok: true, base: value.replace(/\/+$/, ""), host, isLoopback };
}

/**
 * The "older build, no commit key" warning is only honest when /health
 * actually answered 200 with a JSON body that has no "commit" field.
 * A failed fetch (status 0, no body) must not produce that warning (MS-I5).
 */
export function shouldWarnMissingCommit({ status, json, allowMissingCommit, expectCommit }) {
  return Boolean(
    expectCommit &&
      allowMissingCommit &&
      status === 200 &&
      json &&
      typeof json === "object" &&
      !("commit" in json),
  );
}
