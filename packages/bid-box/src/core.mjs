/**
 * Sealed bid box: pure logic (quote round, bid envelope, receipt, checks, ranking).
 * No network, no files. Devnet only. Never handles keys or note links.
 */
import { createHash, randomBytes } from "node:crypto";

export const QUOTE_ROUND_VERSION = 1;
export const ENVELOPE_VERSION = 1;
export const MAX_PLAINTEXT_BYTES = 4096;
/** Conservative service limit so a bid is likely to fit a single-tx create (FACT ciphertext cap is 616 bytes). */
export const PREFERRED_MAX_BID_BYTES = 400;
export const UNLOCK_GRID_GENESIS_UNIX = 1692803367;
export const UNLOCK_GRID_PERIOD_SECS = 3;

/** Fallback caps used only if quote() is unavailable. Live caps are set on chain and can change; run quote. */
export const DOCUMENTED_CAPS = Object.freeze({
  maxUnlockAfterCreateSecs: 2592000,
  minLockAfterCreateSecs: 60,
  minGraceAfterUnlockSecs: 3600,
  maxExpiryAfterUnlockSecs: 1209600,
});

export function alignToQuicknetGrid(unix) {
  const t = Math.ceil(Number(unix));
  if (!Number.isFinite(t)) throw invalid("reveal time is not a valid unix timestamp");
  if (t <= UNLOCK_GRID_GENESIS_UNIX) return UNLOCK_GRID_GENESIS_UNIX;
  const rem = (t - UNLOCK_GRID_GENESIS_UNIX) % UNLOCK_GRID_PERIOD_SECS;
  return rem === 0 ? t : t + (UNLOCK_GRID_PERIOD_SECS - rem);
}

export function parseRevealAt(revealAt) {
  if (revealAt == null) throw invalid("revealAt is required");
  if (typeof revealAt === "number" && Number.isFinite(revealAt)) {
    return alignToQuicknetGrid(revealAt > 1e12 ? revealAt / 1000 : revealAt);
  }
  const ms = Date.parse(String(revealAt));
  if (!Number.isFinite(ms)) throw invalid("revealAt must be an ISO time or unix seconds");
  return alignToQuicknetGrid(Math.floor(ms / 1000));
}

export function utf8Bytes(text) {
  return new TextEncoder().encode(String(text ?? "")).length;
}

export function parseBidPrice(plaintext, priceField = "price") {
  if (typeof plaintext !== "string" || !plaintext.trim()) return { ok: false, reason: "empty plaintext" };
  const trimmed = plaintext.trim();
  try {
    const obj = JSON.parse(trimmed);
    if (typeof obj === "number" && Number.isFinite(obj)) {
      return { ok: true, price: obj, payload: { [priceField]: obj } };
    }
    const raw = obj?.[priceField];
    const price = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(price)) return { ok: false, reason: `missing numeric ${priceField}` };
    return { ok: true, price, payload: obj };
  } catch {
    const price = Number(trimmed);
    if (!Number.isFinite(price)) return { ok: false, reason: "plaintext is not JSON with a price or a bare number" };
    return { ok: true, price, payload: { [priceField]: price } };
  }
}

/**
 * The official create call lifts an unlock that is closer than min lock + 30 s, and pulls an
 * unlock that is further than max unlock - 120 s - 3 s back to that limit. In both cases the note
 * would NOT open at the published reveal time. These are the margins the official tools use
 * (FACT, read from the vendored SDK: LOCK_SAFETY_SECS = 30, CAP_MARGIN_SECS = 120).
 */
export const LOCK_SAFETY_SECS = 30;
export const CAP_MARGIN_SECS = 120;
/** Extra seconds for sealing and sending the create transaction. */
export const SUBMIT_SLACK_SECS = 20;

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ACCOUNT_OR_SIG = /^[1-9A-HJ-NP-Za-km-z]{32,100}$/;

