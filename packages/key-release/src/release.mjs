/**
 * Wallet-bound delayed key release on MemoDue (devnet).
 *
 * Seal a short secret so that a note is designed to open only for one named wallet, and only after a handoff
 * time. This is a thin service layer over MemoDue's native reader-bound note
 * (createAgentNote with `reader`). It does not change MemoDue core and does not add its own
 * cryptography. See docs/delayed-key-release.md and the README trust model.
 *
 * Devnet only. Never logs or returns note links, keys or (when an out file is used) the secret.
 */
import { publicResult, redactText } from "./redact.mjs";
import { assertDevnetRpc } from "./config.mjs";
import { checkOutPath, writeSecretFile, readSecretFile } from "./files.mjs";
import { parseReaderWallet } from "./wallet.mjs";

export const MAX_SECRET_BYTES = 4096;
export const UNLOCK_GRID_GENESIS_UNIX = 1692803367;
export const UNLOCK_GRID_PERIOD_SECS = 3;

/** Fallback caps used only if quote() is unavailable. Live caps are set on chain and can change; run quote. */
export const DOCUMENTED_CAPS = Object.freeze({
  maxUnlockAfterCreateSecs: 2592000,
  minLockAfterCreateSecs: 60,
  minGraceAfterUnlockSecs: 3600,
  maxExpiryAfterUnlockSecs: 1209600,
});

export const DOCUMENTED_FEES_NOTE =
  "Create fee 0.01 SOL at the time of writing (not refunded except where the Australian Consumer Law requires), paid by the sender. Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. This package does not pre-fund the recipient. Run quote for live numbers. These are MemoDue protocol costs, not a service price.";

/** Documented read-cost fallbacks (devnet, at time of writing). Prefer live quote(). */
export const DOCUMENTED_READ_FEE_LAMPORTS = 10_000_000;
export const DOCUMENTED_READ_NETWORK_LAMPORTS = 21_000;
export const DOCUMENTED_READ_RENT_LAMPORTS = 1_851_425;
/** Leave the wallet rent-exempt after the read (0-byte account minimum, approximate). */
export const DOCUMENTED_WALLET_KEEP_LAMPORTS = 890_880;

export const SEAL_CONFIRM_TEXT =
  "This action spends devnet SOL. Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons. Pass confirm: true (CLI: --confirm) to proceed.";

export const SPEND_CONFIRM_TEXT =
  "This action spends devnet SOL. Pass confirm: true (CLI: --confirm) to proceed.";

export const DM_CONFIRM_TEXT =
  "This action sends a Slack DM. Pass confirm: true (CLI: --confirm) to proceed.";

