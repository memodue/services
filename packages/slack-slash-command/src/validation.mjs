/**
 * Validate slash-command modal fields. Does not call Slack or MemoDue.
 */
export const MAX_PLAINTEXT_BYTES = 4096;
/** Fallback caps used only if quote() is unavailable. Live caps are set on chain and can change; run quote. */
export const DOCUMENTED_CAPS = Object.freeze({
  maxUnlockAfterCreateSecs: 2592000,
  minLockAfterCreateSecs: 60,
});
export const UNLOCK_PRESETS = Object.freeze([
  { value: "60", label: "1 minute (minimum)" },
  { value: "300", label: "5 minutes" },
  { value: "900", label: "15 minutes" },
  { value: "3600", label: "1 hour" },
  { value: "21600", label: "6 hours" },
  { value: "86400", label: "1 day" },
  { value: "604800", label: "7 days" },
  { value: "2592000", label: "30 days" },
]);

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DURATION = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*$/i;

export function utf8Bytes(text) {
  return new TextEncoder().encode(String(text ?? "")).length;
}

export function parseDurationSecs(text) {
  const m = DURATION.exec(String(text ?? ""));
  if (!m) return null;
  return Math.round(Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase()]);
}

export function parseUnlockAt({ presetSecs, custom, nowUnix = Math.floor(Date.now() / 1000), caps = DOCUMENTED_CAPS } = {}) {
  let targetUnix = null;
  const customText = custom != null ? String(custom).trim() : "";
  if (customText) {
    const asDuration = parseDurationSecs(customText);
    if (asDuration != null) {
      targetUnix = nowUnix + asDuration;
    } else {
      const ms = Date.parse(customText);
      if (!Number.isFinite(ms)) {
        const err = new Error("UNLOCK_INVALID: use a duration like 2h or an ISO 8601 time");
        err.code = "UNLOCK_INVALID";
        err.blockId = "custom_unlock_block";
        throw err;
      }
      targetUnix = Math.floor(ms / 1000);
    }
  } else if (presetSecs != null && String(presetSecs).trim() !== "") {
    const secs = Number(presetSecs);
    if (!Number.isFinite(secs) || secs <= 0) {
      const err = new Error("UNLOCK_INVALID: choose an unlock time");
      err.code = "UNLOCK_INVALID";
      err.blockId = "unlock_block";
      throw err;
    }
    targetUnix = nowUnix + secs;
  } else {
    const err = new Error("UNLOCK_INVALID: choose an unlock time");
    err.code = "UNLOCK_INVALID";
    err.blockId = "unlock_block";
    throw err;
  }

  const minLock = Number(caps.minLockAfterCreateSecs ?? DOCUMENTED_CAPS.minLockAfterCreateSecs);
  const maxLock = Number(caps.maxUnlockAfterCreateSecs ?? DOCUMENTED_CAPS.maxUnlockAfterCreateSecs);
  if (targetUnix < nowUnix + minLock) {
    const err = new Error(`UNLOCK_TOO_SOON: unlock must be at least ${minLock} seconds from now`);
    err.code = "UNLOCK_TOO_SOON";
    err.blockId = customText ? "custom_unlock_block" : "unlock_block";
    throw err;
  }
  if (targetUnix > nowUnix + maxLock) {
    const err = new Error(`UNLOCK_TOO_FAR: unlock must be at most ${maxLock} seconds from now (live cap from quote)`);
    err.code = "UNLOCK_TOO_FAR";
    err.blockId = customText ? "custom_unlock_block" : "unlock_block";
    throw err;
  }
  return {
    unlockUnix: targetUnix,
    unlockAt: new Date(targetUnix * 1000).toISOString(),
  };
}

export function parseWallet(raw) {
  if (raw == null || String(raw).trim() === "") return null;
  const wallet = String(raw).trim();
  if (!BASE58.test(wallet)) {
    const err = new Error("INVALID_WALLET: recipient wallet must be a Solana base58 address");
    err.code = "INVALID_WALLET";
    err.blockId = "wallet_block";
    throw err;
  }
  return wallet;
}

export function parseSecret(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    const err = new Error("TEXT_REQUIRED: secret text is required");
    err.code = "TEXT_REQUIRED";
    err.blockId = "secret_block";
    throw err;
  }
  const bytes = utf8Bytes(raw);
  if (bytes > MAX_PLAINTEXT_BYTES) {
    const err = new Error(`TEXT_TOO_LONG: secret text is ${bytes} bytes; max is ${MAX_PLAINTEXT_BYTES}`);
    err.code = "TEXT_TOO_LONG";
    err.blockId = "secret_block";
    throw err;
  }
  return raw;
}

export function parseRecipient(userId) {
  if (typeof userId !== "string" || !userId.trim()) {
    const err = new Error("RECIPIENT_REQUIRED: choose a recipient");
    err.code = "RECIPIENT_REQUIRED";
    err.blockId = "recipient_block";
    throw err;
  }
  return userId.trim();
}

/**
 * Read field values from a Slack view_submission state object.
 */
export function fieldsFromViewState(state) {
  const values = state?.values || {};
  const pick = (blockId, actionId) => values[blockId]?.[actionId];
  const recipient = pick("recipient_block", "recipient")?.selected_user;
  const wallet = pick("wallet_block", "wallet")?.value;
  const preset = pick("unlock_block", "unlock")?.selected_option?.value;
  const custom = pick("custom_unlock_block", "custom_unlock")?.value;
  const secret = pick("secret_block", "secret")?.value;
  return { recipient, wallet, preset, custom, secret };
}

export function validateCompose({ state, nowUnix, caps } = {}) {
  const raw = fieldsFromViewState(state);
  const recipientUserId = parseRecipient(raw.recipient);
  const readerWallet = parseWallet(raw.wallet);
  const unlock = parseUnlockAt({ presetSecs: raw.preset, custom: raw.custom, nowUnix, caps });
  const text = parseSecret(raw.secret);
  return {
    recipientUserId,
    readerWallet,
    unlockUnix: unlock.unlockUnix,
    unlockAt: unlock.unlockAt,
    text,
    bound: Boolean(readerWallet),
  };
}

export function publicQuote(quote) {
  if (!quote || typeof quote !== "object") return { source: "unavailable" };
  const out = {
    source: "memodue-quote",
    network: "solana-devnet",
    feeLamports: quote.feeLamports ?? null,
    feeSol: quote.feeSol ?? null,
    readFeeLamports: quote.readFeeLamports ?? null,
    readCostLamports: quote.readCostLamports ?? null,
    caps: quote.caps ?? null,
  };
  if (quote.warning) out.warning = String(quote.warning);
  return out;
}

export function formatUnlock(unlockUnix, unlockAt) {
  const iso = unlockAt || new Date(Number(unlockUnix) * 1000).toISOString();
  return `${iso} (unix ${unlockUnix})`;
}
