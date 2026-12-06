/**
 * Seal a MemoDue note and deliver its link by Slack DM.
 * Devnet only. Never logs note links, keys, plaintext, or tokens.
 * The link is written to a mode-600 file as soon as the create is sent, before the DM.
 */
import { publicResult, redactText } from "./redact.mjs";
import { assertDevnetRpc } from "./config.mjs";
import { resolveSlackUser } from "./slack.mjs";
import { formatDmPayload } from "./dm-text.mjs";
import { readSecretFile, removeSecretFile, resolveLinkOut, writeSecretFile } from "./files.mjs";

export const MAX_PLAINTEXT_BYTES = 4096;
export const MAX_COVER_NOTE_BYTES = 500;
export const UNLOCK_GRID_GENESIS_UNIX = 1692803367;
export const UNLOCK_GRID_PERIOD_SECS = 3;

/** Documented live caps at the 23 Nov 2026 MemoDue core check. Prefer caps from quote(). */
export const DOCUMENTED_CAPS = Object.freeze({
  maxUnlockAfterCreateSecs: 2592000,
  minLockAfterCreateSecs: 60,
  minGraceAfterUnlockSecs: 3600,
  maxExpiryAfterUnlockSecs: 1209600,
});

/** Protocol min lock is 60s, but 60s locks can fail after Slack lookup or clock skew. */
export const RECOMMENDED_MIN_LOCK_SECS = 120;

export function shortLockWarning({ unlockUnix, nowUnix, minLockSecs = DOCUMENTED_CAPS.minLockAfterCreateSecs } = {}) {
  if (unlockUnix == null || nowUnix == null) return null;
  if (unlockUnix >= nowUnix + RECOMMENDED_MIN_LOCK_SECS) return null;
  return (
    `Requested lock is under ${RECOMMENDED_MIN_LOCK_SECS} seconds. The protocol minimum is ${minLockSecs}s, but locks that short can fail with UNLOCK_TOO_SOON after Slack lookup or clock skew. ${RECOMMENDED_MIN_LOCK_SECS} seconds or more is recommended.`
  );
}

export function wrapCreateError(cause) {
  const raw = redactText(String(cause?.message || cause));
  const code = cause?.code || ( /UNLOCK_TOO_SOON/i.test(raw) ? "UNLOCK_TOO_SOON" : null );
  if (code === "UNLOCK_TOO_SOON" || /UNLOCK_TOO_SOON/i.test(raw)) {
    const err = invalid(
      `The unlock time was too close to now by the time the note was submitted. The protocol minimum is 60 seconds, but 60s locks can fail after Slack lookup or clock skew. Use lockSeconds of ${RECOMMENDED_MIN_LOCK_SECS} or more. Nothing was paid.`,
      "UNLOCK_TOO_SOON",
    );
    err.cause = cause;
    return err;
  }
  const err = new Error(raw);
  err.code = code || "CREATE_FAILED";
  err.cause = cause;
  return err;
}

export const DOCUMENTED_CREATE_FEE = "0.01 SOL at time of writing (devnet). These are MemoDue protocol costs, not a service price.";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Same-process undelivered links, keyed by note account. The durable copy is the mode-600 link file. */
const pendingByAccount = new Map();

export function resetPendingDeliveries() {
  pendingByAccount.clear();
}

export function pendingAccountCount() {
  return pendingByAccount.size;
}

export function rememberUndelivered(account, link, meta = {}) {
  if (!account || !link) return;
  pendingByAccount.set(account, { link, ...meta, storedUnix: Math.floor(Date.now() / 1000) });
}

export function peekPending(account) {
  return pendingByAccount.has(account);
}

export function takePending(account) {
  const row = pendingByAccount.get(account);
  if (!row) return null;
  pendingByAccount.delete(account);
  return row;
}

