/**
 * Strip secrets from values and error text. Never log links, keys, plaintext, or tokens.
 */

const SECRET_KEYS = new Set([
  "link",
  "rawkey",
  "k1",
  "k2",
  "secret",
  "keypair",
  "seed",
  "privatekey",
  "token",
  "slackbottoken",
  "authorization",
  "plaintext",
  "text",
  "body",
  "message",
]);

// "text" and "message" are aggressive; publicResult uses a narrower key list
// for structured results, and redactText for strings.

const RESULT_SECRET_KEYS = new Set([
  "link",
  "rawkey",
  "k1",
  "k2",
  "secret",
  "keypair",
  "seed",
  "privatekey",
  "token",
  "slackbottoken",
  "authorization",
  "plaintext",
]);

const TOKEN_RE = /xox[abposr]-[\w-]+/gi;
const LINK_RE = /https?:\/\/[^\s"'\\]*#k=[^\s"'\\]*/gi;
const FRAG_K_RE = /#k=[^\s"'&\\#]*/gi;
const FRAG_G_RE = /(?:[?&]g=|\#g=)[^\s"'&\\#]*/gi;
const BEARER_RE = /Bearer\s+\S+/gi;

export function redactText(value) {
  if (value == null) return value;
  let s = String(value);
  s = s.replace(LINK_RE, "[redacted-link]");
  s = s.replace(FRAG_K_RE, "#k=[redacted-key]");
  s = s.replace(FRAG_G_RE, "[redacted-wrap]");
  s = s.replace(TOKEN_RE, "[redacted-token]");
  s = s.replace(BEARER_RE, "Bearer [redacted-token]");
  return s;
}

export function containsSecret(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  if (!s) return false;
  return /#k=/i.test(s) || /xox[abposr]-/i.test(s) || /Bearer\s+\S+/i.test(s);
}

export function publicResult(value, seen = new WeakSet()) {
  if (value == null || typeof value !== "object") {
    return typeof value === "string" ? redactText(value) : value;
  }
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => publicResult(v, seen));
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    const k = key.toLowerCase().replace(/[_-]/g, "");
    if (RESULT_SECRET_KEYS.has(k)) continue;
    out[key] = publicResult(raw, seen);
  }
  return out;
}

export function redactError(err) {
  const message = redactText(err?.message || String(err));
  const out = new Error(message);
  out.code = err?.code || null;
  if (err?.publicResult) out.publicResult = publicResult(err.publicResult);
  return out;
}

// Keep the broader key set available for tests / future use without unused-lint noise.
void SECRET_KEYS;
