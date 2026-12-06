/**
 * Keep note links, key fragments and keypairs out of results, logs and errors.
 */
const SECRET_KEYS = new Set(["link", "rawkey", "k1", "k2", "secret", "keypair", "seed", "privatekey", "secretkey"]);

export function redactText(text) {
  return String(text ?? "")
    .replace(/https?:\/\/\S*#k=\S*/gi, "[note link removed]")
    .replace(/#k=[A-Za-z0-9_\-&=]+/gi, "#k=[removed]")
    .replace(/\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g, "[keypair removed]");
}

/** Copy a value without secret keys. Only true cycles are cut; a shared object may appear twice. */
export function publicResult(value, path = new Set()) {
  if (value == null || typeof value !== "object") {
    return typeof value === "string" ? redactText(value) : value;
  }
  if (path.has(value)) return undefined;
  path.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((v) => publicResult(v, path));
  } else {
    out = {};
    for (const [key, raw] of Object.entries(value)) {
      if (SECRET_KEYS.has(key.toLowerCase().replace(/[_-]/g, ""))) continue;
      out[key] = publicResult(raw, path);
    }
  }
  path.delete(value);
  return out;
}

export function redactError(err) {
  const out = new Error(redactText(err?.message || String(err)));
  out.code = err?.code || null;
  return out;
}
