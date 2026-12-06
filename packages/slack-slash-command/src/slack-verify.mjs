/**
 * Slack request signature (v0 HMAC-SHA256) with a 5-minute timestamp window.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const MAX_SKEW_SECS = 5 * 60;

export function verifySlackSignature({
  signingSecret,
  timestamp,
  rawBody,
  signature,
  nowUnix = Math.floor(Date.now() / 1000),
} = {}) {
  if (!signingSecret || timestamp == null || signature == null || rawBody == null) {
    return { ok: false, reason: "missing" };
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "missing" };
  if (Math.abs(Number(nowUnix) - ts) > MAX_SKEW_SECS) return { ok: false, reason: "stale" };

  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), "utf8");
  const base = Buffer.concat([Buffer.from(`v0:${timestamp}:`, "utf8"), body]);
  const expected = `v0=${createHmac("sha256", signingSecret).update(base).digest("hex")}`;
  const a = Buffer.from(String(signature), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad" };
  return { ok: true };
}

export function slackSignature(signingSecret, timestamp, rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), "utf8");
  const base = Buffer.concat([Buffer.from(`v0:${timestamp}:`, "utf8"), body]);
  return `v0=${createHmac("sha256", signingSecret).update(base).digest("hex")}`;
}
