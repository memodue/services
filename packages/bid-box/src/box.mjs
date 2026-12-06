/**
 * Bid box operations. The official MemoDue SDK functions are injected
 * (createAgentNote, noteStatus, readNote), so everything here is testable with stubs.
 * Devnet only. Never prints or returns note links or keys.
 */
import { assertDevnetRpc } from "./config.mjs";
import {
  assertQuoteRound,
  assertReceipt,
  buildEnvelope,
  buildReceipt,
  checkBidTiming,
  invalid,
  judgeBid,
  linkMeta,
  rankBids,
  applyDuplicateRule,
} from "./core.mjs";
import { publicResult, redactError } from "./redact.mjs";
import { saveLink, saveReceipt, readLinkFor, listReceipts, saveOpened, loadOpened, saveQuoteRound } from "./store.mjs";

const walletOf = (keypair) => keypair?.publicKey?.toBase58?.() ?? null;

/** Build a getTransaction(signature) for verifyAll from a web3 Connection. */
export function makeGetTransaction(connection) {
  return async (signature) => {
    const t = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!t) return null;
    const msg = t.transaction.message;
    const keys = (msg.staticAccountKeys ?? msg.accountKeys ?? []).map((k) => k.toBase58());
    return {
      err: t.meta?.err ?? null,
      accountKeys: keys,
      feePayer: keys[0] ?? null,
      blockTime: t.blockTime ?? null,
      slot: t.slot ?? null,
      instructions: readInstructions(msg, keys),
    };
  };
}

/**
 * Flatten a message's instructions to { programId, accounts, data } (base58 addresses, data as a
 * Buffer). Indexes that point past the static keys (address lookup tables) become null, so a
 * check that needs them fails closed.
 */
export function readInstructions(msg, keys) {
  const compiled = msg.compiledInstructions ?? null;
  const at = (i) => (Number.isInteger(i) && i >= 0 && i < keys.length ? keys[i] : null);
  if (compiled) {
    return compiled.map((ix) => ({ programId: at(ix.programIdIndex), accounts: (ix.accountKeyIndexes ?? []).map(at), data: Buffer.from(ix.data ?? []) }));
  }
  return (msg.instructions ?? []).map((ix) => ({
    programId: ix.programId ? (typeof ix.programId.toBase58 === "function" ? ix.programId.toBase58() : String(ix.programId)) : at(ix.programIdIndex),
    accounts: (ix.accounts ?? []).map((a) => (a && typeof a.toBase58 === "function" ? a.toBase58() : typeof a === "string" ? a : at(a))),
    data: instructionData(ix.data),
  }));
}

/** Normalise instruction data from a compiled or a legacy (pre-v0) web3.js message. */
export function instructionData(raw) {
  if (raw == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(raw)) return Buffer.from(raw);
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (Array.isArray(raw)) return Buffer.from(raw);
  if (typeof raw === "string") {
    // web3.js legacy TransactionInstruction.data is usually a Buffer already. When getTransaction
    // has been JSON-serialised, data is typically a base64 string (standard alphabet, with
    // padding). A hex string is accepted only when it is even-length and not also valid base64
    // of a shorter payload (which would be the JSON form).
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0) {
      const b64 = Buffer.from(raw, "base64");
      if (b64.toString("base64") === raw) return b64;
    }
    if (/^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0 && raw.length >= 2) return Buffer.from(raw, "hex");
    return Buffer.alloc(0);
  }
  return Buffer.alloc(0);
}

/**
 * Bidder: seal one bid as a reader-bound note that opens at the quote round reveal time.
 * Spends devnet SOL (create fee + rent), so it needs confirm: true.
 */