const LINK_READER_RE = /[?&]r=([1-9A-HJ-NP-Za-km-z]{32,44})(?:[&#]|$)/;

export function invalid(message, code = "INVALID_ARGUMENT") {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

/** Copy an error with link/key fragments scrubbed from its message. Keeps the original code and useful fields. */
export function redactErr(err) {
  const out = new Error(redactText(err?.message || String(err)));
  if (err?.code) out.code = err.code;
  if (err?.signature) out.signature = err.signature;
  if (err?.originalCode) out.originalCode = err.originalCode;
  if (err?.publicResult) out.publicResult = publicResult(err.publicResult);
  return out;
}

/** Structured, redacted error for CLI stdout/stderr and MCP error content. Original code is preserved. */
export function publicError(err) {
  if (err?.publicResult && typeof err.publicResult === "object") {
    return publicResult({
      ok: false,
      ...err.publicResult,
      code: err.publicResult.code ?? err.code ?? null,
      error: redactText(err.publicResult.error ?? err.message ?? String(err)),
    });
  }
  return publicResult({
    ok: false,
    code: err?.code ?? null,
    error: redactText(err?.message || String(err)),
    ...(err?.originalCode ? { originalCode: err.originalCode } : {}),
    ...(err?.signature ? { signature: err.signature } : {}),
  });
}

export function requireConfirm(args, { kind = "spend" } = {}) {
  if (args?.confirm !== true) {
    const text = kind === "seal" ? SEAL_CONFIRM_TEXT : kind === "dm" ? DM_CONFIRM_TEXT : SPEND_CONFIRM_TEXT;
    throw invalid(text, "CONFIRM_REQUIRED");
  }
}

/** Live or documented cost of one paid read, paid by the recipient wallet. */
export function readCostFromQuote(live = null) {
  const fee = Number(live?.readFeeLamports ?? DOCUMENTED_READ_FEE_LAMPORTS);
  const network = Number(live?.readCostLamports ?? DOCUMENTED_READ_NETWORK_LAMPORTS);
  const rent = Number(live?.readRentLamports ?? DOCUMENTED_READ_RENT_LAMPORTS);
  const keep = Number(live?.walletKeepLamports ?? DOCUMENTED_WALLET_KEEP_LAMPORTS);
  const nums = [fee, network, rent, keep];
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) {
    return readCostFromQuote(null);
  }
  return {
    feeLamports: fee,
    networkLamports: network,
    rentLamports: rent,
    keepLamports: keep,
    neededLamports: fee + network + rent + keep,
    source: live && live.readFeeLamports != null ? "quote" : "documented-fallback",
  };
}

/** JSON-RPC getBalance against a devnet RPC. Injectable fetch for tests. */
export async function getLamports(address, { rpcUrl = null, fetchImpl = globalThis.fetch } = {}) {
  assertDevnetRpc(rpcUrl);
  if (typeof fetchImpl !== "function") throw invalid("fetch is not available", "NO_FETCH");
  const url = rpcUrl || "https://api.devnet.solana.com";
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [address] }),
    });
  } catch (cause) {
    const err = new Error(redactText(`RPC_FAILED: could not read the reader wallet balance (${cause?.message || cause}). Nothing was signed or paid.`));
    err.code = "RPC_FAILED";
    throw err;
  }
  let body;
  try {
    body = await res.json();
  } catch (cause) {
    const err = new Error(redactText(`RPC_FAILED: reader balance response was not JSON (HTTP ${res.status}). ${cause?.message || ""}`.trim()));
    err.code = "RPC_FAILED";
    throw err;
  }
  if (body?.error) {
    const err = new Error(redactText(`RPC_FAILED: getBalance: ${body.error.message || JSON.stringify(body.error)}. Nothing was signed or paid.`));
    err.code = body.error.code != null ? String(body.error.code) : "RPC_FAILED";
    throw err;
  }
  const value = body?.result?.value;
  if (!Number.isFinite(Number(value))) throw invalid("getBalance did not return a lamport value", "RPC_FAILED");
  return Number(value);
}

/**
 * Refuse a read before signing when the recipient wallet cannot cover the live (or documented) read cost.
 * The sender never pre-funds the recipient.
 */
export async function assertReaderFunded({
  readerWallet,
  getBalance,
  quote = null,
  rpcUrl = null,
} = {}) {
  if (typeof getBalance !== "function") throw invalid("getBalance is required for the underfunded pre-check");
  const costs = readCostFromQuote(quote);
  const balance = await getBalance(readerWallet, { rpcUrl });
  if (balance < costs.neededLamports) {
    const err = invalid(
      `This read is paid by the recipient wallet, not the sender. Wallet ${readerWallet} holds ${balance} lamports; a read needs about ${costs.neededLamports} lamports (0.01 SOL MemoDue read fee plus network/gate fees plus refundable read rent, at time of writing; source: ${costs.source}). Fund this wallet with devnet SOL and try again. Nothing was signed or paid.`,
      "READER_UNDERFUNDED",
    );
    err.publicResult = publicResult({
      ok: false,
      code: "READER_UNDERFUNDED",
      error: err.message,
      readerWallet,
      balanceLamports: balance,
      neededLamports: costs.neededLamports,
      feeLamports: costs.feeLamports,
      rentLamports: costs.rentLamports,
      costsSource: costs.source,
    });
    throw err;
  }
  return { balanceLamports: balance, ...costs };
}

export function utf8Bytes(text) {
  return new TextEncoder().encode(String(text ?? "")).length;
}

