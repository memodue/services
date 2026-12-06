/**
 * Small in-memory rate limiter for the public bid-box routes.
 * Sliding-window log: a request is allowed if fewer than `max` were accepted in the last
 * `windowMs`, so there is no fixed-window 2x burst. At `maxKeys` the oldest-used keys are
 * evicted one at a time; the table is never cleared wholesale. State is per process and resets on
 * restart. It is a brake, not a security boundary.
 */
export function createRateLimiter({ max, windowMs = 60_000, now = () => Date.now(), maxKeys = 10_000 } = {}) {
  const hits = new Map(); // key -> accepted timestamps (ms), oldest first. Map order = least recently used first.
  return {
    /** Returns { ok, retryAfterSecs }. A max of 0 or less disables the limit. */
    take(key) {
      if (!(max > 0)) return { ok: true, retryAfterSecs: 0 };
      const t = now();
      let log = hits.get(key);
      if (log) hits.delete(key);
      else log = [];
      while (log.length && log[0] <= t - windowMs) log.shift();
      hits.set(key, log); // re-insert: most recently used goes last
      while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
      if (log.length >= max) {
        return { ok: false, retryAfterSecs: Math.max(1, Math.ceil((log[0] + windowMs - t) / 1000)) };
      }
      log.push(t);
      return { ok: true, retryAfterSecs: 0 };
    },
    size: () => hits.size,
  };
}

/**
 * Normalise an address so one client cannot get many buckets: strip a v4-mapped ::ffff: prefix,
 * drop an IPv6 zone id, and keep only the /64 (first four groups) of an IPv6 address.
 */
export function normaliseIp(raw) {
  let ip = String(raw ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  ip = ip.replace(/%.*$/, "");
  const mapped = /^(?:0{0,4}:){0,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip) || /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip.slice(0, 64) || "unknown";
  // IPv6: expand "::" then keep the first four 16-bit groups.
  const [left, right = null] = ip.split("::");
  const l = left ? left.split(":") : [];
  const r = right ? right.split(":") : [];
  const groups = right === null ? l : [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill("0"), ...r];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip.slice(0, 64);
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}

/**
 * Best-effort client key. Render sits behind Cloudflare, so in order:
 *   1. CF-Connecting-IP (set by Cloudflare),
 *   2. the second-to-last X-Forwarded-For hop (the last hop is the proxy that connected to us),
 *   3. the socket address.
 * GUESS: right for Render + Cloudflare; confirm with the opt-in header log (BIDBOX_DEBUG_HEADERS).
 * cf-connecting-ip can be forged only by a client that reaches the origin without Cloudflare.
 */
export function clientKey(req) {
  const h = req.headers || {};
  const cf = String(h["cf-connecting-ip"] || "").trim();
  if (cf) return normaliseIp(cf);
  const hops = String(h["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (hops.length >= 2) return normaliseIp(hops[hops.length - 2]);
  return normaliseIp(req.socket?.remoteAddress || "unknown");
}

/**
 * Opt-in, bounded header log to confirm which header carries the real client address. It logs only
 * a fixed list of address headers plus the socket address, for the first `limit` requests, then
 * stops. Never bodies, never URLs or query strings, never cookies, authorization or links.
 */
export function createHeaderDebugger({ enabled = false, limit = 5, log = null } = {}) {
  let left = enabled ? limit : 0;
  return {
    note(req) {
      if (left <= 0 || !log) return;
      left -= 1;
      const h = req.headers || {};
      const pick = (name) => String(h[name] ?? "-").slice(0, 120);
      log.info(
        `bidbox header-debug (${limit - left}/${limit}): cf-connecting-ip=${pick("cf-connecting-ip")} x-forwarded-for=${pick("x-forwarded-for")} x-real-ip=${pick("x-real-ip")} cf-ray=${h["cf-ray"] ? "present" : "absent"} socket=${String(req.socket?.remoteAddress ?? "-").slice(0, 64)} key=${clientKey(req)}`,
      );
    },
  };
}