export async function submitBid({
  quoteRound,
  fields,
  baseDir,
  createAgentNote,
  payer,
  gateConfig = null,
  rpcUrl = null,
  confirm = false,
  nowUnix = Math.floor(Date.now() / 1000),
  readable = null,
} = {}) {
  assertQuoteRound(quoteRound);
  assertDevnetRpc(rpcUrl);
  if (confirm !== true) throw invalid("submit spends devnet SOL and cannot be undone; pass confirm: true", "CONFIRM_REQUIRED");
  if (typeof createAgentNote !== "function") throw invalid("createAgentNote (official SDK) is required");
  const bidder = walletOf(payer);
  if (!bidder) throw invalid("payer keypair is required (MEMODUE_KEYPAIR)");
  if (bidder === quoteRound.requester) {
    throw invalid("the requester wallet cannot bid in its own sealed quote round", "REQUESTER_BLOCKED");
  }
  const timing = checkBidTiming(quoteRound, nowUnix);
  if (!timing.ok) throw invalid(timing.reason, timing.code);
  const envelope = buildEnvelope({ quoteRound, bidder, fields });
  const warnings = [];

  const created = await createAgentNote({
    text: envelope.text,
    unlockAt: quoteRound.revealAt,
    readable: readable || quoteRound.rules.readable,
    reader: quoteRound.requester,
    payer,
    gateConfig,
    ...(rpcUrl ? { rpcUrl } : {}),
  });
  if (!created?.account) throw invalid("createAgentNote did not return an account");
  if (!created.link) throw invalid(`note ${created.account} was created but no link came back; it cannot be opened`, "NO_LINK");
  let linkFile;
  try {
    linkFile = await saveLink(baseDir, quoteRound, created.account, created.link);
  } catch (err) {
    throw invalid(`note ${created.account} was created but its link could not be saved: ${redactError(err).message}`, "LINK_SAVE_FAILED");
  }
  const receipt = buildReceipt({ quoteRound, created, bidder, bytes: envelope.bytes, nowUnix });
  receipt.warnings.push(...warnings);
  const receiptFile = await saveReceipt(baseDir, quoteRound, receipt);
  await saveQuoteRound(baseDir, quoteRound);
  return publicResult({ ok: true, receipt, receiptFile, linkFile, network: "solana-devnet" });
}

/** Requester: file a bidder's receipt and link after checking they belong together. */
export async function addBid({ quoteRound, receipt, link, baseDir } = {}) {
  assertQuoteRound(quoteRound);
  assertReceipt(receipt, quoteRound);
  if (receipt.bidder === quoteRound.requester) {
    throw invalid("the requester wallet cannot bid in its own sealed quote round", "REQUESTER_BLOCKED");
  }
  const meta = linkMeta(link);
  if (!meta.hasKey) throw invalid("link has no key fragment");
  if (meta.account !== receipt.account) throw invalid("link points at a different note than the receipt", "LINK_ACCOUNT_MISMATCH");
  if (meta.reader !== quoteRound.requester) throw invalid("link is not bound to the requester wallet", "LINK_NOT_BOUND_TO_REQUESTER");
  const linkFile = await saveLink(baseDir, quoteRound, receipt.account, link).catch((e) => {
    if (e.code === "EEXIST") throw invalid(`bid ${receipt.account} is already filed`, "ALREADY_FILED");
    throw e;
  });
  const receiptFile = await saveReceipt(baseDir, quoteRound, receipt);
  await saveQuoteRound(baseDir, quoteRound);
  return publicResult({ ok: true, account: receipt.account, receiptFile, linkFile });
}