export function validateSecret(secret) {
  if (typeof secret !== "string" || secret.length === 0) throw invalid("secret is required");
  const bytes = utf8Bytes(secret);
  if (bytes > MAX_SECRET_BYTES) {
    throw invalid(`secret is ${bytes} bytes; max is ${MAX_SECRET_BYTES}. Seal a pointer plus a hash instead.`, "TEXT_TOO_LONG");
  }
  return bytes;
}

export function alignToQuicknetGrid(unix) {
  const t = Math.ceil(Number(unix));
  if (!Number.isFinite(t)) throw invalid("time is not a valid unix timestamp");
  if (t <= UNLOCK_GRID_GENESIS_UNIX) return UNLOCK_GRID_GENESIS_UNIX;
  const rem = (t - UNLOCK_GRID_GENESIS_UNIX) % UNLOCK_GRID_PERIOD_SECS;
  return rem === 0 ? t : t + (UNLOCK_GRID_PERIOD_SECS - rem);
}

export function parseUnlockAt(unlockAt) {
  if (unlockAt == null) throw invalid("unlockAt is required");
  if (typeof unlockAt === "number" && Number.isFinite(unlockAt)) {
    return alignToQuicknetGrid(unlockAt > 1e12 ? unlockAt / 1000 : unlockAt);
  }
  const ms = Date.parse(String(unlockAt));
  if (!Number.isFinite(ms)) throw invalid("unlockAt must be an ISO time or unix seconds");
  return alignToQuicknetGrid(Math.floor(ms / 1000));
}

export function parseDurationSecs(value, name = "duration") {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*$/i.exec(String(value ?? ""));
  if (!m) throw invalid(`${name} must look like 90s, 30m, 2h or 1d`);
  return Math.round(Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase()]);
}

export function resolveUnlockUnix({ unlockAt, lockSeconds, nowUnix = Math.floor(Date.now() / 1000), caps = null } = {}) {
  const usedCaps = { ...DOCUMENTED_CAPS, ...(caps ?? {}) };
  if (lockSeconds != null && unlockAt != null) throw invalid("pass unlockAt or lockSeconds, not both");
  let unlockUnix;
  if (lockSeconds != null) {
    const secs = parseDurationSecs(lockSeconds, "lockSeconds");
    unlockUnix = alignToQuicknetGrid(nowUnix + secs);
  } else if (unlockAt != null) {
    unlockUnix = parseUnlockAt(unlockAt);
  } else {
    throw invalid("unlockAt or lockSeconds is required");
  }
  const minUnlock = nowUnix + Number(usedCaps.minLockAfterCreateSecs ?? 60);
  const maxUnlock = nowUnix + Number(usedCaps.maxUnlockAfterCreateSecs ?? 2592000);
  if (unlockUnix < minUnlock) {
    throw invalid(
      `unlock time must be at least the min lock (${usedCaps.minLockAfterCreateSecs} s) in the future. Allow slack: the create is built a few seconds before it lands.`,
      "UNLOCK_TOO_SOON",
    );
  }
  if (unlockUnix > maxUnlock) {
    throw invalid(
      `unlock time is beyond the max unlock cap (${usedCaps.maxUnlockAfterCreateSecs} s). quote is authoritative.`,
      "UNLOCK_TOO_FAR",
    );
  }
  return {
    unlockUnix,
    unlockAt: new Date(unlockUnix * 1000).toISOString(),
    caps: usedCaps,
    capsSource: caps ? "quote" : "documented-fallback",
  };
}

/** Pull the reader wallet out of a reader-bound link (`&r=<wallet>`) without touching the key. */
export function readerFromLink(link) {
  const m = LINK_READER_RE.exec(String(link ?? ""));
  return m ? m[1] : null;
}

function pickCaps(live) {
  const out = {};
  for (const key of Object.keys(DOCUMENTED_CAPS)) {
    if (live[key] != null && Number.isFinite(Number(live[key]))) out[key] = Number(live[key]);
  }
  return out;
}

function pubkeyOf(keypair) {
  const pk = keypair?.publicKey;
  if (!pk) return null;
  return typeof pk.toBase58 === "function" ? pk.toBase58() : String(pk);
}