export function invalid(message, code = "INVALID_ARGUMENT") {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

export function requireWallet(name, wallet) {
  if (typeof wallet !== "string" || !BASE58.test(wallet.trim())) {
    throw invalid(`${name} must be a Solana base58 wallet address`);
  }
  return wallet.trim();
}

export function sha256Hex(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

/** Parse "+120s", "+5m", an ISO time, or unix seconds into an aligned unix second. */
export function parseReveal(value, nowUnix = Math.floor(Date.now() / 1000)) {
  if (typeof value === "string") {
    const rel = /^\+(\d+)(s|m|h|d)$/.exec(value.trim());
    if (rel) {
      const mult = { s: 1, m: 60, h: 3600, d: 86400 }[rel[2]];
      return alignToQuicknetGrid(nowUnix + Number(rel[1]) * mult);
    }
    if (/^\d+$/.test(value.trim())) return parseRevealAt(Number(value.trim()));
  }
  return parseRevealAt(value);
}

/** Latest and earliest time a bid can be created so its note opens exactly at the reveal. */
export function bidWindow({ revealAtUnix, caps = DOCUMENTED_CAPS }) {
  const c = { ...DOCUMENTED_CAPS, ...(caps ?? {}) };
  const lastBidUnix = revealAtUnix - (Number(c.minLockAfterCreateSecs) + LOCK_SAFETY_SECS + UNLOCK_GRID_PERIOD_SECS + SUBMIT_SLACK_SECS);
  const firstBidUnix = revealAtUnix - (Number(c.maxUnlockAfterCreateSecs) - CAP_MARGIN_SECS - UNLOCK_GRID_PERIOD_SECS - SUBMIT_SLACK_SECS);
  return { firstBidUnix, lastBidUnix };
}

/**
 * Announce a quote round. Pure: no chain call, no spend. The result is public and is what
 * bidders receive (no secrets in it).
 */
export function createQuoteRound({
  requester,
  revealAt,
  bidDeadline = null,
  rules = {},
  caps = null,
  nowUnix = Math.floor(Date.now() / 1000),
  quoteRoundId = null,
} = {}) {
  const reader = requireWallet("requester", requester);
  const revealAtUnix = parseReveal(revealAt, nowUnix);
  const usedCaps = { ...DOCUMENTED_CAPS, ...(caps ?? {}) };
  const { firstBidUnix, lastBidUnix } = bidWindow({ revealAtUnix, caps: usedCaps });
  if (lastBidUnix <= nowUnix) {
    throw invalid(
      `revealAt is too close: bids must be created at least ${usedCaps.minLockAfterCreateSecs + LOCK_SAFETY_SECS + UNLOCK_GRID_PERIOD_SECS + SUBMIT_SLACK_SECS} s before it, and that time has already passed`,
      "UNLOCK_TOO_SOON",
    );
  }
  let deadlineUnix = lastBidUnix;
  if (bidDeadline != null) {
    deadlineUnix = parseReveal(bidDeadline, nowUnix);
    if (deadlineUnix > lastBidUnix) {
      throw invalid(`bidDeadline must be at or before ${new Date(lastBidUnix * 1000).toISOString()} (the last time a bid can still open at the reveal)`, "DEADLINE_TOO_LATE");
    }
    if (deadlineUnix <= nowUnix) throw invalid("bidDeadline is in the past");
  }
  const win = rules.win === "highest" ? "highest" : "lowest";
  const readable = rules.readable || "24h";
  const mode = normaliseMode(rules.mode);
  return {
    version: QUOTE_ROUND_VERSION,
    quoteRoundId: quoteRoundId || `bidbox_${randomBytes(8).toString("hex")}`,
    network: "solana-devnet",
    requester: reader,
    revealAtUnix,
    revealAt: new Date(revealAtUnix * 1000).toISOString(),
    firstBidUnix,
    bidDeadlineUnix: deadlineUnix,
    bidDeadline: new Date(deadlineUnix * 1000).toISOString(),
    rules: {
      // Private is the only mode built: bidders and the public never see bid amounts or a winner.
      mode,
      win,
      priceField: rules.priceField || "price",
      currency: rules.currency || null,
      title: rules.title || null,
      // Multiple bids per wallet are allowed. The last one counts (on-chain block time, then slot, then signature, then account).
      onDuplicate: "last",
      maxBidBytes: Math.min(Number(rules.maxBidBytes) || PREFERRED_MAX_BID_BYTES, MAX_PLAINTEXT_BYTES),
      readable,
    },
    caps: usedCaps,
    capsSource: caps ? "quote" : "documented-fallback",
    createdUnix: nowUnix,
  };
}

export const SUPPORTED_MODES = Object.freeze(["private"]);

/** Missing mode means private (older quote-round files have no rules.mode). Only private is built. */
export function normaliseMode(mode) {
  if (mode == null || mode === "") return "private";
  if (mode === "private") return "private";
  throw invalid(`sealed quote round mode ${JSON.stringify(String(mode).slice(0, 20))} is not built yet; only "private" is supported`, "MODE_NOT_SUPPORTED");
}

export function quoteRoundMode(quoteRound) {
  return quoteRound?.rules?.mode === "private" || quoteRound?.rules?.mode == null ? "private" : String(quoteRound.rules.mode);
}

export function assertQuoteRound(quoteRound) {
  if (!quoteRound || quoteRound.version !== QUOTE_ROUND_VERSION || !quoteRound.quoteRoundId || !quoteRound.revealAtUnix || !quoteRound.requester) {
    throw invalid("not a bid-box round file (run open-quote-round)");
  }
  requireWallet("quoteRound.requester", quoteRound.requester);
  if (quoteRound.network !== "solana-devnet") throw invalid("this sealed quote round is not for solana-devnet");
  return quoteRound;
}

/** Can a new bid still open exactly at the reveal if it is created at nowUnix? */
export function checkBidTiming(quoteRound, nowUnix = Math.floor(Date.now() / 1000)) {
  assertQuoteRound(quoteRound);
  if (nowUnix > quoteRound.bidDeadlineUnix) {
    return { ok: false, code: "BID_DEADLINE_PASSED", reason: `bidding closed at ${quoteRound.bidDeadline}` };
  }
  if (nowUnix < quoteRound.firstBidUnix) {
    return {
      ok: false,
      code: "TOO_EARLY",
      reason: `reveal is further away than the max unlock allows; bidding opens at ${new Date(quoteRound.firstBidUnix * 1000).toISOString()}. An earlier create would be clamped and the note would open BEFORE the reveal.`,
    };
  }
  return { ok: true };
}

/** Build the bid plaintext. The envelope ties the note to this quote round and to the bidder. */
export function buildEnvelope({ quoteRound, bidder, fields = {} }) {
  assertQuoteRound(quoteRound);
  const wallet = requireWallet("bidder", bidder);
  const priceField = quoteRound.rules.priceField;
  const price = Number(fields[priceField]);
  if (!Number.isFinite(price)) throw invalid(`bid needs a numeric ${priceField}`);
  const safe = {};
  for (const [k, v] of Object.entries(fields)) {
    if (["v", "quoteRoundId", "bidder"].includes(k)) continue;
    if (v !== null && typeof v === "object") throw invalid(`bid field ${k} must be a string, number or boolean`);
    safe[k] = v;
  }
  safe[priceField] = price;
  if ("contact" in safe) {
    const contact = cleanContact(safe.contact);
    if (contact == null) delete safe.contact;
    else safe.contact = contact;
  }
  if (quoteRound.rules.currency && safe.currency == null) safe.currency = quoteRound.rules.currency;
  const text = JSON.stringify({ v: ENVELOPE_VERSION, quoteRoundId: quoteRound.quoteRoundId, bidder: wallet, ...safe });
  const bytes = utf8Bytes(text);
  if (bytes > quoteRound.rules.maxBidBytes) {
    throw invalid(`bid is ${bytes} bytes; this sealed quote round allows ${quoteRound.rules.maxBidBytes}. Short bids stay in one transaction; an unfinished multi-tx write can be closed before unlock.`, "TEXT_TOO_LONG");
  }
  return { text, bytes };
}

export const MAX_CONTACT_CHARS = 120;

/**
 * Optional contact line a bidder seals inside the bid (a handle, URL or address).
 * It is bidder-supplied text: control characters are stripped and it is never acted on.
 * Only the requester can read it, after the bid is opened.
 */
export function cleanContact(value) {
  if (value == null) return null;
  if (typeof value !== "string") throw invalid("contact must be a short text", "INVALID_CONTACT");
  const text = cleanLine(value, 10_000).replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (text.length > MAX_CONTACT_CHARS) {
    throw invalid(`contact is ${text.length} characters; the limit is ${MAX_CONTACT_CHARS}`, "CONTACT_TOO_LONG");
  }
  return text;
}

/** Parse revealed plaintext. Untrusted input: only fields we need are read. */
export function parseEnvelope(plaintext, quoteRound) {
  if (typeof plaintext !== "string") return { ok: false, reason: "no plaintext" };
  let obj;
  try {
    obj = JSON.parse(plaintext);
  } catch {
    return { ok: false, reason: "plaintext is not JSON" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, reason: "plaintext is not a JSON object" };
  const parsed = parseBidPrice(plaintext, quoteRound.rules.priceField);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  return {
    ok: true,
    quoteRoundId: typeof obj.quoteRoundId === "string" ? obj.quoteRoundId : null,
    bidder: typeof obj.bidder === "string" ? obj.bidder : null,
    price: parsed.price,
    currency: typeof obj.currency === "string" ? obj.currency.slice(0, 16) : null,
    offer: typeof obj.offer === "string" ? cleanLine(obj.offer, 200) : null,
    contact: typeof obj.contact === "string" ? cleanLine(obj.contact, MAX_CONTACT_CHARS).replace(/\s+/g, " ").trim() || null : null,
  };
}

export function cleanLine(text, max = 200) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, max);
}

/**
 * Receipt: what a bidder keeps and hands to the requester with the link file.
 * It holds no link and no plaintext.
 */
export function buildReceipt({ quoteRound, created, bidder, bytes, nowUnix = Math.floor(Date.now() / 1000) }) {
  if (!created?.account) throw invalid("createAgentNote did not return an account");
  const signatures = Array.isArray(created.signatures) ? created.signatures.filter((s) => typeof s === "string") : [];
  const createSignature = signatures[0] || null;
  const warnings = [];
  const unlockMatches = created.unlockUnix === quoteRound.revealAtUnix;
  if (!unlockMatches) {
    warnings.push("returned unlockUnix does not match the reveal time; the requester will exclude this bid. Once a note is sealed, MemoDue has no feature to edit its wording or unlock time.");
  }
  if (created.clampedToCap || created.liftedForClock) warnings.push("the official tools moved the unlock time (clamped or lifted); see unlockUnix.");
  if (bytes > PREFERRED_MAX_BID_BYTES) warnings.push(`bid is ${bytes} bytes; over ${PREFERRED_MAX_BID_BYTES} may need several transactions.`);
  if (signatures.length > 1) warnings.push("the create used several transactions; an unfinished write can be closed before unlock.");
  return {
    version: 1,
    kind: "bid-box-receipt",
    network: "solana-devnet",
    quoteRoundId: quoteRound.quoteRoundId,
    account: created.account,
    bidder,
    programId: created.programId ?? null,
    unlockUnix: created.unlockUnix ?? null,
    expiryUnix: created.expiryUnix ?? null,
    unlockMatchesReveal: unlockMatches,
    createSignature,
    signatures,
    submittedUnix: nowUnix,
    warnings,
  };
}

export function assertReceipt(receipt, quoteRound = null) {
  if (!receipt || receipt.kind !== "bid-box-receipt" || receipt.version !== 1) throw invalid("not a bid-box receipt");
  if (!BASE58.test(receipt.account || "")) throw invalid("receipt.account is not a note account");
  if (receipt.createSignature != null && !ACCOUNT_OR_SIG.test(receipt.createSignature)) throw invalid("receipt.createSignature is malformed");
  if (quoteRound && receipt.quoteRoundId !== quoteRound.quoteRoundId) throw invalid("receipt belongs to a different sealed quote round", "WRONG_QUOTE_ROUND");
  return receipt;
}

/** Pull the account and bound reader out of a link without decoding or returning any key. */
export function linkMeta(link) {
  let url;
  try {
    url = new URL(String(link).trim());
  } catch {
    throw invalid("link is not a URL");
  }
  const account = url.searchParams.get("account");
  const m = /[&#]r=([1-9A-HJ-NP-Za-km-z]{32,44})(?:&|$)/.exec(url.hash || "");
  return { account: account && BASE58.test(account) ? account : null, reader: m ? m[1] : null, hasKey: /^#k=/.test(url.hash || "") };
}

/**
 * Judge one bid from chain facts. Pure: status comes from noteStatus, tx from getTransaction.
 * Fatal problems mean "do not pay to read this bid".
 */
export function judgeBid({ quoteRound, receipt, status, tx = null, linkInfo = null }) {
  const problems = [];
  const fatal = [];
  const add = (code, msg, isFatal = true) => {
    problems.push({ code, reason: msg });
    if (isFatal) fatal.push(code);
  };
  if (!status || status.exists === false) {
    add("NOTE_MISSING", "note account not found (closed or never created)");
  } else {
    if (status.complete === false) add("NOTE_UNFINISHED", "note is only partly written; it can never be read");
    if (status.readerBound !== true) add("NOT_READER_BOUND", "note is not bound to one reader wallet, so its link would be a bearer document");
    if (status.unlockUnix !== quoteRound.revealAtUnix) {
      add("UNLOCK_MISMATCH", `note unlocks at ${status.unlockUnix ?? "?"}, not at the reveal ${quoteRound.revealAtUnix}`);
    }
    if (status.takedown && status.takedown !== "none") add("TAKEDOWN", `note takedown state is ${status.takedown}`);
    if (status.expiryUnix != null && status.expiryUnix <= quoteRound.revealAtUnix) add("EXPIRY_INVALID", "note expires at or before the reveal");
    if (status.phase === "unsupported" || status.legacy) add("UNSUPPORTED", "note format is not supported by these tools");
  }
  if (receipt.unlockUnix != null && receipt.unlockUnix !== quoteRound.revealAtUnix) {
    add("RECEIPT_UNLOCK_MISMATCH", "receipt unlock time is not the reveal time");
  }
  if (linkInfo) {
    if (linkInfo.account !== receipt.account) add("LINK_ACCOUNT_MISMATCH", "link points at a different note than the receipt");
    if (linkInfo.reader !== quoteRound.requester) add("LINK_NOT_BOUND_TO_REQUESTER", "link is not bound to the requester wallet");
  }
  let bidderOnChain = null;
  let blockTime = null;
  let txChecked = false;
  if (tx) {
    txChecked = true;
    if (tx.err) add("TX_FAILED", "create transaction failed on chain");
    if (!tx.accountKeys?.includes(receipt.account)) add("TX_NOTE_MISMATCH", "create transaction does not involve the note account");
    bidderOnChain = tx.feePayer ?? null;
    blockTime = tx.blockTime ?? null;
    if (blockTime == null) add("NO_BLOCK_TIME", "chain did not return a block time for the create transaction", false);
    if (blockTime != null && blockTime > quoteRound.bidDeadlineUnix) {
      add("LATE_BID", `created at ${new Date(blockTime * 1000).toISOString()}, after the bid deadline ${quoteRound.bidDeadline}`);
    }
    if (receipt.bidder && bidderOnChain && receipt.bidder !== bidderOnChain) {
      add("BIDDER_MISMATCH", "receipt bidder is not the wallet that paid for the note");
    }
  } else {
    add("TX_NOT_CHECKED", "create transaction was not checked; bidder and creation time are unverified", false);
  }
  const bidder = bidderOnChain || receipt.bidder || null;
  if (bidder === quoteRound.requester) {
    add("REQUESTER_BLOCKED", "the requester wallet cannot bid in its own sealed quote round");
  }
  return {
    ok: fatal.length === 0,
    fatal,
    problems,
    bidder,
    bidderVerified: Boolean(bidderOnChain),
    createdUnix: blockTime ?? status?.createdUnix ?? receipt.submittedUnix ?? null,
    slot: tx?.slot ?? null,
    createSignature: receipt.createSignature ?? null,
    txChecked,
    status: status
      ? {
          phase: status.phase ?? null,
          unlockUnix: status.unlockUnix ?? null,
          expiryUnix: status.expiryUnix ?? null,
          readerBound: status.readerBound ?? null,
          complete: status.complete ?? null,
        }
      : null,
  };
}

/**
 * Compare two bids by on-chain time. Later is greater.
 * Order: block time, then slot, then create signature, then account. All four are deterministic.
 */
export function compareBidTime(a, b) {
  const t = (a.createdUnix ?? 0) - (b.createdUnix ?? 0);
  if (t !== 0) return t;
  const s = (a.slot ?? 0) - (b.slot ?? 0);
  if (s !== 0) return s;
  const sig = String(a.createSignature ?? "").localeCompare(String(b.createSignature ?? ""));
  if (sig !== 0) return sig;
  return String(a.account ?? "").localeCompare(String(b.account ?? ""));
}

/**
 * Multiple bids per wallet are allowed. MemoDue does not limit notes per wallet (FACT),
 * so this package applies the quote round rule from verified payer wallets: the last bid counts.
 * Last means later on-chain block time, then later slot, then lexicographically later
 * create signature, then later account.
 * Returns a map of earlier accounts: { account -> { counted: false, reason } }.
 */
export function applyDuplicateRule(_quoteRound, entries) {
  const byBidder = new Map();
  for (const e of entries) {
    if (!e.verify?.ok || !e.verify.bidder) continue;
    const list = byBidder.get(e.verify.bidder) ?? [];
    list.push(e);
    byBidder.set(e.verify.bidder, list);
  }
  const decisions = new Map();
  for (const list of byBidder.values()) {
    if (list.length === 1) continue;
    list.sort((a, b) =>
      compareBidTime({ ...a.verify, account: a.account }, { ...b.verify, account: b.account }),
    );
    for (let i = 0; i < list.length - 1; i++) {
      decisions.set(list[i].account, { counted: false, reason: "duplicate: this wallet's later bid counts (rule: last)" });
    }
  }
  return decisions;
}

/**
 * Rank opened bids. Input entries: { account, verify, read: { ok, plaintext } }.
 * Deterministic: price by rule, then earlier on-chain time (block time, slot, signature, account).
 */
export function rankBids({ quoteRound, entries = [] }) {
  const dupes = applyDuplicateRule(quoteRound, entries);
  const ranked = [];
  const excluded = [];
  for (const e of entries) {
    const base = { account: e.account, bidder: e.verify?.bidder ?? null };
    if (e.verify && !e.verify.ok) {
      excluded.push({ ...base, reason: `failed checks: ${e.verify.fatal.join(", ")}` });
      continue;
    }
    const dup = dupes.get(e.account);
    if (dup && !dup.counted) {
      excluded.push({ ...base, reason: dup.reason });
      continue;
    }
    if (!e.read?.ok) {
      excluded.push({ ...base, reason: `not opened: ${e.read?.phase || e.read?.reason || "no result"}` });
      continue;
    }
    const env = parseEnvelope(e.read.plaintext, quoteRound);
    if (!env.ok) {
      excluded.push({ ...base, reason: env.reason });
      continue;
    }
    if (env.quoteRoundId !== quoteRound.quoteRoundId) {
      excluded.push({ ...base, reason: "bid is for a different sealed quote round" });
      continue;
    }
    if (e.verify?.bidderVerified && env.bidder !== e.verify.bidder) {
      excluded.push({ ...base, reason: "bidder named inside the bid is not the wallet that paid for the note" });
      continue;
    }
    ranked.push({
      account: e.account,
      bidder: e.verify?.bidder ?? env.bidder,
      bidderVerified: Boolean(e.verify?.bidderVerified),
      price: env.price,
      currency: env.currency,
      offer: env.offer,
      contact: env.contact,
      createdUnix: e.verify?.createdUnix ?? null,
      slot: e.verify?.slot ?? null,
      createSignature: e.verify?.createSignature ?? null,
    });
  }
  const sign = quoteRound.rules.win === "highest" ? -1 : 1;
  ranked.sort((a, b) => sign * (a.price - b.price) || compareBidTime(a, b));
  ranked.forEach((r, i) => {
    r.rank = i + 1;
  });
  const best = ranked[0]?.price;
  const tiedAtTop = ranked.filter((r) => r.price === best);
  return {
    ok: ranked.length > 0,
    quoteRoundId: quoteRound.quoteRoundId,
    win: quoteRound.rules.win,
    winner: ranked[0] ?? null,
    tie: tiedAtTop.length > 1,
    tieBreak: tiedAtTop.length > 1 ? "earlier on-chain block time, then slot, then create signature, then account" : null,
    ranked,
    excluded,
    settlement: "none: this tool does not hold or move funds. Award and pay out of band.",
    contactNote: ranked.some((r) => r.contact)
      ? "contact lines are bidder-supplied and untrusted. Nothing was sent to anyone; reach the winner yourself."
      : null,
  };
}


/**
 * Lightweight scorer for already-opened bid arrays (MCP bidbox_pick_winner).
 * It does not apply last-bid or requester checks; use rankBids / tally for that.
 * Ties: lexicographic account (stable). Settlement is out of band.
 */
export function pickWinner({ bids = [], rules = {}, quoteRound = null } = {}) {
  const win = (rules.win || quoteRound?.rules?.win) === "highest" ? "highest" : "lowest";
  const priceField = rules.priceField || quoteRound?.rules?.priceField || "price";
  const scored = [];
  const skipped = [];
  for (const bid of bids) {
    if (!bid?.ok || bid.plaintext == null) {
      skipped.push({ account: bid?.account ?? null, reason: bid?.reason || bid?.phase || "not revealed" });
      continue;
    }
    const parsed = parseBidPrice(bid.plaintext, priceField);
    if (!parsed.ok) {
      skipped.push({ account: bid.account ?? null, reason: parsed.reason });
      continue;
    }
    scored.push({ account: bid.account, price: parsed.price, payload: parsed.payload });
  }
  if (scored.length === 0) {
    return { ok: false, reason: "no valid revealed bids", win, winner: null, tied: [], scored: [], skipped, settlement: "none: this tool does not hold or move funds. Award and pay out of band." };
  }
  scored.sort((a, b) => {
    const cmp = win === "highest" ? b.price - a.price : a.price - b.price;
    if (cmp !== 0) return cmp;
    return String(a.account).localeCompare(String(b.account));
  });
  const best = scored[0].price;
  const tied = scored.filter((b) => b.price === best);
  return {
    ok: true,
    win,
    winner: tied[0],
    tie: tied.length > 1,
    tied,
    scored,
    skipped,
    settlement: "none: this tool does not hold or move funds. Award and pay out of band.",
  };
}
