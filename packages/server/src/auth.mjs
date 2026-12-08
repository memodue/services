/**
 * Protect the bid-box overview (titles and wallets) with OVERVIEW_TOKEN.
 * Accepts Authorization: Bearer <token> or HTTP Basic (password = token).
 * A 401 sends a Basic challenge so a normal browser shows a login prompt.
 */
import { timingSafeEqual } from "node:crypto";

export const BASIC_CHALLENGE = 'Basic realm="memodue-services bid box", charset="UTF-8"';

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  if (ba.length !== bb.length) {
    timingSafeEqual(ba.length ? ba : Buffer.from("x"), ba.length ? ba : Buffer.from("x"));
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function checkOverviewAuth(req, token) {
  if (!token) return { ok: false, reason: "not_configured" };
  const header = String(req.headers?.authorization || "");
  if (header.startsWith("Bearer ")) {
    return { ok: safeEqual(header.slice(7), token), reason: "bearer" };
  }
  if (header.startsWith("Basic ")) {
    let decoded = "";
    try {
      decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    } catch {
      return { ok: false, reason: "bad_basic" };
    }
    const idx = decoded.indexOf(":");
    const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    return { ok: safeEqual(pass, token), reason: "basic" };
  }
  return { ok: false, reason: "missing" };
}

export function unauthorizedHeaders() {
  return {
    "www-authenticate": BASIC_CHALLENGE,
    "cache-control": "no-store",
  };
}