/** Live or documented cost estimate and caps. Does not spend. */
export async function releaseQuote({ quote = null, rpcUrl = null, caps = null } = {}) {
  assertDevnetRpc(rpcUrl);
  let live = null;
  if (typeof quote === "function") live = rpcUrl ? await quote({ rpcUrl }) : await quote();
  const usedCaps = { ...DOCUMENTED_CAPS, ...(caps ?? {}), ...(live && typeof live === "object" ? pickCaps(live) : {}) };
  return publicResult({
    ok: true,
    spent: false,
    network: "solana-devnet",
    caps: usedCaps,
    capsSource: live || caps ? "quote" : "documented-fallback",
    costNote: DOCUMENTED_FEES_NOTE,
    quote: live ? publicResult(live) : null,
  });
}

/**
 * Seal `secret` for one reader wallet, to unlock at `unlockAt` (or after `lockSeconds`).
 *
 * - The reader wallet is REQUIRED (this service has no unbound mode).
 * - The secret link is written to `linkOut` (mode 0600, must not exist) as soon as the create
 *   transaction is sent, so a confirm timeout cannot lose it. It is never returned or logged.
 * - The sender cannot cancel after create. The bound wallet can open from unlock.
 */
export async function sealForWallet({
  secret,
  readerWallet,
  unlockAt,
  lockSeconds,
  readable = "24h",
  linkOut,
  confirm,
  createAgentNote,
  payer = null,
  gateConfig = null,
  caps = null,
  nowUnix = Math.floor(Date.now() / 1000),
  rpcUrl = null,
  maxFeeLamports = null,
  slackRecipient = null,
  slackNote = null,
  slack = null,
  deliverLink = null,
  resolveRecipient = null,
} = {}) {
  requireConfirm({ confirm }, { kind: "seal" });
  assertDevnetRpc(rpcUrl);
  validateSecret(secret);
  if (typeof createAgentNote !== "function") throw invalid("createAgentNote (official SDK) is required");
  const reader = parseReaderWallet(readerWallet, "readerWallet");
  const senderWallet = pubkeyOf(payer);
  if (senderWallet && senderWallet === reader) {
    throw invalid(
      "readerWallet is the sender's own wallet. A key release to yourself is pointless; name the recipient's wallet.",
      "READER_IS_SENDER",
    );
  }
  const wantDm = slackRecipient != null && String(slackRecipient).trim() !== "";
  if (wantDm) {
    if (!slack) {
      throw invalid("Set SLACK_BOT_TOKEN in the environment to deliver the link by Slack DM. Never pass a token as an argument.", "needs-slack-token");
    }
    if (typeof deliverLink !== "function") throw invalid("deliverLink (packages/slack-dm-sender resendDm) is required to send a Slack DM");
    // Resolve the Slack user BEFORE spending so a bad recipient does not leave a sealed, undelivered note.
    if (typeof resolveRecipient === "function") await resolveRecipient(slack, slackRecipient);
  }
  const unlock = resolveUnlockUnix({ unlockAt, lockSeconds, nowUnix, caps });
  const readableSecs = parseDurationSecs(readable, "readable");
  const usedCaps = unlock.caps;
  if (readableSecs < Number(usedCaps.minGraceAfterUnlockSecs)) {
    throw invalid(`readable window must be at least ${usedCaps.minGraceAfterUnlockSecs} s`, "READABLE_TOO_SHORT");
  }
  if (readableSecs > Number(usedCaps.maxExpiryAfterUnlockSecs)) {
    throw invalid(`readable window must be at most ${usedCaps.maxExpiryAfterUnlockSecs} s`, "READABLE_TOO_LONG");
  }
  // Check the link file path BEFORE spending.
  const linkPath = checkOutPath(linkOut, "linkOut");

  let linkWritten = false;
  const persist = (link) => {
    if (linkWritten || typeof link !== "string" || !link) return;
    writeSecretFile(linkPath, `${link}\n`, { label: "linkOut" });
    linkWritten = true;
  };

  let created;
  try {
    created = await createAgentNote({
      text: secret,
      unlockAt: unlock.unlockAt,
      readable: `${readableSecs}s`,
      reader,
      payer,
      gateConfig,
      ...(rpcUrl ? { rpcUrl } : {}),
      ...(maxFeeLamports != null ? { maxFeeLamports } : {}),
      deps: { onSent: (info) => persist(info?.link) },
    });
  } catch (err) {
    // The SDK attaches the link (non-enumerable) when the create was sent but not confirmed.
    try {
      persist(err?.link);
    } catch {
      /* ignore: report the original error */
    }
    if (linkWritten) {
      const out = new Error(
        redactText(
          `SEAL_UNCONFIRMED: the create transaction was sent but not confirmed. The link was saved to ${linkPath}. ` +
            `Check the account status before assuming it failed. Original error: ${err?.message || err}`,
        ),
      );
      out.code = "SEAL_UNCONFIRMED";
      if (err?.code) out.originalCode = err.code;
      if (err?.signature) out.signature = err.signature;
      throw out;
    }
    throw redactErr(err);
  }
  if (!created?.account) throw invalid("createAgentNote did not return an account", "SEAL_FAILED");
  persist(created.link);
  if (!linkWritten) throw invalid("createAgentNote did not return a link; the note exists but cannot be opened", "SEAL_NO_LINK");
  const unlockUnix = created.unlockUnix ?? unlock.unlockUnix;
  const base = {
    sealed: true,
    network: "solana-devnet",
    account: created.account,
    readerWallet: reader,
    readerBound: true,
    unlockUnix,
    unlockAt: new Date(unlockUnix * 1000).toISOString(),
    expiryUnix: created.expiryUnix ?? null,
    signatures: created.signatures ?? null,
    linkFile: linkPath,
  };
  if (!wantDm) {
    return publicResult({
      ok: true,
      ...base,
      delivered: false,
      next:
        "Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. Give the recipient the link file over Slack DM (`--dm`) or another channel you trust (opening is designed to need both the link and the named wallet). " +
        "The recipient opens it with the named wallet from the unlock time, and pays the read themselves.",
    });
  }
  const link = readSecretFile(linkPath, { label: "linkOut" }).trim();
  try {
    const delivered = await deliverLink({
      link,
      account: created.account,
      recipient: slackRecipient,
      note: slackNote,
      confirm: true,
      slack,
      rpcUrl,
      unlockAt: base.unlockAt,
    });
    return publicResult({
      ok: true,
      ...base,
      delivered: true,
      slackChannel: delivered.slackChannel ?? null,
      slackTs: delivered.slackTs ?? null,
      slackUserId: delivered.slackUserId ?? null,
      next:
        "The link was sent by Slack DM. The recipient opens it with the named wallet from the unlock time and pays the read themselves. Once a note is sealed, MemoDue has no feature to edit its wording or unlock time.",
    });
  } catch (cause) {
    const reason = redactText(cause?.message || String(cause));
    return publicResult({
      ok: false,
      ...base,
      delivered: false,
      code: "SLACK_DELIVERY_FAILED",
      error:
        `SLACK_DELIVERY_FAILED: The note was sealed but the Slack DM was not delivered. The link was saved to ${linkPath} (mode 600) and is not in this result. ` +
        `A lost link cannot be recovered. Slack error: ${reason}`,
    });
  }
}