async function loadLinkInfo(baseDir, quoteRound, account) {
  try {
    return linkMeta(await readLinkFor(baseDir, quoteRound, account));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/** Check every filed bid against the chain. Spends nothing. */
export async function verifyAll({ quoteRound, baseDir, noteStatus, getTransaction = null, gateConfig = null, rpcUrl = null } = {}) {
  assertQuoteRound(quoteRound);
  assertDevnetRpc(rpcUrl);
  if (typeof noteStatus !== "function") throw invalid("noteStatus (official SDK) is required");
  const receipts = await listReceipts(baseDir, quoteRound);
  const entries = [];
  for (const receipt of receipts) {
    if (receipt.quoteRoundId !== quoteRound.quoteRoundId) continue;
    const linkInfo = await loadLinkInfo(baseDir, quoteRound, receipt.account);
    let verify;
    try {
      const status = await noteStatus({ account: receipt.account, gateConfig, ...(rpcUrl ? { rpcUrl } : {}) });
      let tx = null;
      if (getTransaction && receipt.createSignature) tx = await getTransaction(receipt.createSignature);
      verify = judgeBid({ quoteRound, receipt, status, tx, linkInfo });
      if (getTransaction && receipt.createSignature && !tx) {
        verify.problems.push({ code: "TX_NOT_FOUND", reason: "create transaction was not found on chain" });
        verify.fatal.push("TX_NOT_FOUND");
        verify.ok = false;
      }
      if (!linkInfo) {
        verify.problems.push({ code: "LINK_MISSING", reason: "no link filed for this bid" });
        verify.fatal.push("LINK_MISSING");
        verify.ok = false;
      }
    } catch (err) {
      verify = {
        ok: false,
        fatal: ["CHECK_ERROR"],
        problems: [{ code: "CHECK_ERROR", reason: redactError(err).message }],
        bidder: receipt.bidder ?? null,
        bidderVerified: false,
        createdUnix: receipt.submittedUnix ?? null,
        txChecked: false,
        status: null,
      };
    }
    entries.push({ account: receipt.account, receipt, verify });
  }
  const dupes = applyDuplicateRule(quoteRound, entries);
  for (const e of entries) {
    const d = dupes.get(e.account);
    e.counted = e.verify.ok && !(d && !d.counted);
    e.skipReason = !e.verify.ok ? `failed checks: ${e.verify.fatal.join(", ")}` : d && !d.counted ? d.reason : null;
  }
  return entries;
}

/** list: bids on file with their chain checks. No spend, no keys needed. */
export async function listBids(args) {
  const entries = await verifyAll(args);
  return publicResult({
    ok: true,
    quoteRoundId: args.quoteRound.quoteRoundId,
    count: entries.length,
    bids: entries.map((e) => ({
      account: e.account,
      bidder: e.verify.bidder,
      bidderVerified: e.verify.bidderVerified,
      createdUnix: e.verify.createdUnix,
      phase: e.verify.status?.phase ?? null,
      unlockUnix: e.verify.status?.unlockUnix ?? null,
      ok: e.verify.ok,
      counted: e.counted,
      problems: e.verify.problems,
      skipReason: e.skipReason,
    })),
  });
}

/**
 * Early-open probe: ask the official read for one bid before the reveal time.
 * It must come back not ok, with nothing paid. Used to demonstrate that a bid cannot be opened early.
 */
export async function probeEarlyOpen({ quoteRound, baseDir, readNote, readerKeypair, gateConfig = null, rpcUrl = null, nowUnix = Math.floor(Date.now() / 1000) } = {}) {
  assertQuoteRound(quoteRound);
  if (nowUnix >= quoteRound.revealAtUnix) throw invalid("reveal time has passed; this is not an early probe");
  const receipts = await listReceipts(baseDir, quoteRound);
  if (receipts.length === 0) throw invalid("no bids on file");
  const receipt = receipts[0];
  const link = await readLinkFor(baseDir, quoteRound, receipt.account);
  const result = await readNote({ link, gateConfig, readerKeypair, ...(rpcUrl ? { rpcUrl } : {}) });
  return publicResult({
    ok: true,
    account: receipt.account,
    opened: Boolean(result?.ok),
    phase: result?.phase ?? null,
    reason: result?.reason ?? null,
    unlockUnix: result?.unlockUnix ?? null,
    secondsToReveal: quoteRound.revealAtUnix - nowUnix,
  });
}

/**
 * Requester: open every counted bid after the reveal time. Each read pays the read fee,
 * so it needs confirm: true. Bids that fail chain checks, and duplicates, are not read.
 */
export async function openBids({
  quoteRound,
  baseDir,
  noteStatus,
  readNote,
  getTransaction = null,
  readerKeypair,
  gateConfig = null,
  rpcUrl = null,
  confirm = false,
  claimRent = false,
  nowUnix = Math.floor(Date.now() / 1000),
} = {}) {
  assertQuoteRound(quoteRound);
  assertDevnetRpc(rpcUrl);
  if (typeof readNote !== "function") throw invalid("readNote (official SDK) is required");
  if (nowUnix < quoteRound.revealAtUnix) {
    return publicResult({
      ok: false,
      phase: "waiting",
      reason: "reveal time has not arrived; nothing was read and nothing was paid",
      revealAtUnix: quoteRound.revealAtUnix,
      secondsToGo: quoteRound.revealAtUnix - nowUnix,
    });
  }
  if (confirm !== true) throw invalid("open pays the read fee for each bid; pass confirm: true", "CONFIRM_REQUIRED");
  const reader = walletOf(readerKeypair);
  if (reader !== quoteRound.requester) {
    throw invalid("the reader keypair (MEMODUE_READER_KEYPAIR) is not the requester wallet; reads would be refused", "NEEDS_READER_WALLET");
  }
  const entries = await verifyAll({ quoteRound, baseDir, noteStatus, getTransaction, gateConfig, rpcUrl });
  // If every check failed to run (RPC down, a broken wrapper), nothing was learned. Do not write
  // opened.json: that would end the quote round with zero bids and no retry. Nothing was paid yet.
  if (entries.length > 0 && entries.every((e) => e.verify?.fatal?.includes("CHECK_ERROR"))) {
    return publicResult({
      ok: false,
      code: "CHECK_FAILED",
      phase: "check-failed",
      reason: "every bid failed to be checked against the chain, so nothing was read, nothing was paid and opened.json was not written. Fix the RPC or SDK and run open again.",
      quoteRoundId: quoteRound.quoteRoundId,
      checked: entries.length,
    });
  }
  const out = [];
  for (const e of entries) {
    const row = { account: e.account, verify: e.verify, counted: e.counted, skipReason: e.skipReason, read: null };
    if (e.counted) {
      try {
        const link = await readLinkFor(baseDir, quoteRound, e.account);
        const r = await readNote({ link, gateConfig, readerKeypair, claimRent, ...(rpcUrl ? { rpcUrl } : {}) });
        row.read = {
          ok: Boolean(r?.ok),
          phase: r?.phase ?? (r?.ok ? "readable" : "error"),
          reason: r?.reason ? redactError({ message: r.reason }).message : null,
          plaintext: r?.ok ? r.plaintext : null,
          costLamports: r?.gate?.costLamports ?? null,
          signatures: r?.gate?.signatures ?? null,
        };
      } catch (err) {
        row.read = { ok: false, phase: "error", reason: redactError(err).message, plaintext: null };
      }
    }
    out.push(row);
  }
  const opened = { version: 1, quoteRoundId: quoteRound.quoteRoundId, openedUnix: nowUnix, entries: out };
  const file = await saveOpened(baseDir, quoteRound, opened);
  return publicResult({
    ok: true,
    quoteRoundId: quoteRound.quoteRoundId,
    openedFile: file,
    summary: out.map((r) => ({ account: r.account, counted: r.counted, opened: Boolean(r.read?.ok), phase: r.read?.phase ?? null, skipReason: r.skipReason, reason: r.read?.reason ?? null })),
  });
}

/** tally / rank: from the saved opened.json. Offline. */
export async function tally({ quoteRound, baseDir } = {}) {
  assertQuoteRound(quoteRound);
  const opened = await loadOpened(baseDir, quoteRound);
  if (!opened) throw invalid("nothing opened yet; run open after the reveal time", "NOT_OPENED");
  const entries = opened.entries.map((e) => ({ account: e.account, verify: e.verify, read: e.read }));
  return publicResult(rankBids({ quoteRound, entries }));
}
