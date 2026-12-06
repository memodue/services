/**
 * Redact note links, Slack tokens, and other secrets from logs and error text.
 * Never log plaintext, links, tokens, signing secrets, or keypairs.
 */
const TOKEN_RE = /xox[abprs]-[A-Za-z0-9-]+/g;
const APP_TOKEN_RE = /xapp-[A-Za-z0-9-]+/g;
const BEARER_RE = /Bearer\s+\S+/gi;
const FRAGMENT_RE = /#[^\s"'<>]*/g;
const K_PARAM_RE = /([?&]k=)[^&\s"'<>]*/gi;
const SECRET_KEYS = new Set([
  "link",
  "text",
  "plaintext",
  "secret",
  "signingsecret",
  "signing_secret",
  "token",
  "bot_token",
  "slack_bot_token",
  "slack_signing_secret",
  "authorization",
  "keypair",
  "privatekey",
  "seed",
  "rawkey",
  "k1",
  "k2",
]);

export function redact(value, extras = []) {
  let text;
  if (typeof value === "string") {
    text = value;
  } else if (value instanceof Error) {
    text = value.stack || value.message || String(value);
  } else {
    try {
      text = JSON.stringify(value, secretReplacer);
    } catch {
      text = String(value);
    }
  }
  text = String(text ?? "");
  text = text.replace(FRAGMENT_RE, "#<redacted>");
  text = text.replace(K_PARAM_RE, "$1<redacted>");
  text = text.replace(TOKEN_RE, "xox*<redacted>");
  text = text.replace(APP_TOKEN_RE, "xapp-<redacted>");
  text = text.replace(BEARER_RE, "Bearer <redacted>");
  for (const extra of extras) {
    const s = String(extra ?? "");
    if (s.length >= 4) text = text.split(s).join("<redacted>");
  }
  return text;
}

function secretReplacer(key, value) {
  if (SECRET_KEYS.has(String(key).toLowerCase())) return "<redacted>";
  return value;
}

export function redactError(err, extras = []) {
  const out = new Error(redact(err?.message || String(err), extras));
  out.code = err?.code;
  out.name = err?.name || "Error";
  return out;
}

export function createLogger(extras = [], sink = console) {
  const wrap = (fn) => (...args) => {
    fn.apply(sink, args.map((a) => redact(a, extras)));
  };
  return {
    info: wrap(sink.info || sink.log),
    warn: wrap(sink.warn || sink.log),
    error: wrap(sink.error || sink.log),
  };
}