/** No spend. Phase of a note plus whether it is openable right now. */
export async function releaseStatus({ account, noteStatus, rpcUrl = null, gateConfig = null } = {}) {
  assertDevnetRpc(rpcUrl);
  if (typeof account !== "string" || account.trim() === "") throw invalid("account is required");
  if (typeof noteStatus !== "function") throw invalid("noteStatus (official SDK) is required");
  const acc = account.trim();
  let status;
  try {
    status = await noteStatus({ account: acc, ...(rpcUrl ? { rpcUrl } : {}), ...(gateConfig ? { gateConfig } : {}) });
  } catch (err) {
    throw redactErr(err);
  }
  return publicResult({
    ok: true,
    spent: false,
    account: acc,
    phase: status?.phase ?? null,
    openableNow: status?.phase === "readable",
    status: status ?? null,
  });
}

/** Poll status (no spend) until the note is openable, expired, or closed. */
export async function waitUntilOpenable({
  account,
  noteStatus,
  rpcUrl = null,
  gateConfig = null,
  timeoutSecs = 3600,
  pollSecs = 5,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutSecs * 1000;
  for (;;) {
    const res = await releaseStatus({ account, noteStatus, rpcUrl, gateConfig });
    const phase = res.phase;
    if (phase === "readable") return { ...res, waited: true, timedOut: false };
    if (phase && phase !== "waiting") return { ...res, waited: true, timedOut: false };
    if (now() >= deadline) return { ...res, waited: true, timedOut: true };
    await sleep(pollSecs * 1000);
  }
}

/**
 * Open a reader-bound note as the named wallet. Spends devnet SOL from the READER wallet.
 *
 * The reader keypair is checked against the wallet named in the link BEFORE anything is
 * signed, so the wrong wallet fails with needs-reader-wallet and pays nothing. MemoDue's gate
 * enforces the same binding independently of this check.
 */
export async function openAsWallet({
  link,
  readerKeypair,
  readNote,
  gateConfig = null,
  confirm,
  out = null,
  claimRent = false,
  maxFee = null,
  rpcUrl = null,
  nowUnix = Math.floor(Date.now() / 1000),
  deps = undefined,
  getBalance = null,
  quote = null,
} = {}) {
  requireConfirm({ confirm });
  assertDevnetRpc(rpcUrl);
  if (typeof readNote !== "function") throw invalid("readNote (official SDK) is required");
  if (typeof link !== "string" || !link.trim()) throw invalid("link is required", "LINK_REQUIRED");
  const useLink = link.trim();
  const bound = readerFromLink(useLink);
  if (!bound) {
    throw invalid(
      "this link is not reader-bound (no &r= wallet). It was not made by this service. Nothing was signed or paid.",
      "NOT_READER_BOUND",
    );
  }
  const signer = pubkeyOf(readerKeypair);
  if (!signer) throw invalid("a reader keypair is required (MEMODUE_READER_KEYPAIR)", "needs-reader-wallet");
  if (signer !== bound) {
    return publicResult({
      ok: false,
      phase: "needs-reader-wallet",
      error: "needs-reader-wallet",
      boundWallet: bound,
      signingWallet: signer,
      reason: "This note is bound to a different wallet. Use that wallet. Nothing was signed or paid.",
    });
  }
  if (getBalance) {
    await assertReaderFunded({ readerWallet: signer, getBalance, quote, rpcUrl });
  }
  const outPath = out ? checkOutPath(out, "out") : null;
  let result;
  try {
    result = await readNote({
      link: useLink,
      gateConfig,
      readerKeypair,
      ...(rpcUrl ? { rpcUrl } : {}),
      nowUnix,
      claimRent: claimRent === true,
      maxFee,
      ...(deps ? { deps } : {}),
    });
  } catch (err) {
    throw redactErr(err);
  }
  if (!result?.ok) {
    return publicResult({ ...result, ok: false, boundWallet: bound, signingWallet: signer });
  }
  const { plaintext, ...rest } = result;
  if (outPath) {
    writeSecretFile(outPath, plaintext, { label: "out" });
    return publicResult({ ...rest, ok: true, opened: true, secretFile: outPath, boundWallet: bound, signingWallet: signer });
  }
  // Library callers that pass no `out` receive the secret in memory only.
  return { ...publicResult({ ...rest, ok: true, opened: true, boundWallet: bound, signingWallet: signer }), secret: plaintext };
}

/** Claim the refundable read rent a paid read holds. Spends only the network fee. */
export async function claimReadRent({ claimReadRent: sdkClaim, readerKeypair, gateConfig = null, rpcUrl = null, computation = null, confirm, deps = undefined } = {}) {
  requireConfirm({ confirm });
  assertDevnetRpc(rpcUrl);
  if (typeof sdkClaim !== "function") throw invalid("claimReadRent (official SDK) is required");
  if (!readerKeypair) throw invalid("a reader keypair is required (MEMODUE_READER_KEYPAIR)", "needs-reader-wallet");
  let res;
  try {
    res = await sdkClaim({
      gateConfig,
      readerKeypair,
      ...(computation ? { computation } : {}),
      ...(rpcUrl ? { rpcUrl } : {}),
      ...(deps ? { deps } : {}),
    });
  } catch (err) {
    throw redactErr(err);
  }
  return publicResult({ ok: true, ...res });
}