export function forgetPending(account) {
  pendingByAccount.delete(account);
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

export function resolveUnlockUnix({ unlockAt, lockSeconds, nowUnix = Math.floor(Date.now() / 1000), caps = null } = {}) {
  const usedCaps = { ...DOCUMENTED_CAPS, ...(caps ?? {}) };
  let unlockUnix;
  if (lockSeconds != null && unlockAt != null) {
    throw invalid("pass unlockAt or lockSeconds, not both");
  }
  if (lockSeconds != null) {
    const secs = Number(lockSeconds);
    if (!Number.isFinite(secs)) throw invalid("lockSeconds must be a number");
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
      `unlock time must be at least the min lock (${usedCaps.minLockAfterCreateSecs} s) in the future. ${usedCaps.minLockAfterCreateSecs}-second locks can fail after Slack lookup or clock skew (UNLOCK_TOO_SOON); ${RECOMMENDED_MIN_LOCK_SECS} seconds or more is recommended.`,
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

export function utf8Bytes(text) {
  return new TextEncoder().encode(String(text ?? "")).length;
}

export function requireConfirm(args) {
  if (args?.confirm !== true) {
    throw invalid(
      "This tool spends devnet SOL and/or sends a Slack DM. Pass confirm: true to proceed.",
      "CONFIRM_REQUIRED",
    );
  }
}

function invalid(message, code = "INVALID_ARGUMENT") {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function requireWallet(name, wallet) {
  if (typeof wallet !== "string" || !BASE58.test(wallet.trim())) {
    throw invalid(`${name} must be a Solana base58 wallet address`);
  }
  return wallet.trim();
}

export function validatePlaintext(plaintext) {
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw invalid("plaintext is required");
  }
  const bytes = utf8Bytes(plaintext);
  if (bytes > MAX_PLAINTEXT_BYTES) {
    throw invalid(`plaintext is ${bytes} bytes; max is ${MAX_PLAINTEXT_BYTES}`, "TEXT_TOO_LONG");
  }
  return bytes;
}

export function validateCoverNote(note) {
  if (note == null || note === "") return null;
  if (typeof note !== "string") throw invalid("note must be a string");
  const bytes = utf8Bytes(note);
  if (bytes > MAX_COVER_NOTE_BYTES) {
    throw invalid(`cover note is ${bytes} bytes; max is ${MAX_COVER_NOTE_BYTES}`, "NOTE_TOO_LONG");
  }
  return note;
}

export function deliveryFailedResult({ account, unlockUnix, unlockAt, signatures = null, reason, linkFile = null, expiryUnix = null, expiryAt = null }) {
  const saved = linkFile
    ? `The link was saved to ${linkFile} (mode 600) and is not in this result. Resend with memodue_slack_resend / resend-dm, that file, and confirm: true.`
    : "The link has not been logged and is not in this result. Resend with memodue_slack_resend / resend-dm and the link file from the failed seal.";
  return publicResult({
    ok: false,
    sealed: true,
    delivered: false,
    code: "SLACK_DELIVERY_FAILED",
    account: account ?? null,
    unlockUnix: unlockUnix ?? null,
    unlockAt: unlockAt ?? null,
    expiryUnix: expiryUnix ?? null,
    expiryAt: expiryAt ?? null,
    signatures: signatures ?? null,
    linkFile: linkFile ?? null,
    error:
      "SLACK_DELIVERY_FAILED: The note was sealed but the Slack DM was not delivered. " +
      saved +
      " A lost link cannot be recovered. " +
      (reason ? `Slack error: ${redactText(reason)}` : ""),
  });
}

export function deliveryFailedError(payload) {
  const result = deliveryFailedResult(payload);
  const err = new Error(result.error);
  err.code = "SLACK_DELIVERY_FAILED";
  err.publicResult = result;
  return err;
}

/**
 * Live or documented cost estimate. Does not spend.
 */
export async function slackQuote({ quote = null, rpcUrl = null, caps = null } = {}) {
  assertDevnetRpc(rpcUrl);
  let live = null;
  if (typeof quote === "function") {
    live = rpcUrl ? await quote({ rpcUrl }) : await quote();
  }
  const usedCaps = { ...DOCUMENTED_CAPS, ...(caps ?? {}), ...(live && typeof live === "object" ? pickCaps(live) : {}) };
  const capsSource = live || caps ? "quote" : "documented-fallback";
  return publicResult({
    ok: true,
    spent: false,
    network: "solana-devnet",
    caps: usedCaps,
    capsSource,
    createFeeNote: DOCUMENTED_CREATE_FEE,
    quote: live ? publicResult(live) : null,
  });
}

function pickCaps(live) {
  const out = {};
  for (const key of Object.keys(DOCUMENTED_CAPS)) {
    if (live[key] != null && Number.isFinite(Number(live[key]))) out[key] = Number(live[key]);
  }
  return out;
}

/**
 * Seal a note and DM the secret link. Requires confirm: true.
 * The link is written to `linkOut` (or a new file under `linkDir` / MEMODUE_LINK_DIR /
 * ~/.secrets/memodue-slack-dm, mode 600, dir 700) as soon as the create is sent, before the DM.
 * On Slack failure the result is ok:false, sealed:true, code SLACK_DELIVERY_FAILED, with the
 * link file path, never the link. Pass cleanup: true to delete the file after a successful DM.
 */
export async function sealAndDm({
  plaintext,
  unlockAt,
  lockSeconds,
  readerWallet = null,
  recipient,
  note = null,
  confirm,
  createAgentNote,
  slack,
  payer = null,
  gateConfig = null,
  caps = null,
  nowUnix = null,
  getNow = null,
  rpcUrl = null,
  readable = "24h",
  linkOut = null,
  linkDir = null,
  cleanup = false,
} = {}) {
  requireConfirm({ confirm });
  assertDevnetRpc(rpcUrl);
  validatePlaintext(plaintext);
  const cover = validateCoverNote(note);
  const nowFn =
    typeof getNow === "function"
      ? getNow
      : () => (nowUnix != null ? Number(nowUnix) : Math.floor(Date.now() / 1000));
  const startNow = nowFn();
  let unlock = resolveUnlockUnix({ unlockAt, lockSeconds, nowUnix: startNow, caps });
  if (typeof createAgentNote !== "function") throw invalid("createAgentNote (official SDK) is required");
  if (!slack) throw invalid("Slack client is required");

  const warnings = [];
  const short = shortLockWarning({
    unlockUnix: unlock.unlockUnix,
    nowUnix: startNow,
    minLockSecs: unlock.caps.minLockAfterCreateSecs,
  });
  if (short) warnings.push(short);
  let reader = null;
  if (readerWallet) {
    reader = requireWallet("readerWallet", readerWallet);
  } else {
    warnings.push(
      "No readerWallet was set. Anyone who has the link can open the note once it unlocks, including Slack and workspace admins who can read the DM. Binding the note to the recipient's wallet is strongly recommended.",
    );
  }

  // Resolve the recipient before spending.
  const user = await resolveSlackUser(slack, recipient);

  // Re-check (and, for lockSeconds, re-base) against the time at submit so a 60s lock
  // cannot slip under the protocol minimum during Slack lookup.
  const submitNow = nowFn();
  if (lockSeconds != null) {
    unlock = resolveUnlockUnix({ lockSeconds, nowUnix: submitNow, caps });
  } else {
    unlock = resolveUnlockUnix({ unlockAt: unlock.unlockUnix, nowUnix: submitNow, caps });
  }

  // Reserve the link file path BEFORE spending so a bad path cannot lose a paid note.
  const linkPath = resolveLinkOut({ linkOut, linkDir });
  let linkWritten = false;
  const persist = (value) => {
    if (linkWritten || typeof value !== "string" || !value) return;
    writeSecretFile(linkPath, `${value}\n`, { label: "linkOut" });
    linkWritten = true;
  };

  let created;
  try {
    created = await createAgentNote({
      text: plaintext,
      unlockAt: unlock.unlockAt,
      readable,
      reader: reader || undefined,
      payer,
      gateConfig,
      ...(rpcUrl ? { rpcUrl } : {}),
      deps: { onSent: (info) => persist(info?.link) },
    });
  } catch (cause) {
    try {
      persist(cause?.link);
    } catch {
      /* report the original error */
    }
    if (linkWritten) {
      const err = new Error(
        redactText(
          `SEAL_UNCONFIRMED: the create transaction was sent but not confirmed. The link was saved to ${linkPath} (mode 600). ` +
            `Check the account status before assuming it failed. Original error: ${cause?.message || cause}`,
        ),
      );
      err.code = "SEAL_UNCONFIRMED";
      if (cause?.code) err.originalCode = cause.code;
      if (cause?.signature) err.signature = cause.signature;
      err.publicResult = publicResult({
        ok: false,
        sealed: true,
        delivered: false,
        code: "SEAL_UNCONFIRMED",
        linkFile: linkPath,
        error: err.message,
      });
      throw err;
    }
    throw wrapCreateError(cause);
  }
  if (!created?.account) throw invalid("createAgentNote did not return an account");
  const account = created.account;
  const createdUnlockUnix = created.unlockUnix ?? unlock.unlockUnix;
  const createdUnlockAt = created.unlockUnix
    ? new Date(created.unlockUnix * 1000).toISOString()
    : unlock.unlockAt;
  persist(created.link);
  if (!linkWritten) {
    throw invalid("createAgentNote did not return a link; the note may exist but cannot be delivered", "SEAL_NO_LINK");
  }
  const link = readSecretFile(linkPath, { label: "linkOut" }).trim();

  const createdExpiryUnix = created.expiryUnix ?? null;
  const createdExpiryAt = createdExpiryUnix ? new Date(createdExpiryUnix * 1000).toISOString() : null;
  const dm = formatDmPayload({
    unlockUnix: createdUnlockUnix,
    unlockAt: createdUnlockAt,
    expiryUnix: createdExpiryUnix,
    expiryAt: createdExpiryAt,
    link,
    note: cover,
    readerBound: Boolean(reader),
    readerWallet: reader,
  });

  const deliveryMeta = {
    unlockUnix: createdUnlockUnix,
    unlockAt: createdUnlockAt,
    expiryUnix: createdExpiryUnix,
    expiryAt: createdExpiryAt,
    slackUserId: user.id,
    readerBound: Boolean(reader),
    readerWallet: reader,
    signatures: created.signatures ?? null,
    linkFile: linkPath,
  };

  try {
    const opened = await slack.openDm(user.id);
    const posted = await slack.postMessage(opened.channel, dm.text, { blocks: dm.blocks });
    forgetPending(account);
    let cleanedUp = false;
    if (cleanup === true) {
      try {
        cleanedUp = removeSecretFile(linkPath, { label: "linkOut" }) === true;
      } catch (cleanErr) {
        warnings.push(`Delivered, but the link file could not be removed: ${redactText(cleanErr?.message || cleanErr)}`);
      }
    }
    return publicResult({
      ok: true,
      sealed: true,
      delivered: true,
      account,
      unlockUnix: createdUnlockUnix,
      unlockAt: createdUnlockAt,
      expiryUnix: createdExpiryUnix,
      expiryAt: createdExpiryAt,
      signatures: created.signatures ?? null,
      slackChannel: posted.channel,
      slackTs: posted.ts,
      slackUserId: user.id,
      readerBound: Boolean(reader),
      linkFile: cleanedUp ? null : linkPath,
      cleanedUp,
      warnings,
      network: "solana-devnet",
    });
  } catch (cause) {
    rememberUndelivered(account, link, deliveryMeta);
    throw deliveryFailedError({
      account,
      unlockUnix: createdUnlockUnix,
      unlockAt: createdUnlockAt,
      expiryUnix: createdExpiryUnix,
      expiryAt: createdExpiryAt,
      signatures: created.signatures ?? null,
      linkFile: linkPath,
      reason: cause?.message || cause,
    });
  }
}

/**
 * Retry Slack delivery. Requires confirm: true.
 * Prefers a mode-600 `linkFile` from a failed seal (survives restart). Also accepts a
 * caller-supplied link, or a same-process pending link looked up by account.
 * Pass cleanup: true to delete the link file after a successful send.
 */
export async function resendDm({
  link = null,
  linkFile = null,
  account = null,
  recipient,
  note = null,
  confirm,
  slack,
  rpcUrl = null,
  unlockAt = null,
  cleanup = false,
} = {}) {
  requireConfirm({ confirm });
  assertDevnetRpc(rpcUrl);
  if (!slack) throw invalid("Slack client is required");
  const cover = validateCoverNote(note);

  const filePath = typeof linkFile === "string" && linkFile.trim() ? linkFile.trim() : null;
  let useLink = typeof link === "string" && link.trim() ? link.trim() : null;
  let meta = {};
  if (filePath) {
    useLink = readSecretFile(filePath, { label: "linkFile" }).trim();
    if (!useLink) throw invalid("linkFile is empty", "FILE_IN_INVALID");
    meta = { linkFile: filePath, ...(account ? { account } : {}) };
    if (account && peekPending(account)) {
      const pending = takePending(account) || { account };
      meta = { ...pending, ...meta };
      rememberUndelivered(account, useLink, meta);
    }
  } else if (!useLink) {
    if (!account) {
      throw invalid(
        "Pass linkFile (the mode-600 file from the failed seal), or the account of a delivery that failed in this same process. A lost link cannot be recovered.",
        "LINK_REQUIRED",
      );
    }
    const pending = takePending(account);
    if (!pending?.link) {
      throw invalid(
        "No pending link in memory for that account. If the process restarted, pass linkFile from the failed seal; a lost link cannot be recovered.",
        "LINK_NOT_IN_MEMORY",
      );
    }
    useLink = pending.link;
    meta = pending;
  } else if (account && peekPending(account)) {
    // Caller supplied the link; drop the in-memory copy after a successful send.
    meta = takePending(account) || { account };
    // takePending already removed it; put it back until success
    rememberUndelivered(account, useLink, meta);
  }

  const user = await resolveSlackUser(slack, recipient);
  const unlockLabel = unlockAt || meta.unlockAt || null;
  const dm = formatDmPayload({
    unlockUnix: meta.unlockUnix ?? null,
    unlockAt: unlockLabel,
    expiryUnix: meta.expiryUnix ?? null,
    expiryAt: meta.expiryAt ?? null,
    link: useLink,
    note: cover,
    readerBound: Boolean(meta.readerBound),
    readerWallet: meta.readerWallet ?? null,
  });
  try {
    const opened = await slack.openDm(user.id);
    const posted = await slack.postMessage(opened.channel, dm.text, { blocks: dm.blocks });
    if (account) forgetPending(account);
    const savedPath = filePath || meta.linkFile || null;
    let cleanedUp = false;
    if (cleanup === true && savedPath) {
      try {
        cleanedUp = removeSecretFile(savedPath, { label: "linkFile" }) === true;
      } catch (cleanErr) {
        /* delivered; report the cleanup miss without failing */
        meta.cleanupWarning = redactText(cleanErr?.message || String(cleanErr));
      }
    }
    return publicResult({
      ok: true,
      delivered: true,
      account: account || meta.account || null,
      unlockUnix: meta.unlockUnix ?? null,
      unlockAt: unlockLabel,
      expiryUnix: meta.expiryUnix ?? null,
      slackChannel: posted.channel,
      slackTs: posted.ts,
      slackUserId: user.id,
      linkFile: cleanedUp ? null : savedPath,
      cleanedUp,
      ...(meta.cleanupWarning ? { warnings: [`Delivered, but the link file could not be removed: ${meta.cleanupWarning}`] } : {}),
    });
  } catch (cause) {
    if (account && useLink) {
      rememberUndelivered(account, useLink, { ...meta, slackUserId: user.id, linkFile: filePath || meta.linkFile || null });
    }
    const savedPath = filePath || meta.linkFile || null;
    const err = deliveryFailedError({
      account: account || meta.account || null,
      unlockUnix: meta.unlockUnix ?? null,
      unlockAt: unlockLabel,
      expiryUnix: meta.expiryUnix ?? null,
      linkFile: savedPath,
      reason: cause?.message || cause,
    });
    // Resend does not spend a create fee; sealed stays true only when we have a note account.
    if (!(account || meta.account)) {
      err.publicResult = publicResult({ ...err.publicResult, sealed: false });
    }
    throw err;
  } finally {
    useLink = null;
  }
}

/**
 * noteStatus by account. Does not spend and does not need confirm.
 * Pass gateConfig from the official SDK's loadAgentGateConfig(); noteStatus
 * reads gateConfig.flags and throws if it is missing.
 */
export async function slackDmStatus({ account, noteStatus, rpcUrl = null, gateConfig = null } = {}) {
  assertDevnetRpc(rpcUrl);
  const acc = requireWallet("account", account);
  if (typeof noteStatus !== "function") throw invalid("noteStatus (official SDK) is required");
  if (!gateConfig) throw invalid("gateConfig (from official SDK loadAgentGateConfig) is required");
  const status = await noteStatus({
    account: acc,
    gateConfig,
    ...(rpcUrl ? { rpcUrl } : {}),
  });
  return publicResult({
    ok: true,
    account: acc,
    spent: false,
    status: status ?? null,
    pendingDeliveryInMemory: peekPending(acc),
  });
}
