/**
 * Hosted delivery of a sealed bid to the requester's host (gap 1A).
 *
 * A bidder sends their receipt and their secret link to the host that holds the quote round.
 * The host runs the same checks as `add-bid`, plus two more, then files the bid and answers
 * `delivery.state: "filed"` for THAT bidder's account only:
 *
 *   1. A signature from the bidder's own wallet over a fixed message that includes a hash of
 *      the link. This stops a third party from squatting on someone else's note account.
 *   2. A chain check (free, read-only, no key, no spend): the note exists, is reader-bound to
 *      the requester, unlocks at the reveal, and the create transaction was paid by the
 *      bidder named in the receipt.
 *
 * "filed" means: stored on this host and passed those checks. It does not mean the bid will be
 * opened, counted or win. Devnet only. Never logs, returns or echoes a link or `#k=` fragment.
 */
import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import { assertQuoteRound, assertReceipt, invalid, judgeBid, linkMeta, requireWallet, sha256Hex } from "./core.mjs";
import { publicResult, redactError } from "./redact.mjs";
import { quoteRoundDir, listReceipts, loadOpened, readLinkFor, saveLink, saveReceipt } from "./store.mjs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

export const DELIVER_DOMAIN = "memodue-bidbox-deliver:v1";
export const MAX_LINK_CHARS = 2048;
export const DEFAULT_MAX_BIDS = 200;
export const DEFAULT_MAX_PER_BIDDER = 5;
export const DEFAULT_MAX_PER_CLIENT = 10;
export const DEFAULT_MAX_CONCURRENT_CHECKS = 4;
/** The MemoDue devnet program that owns every note and runs the create instruction. */
export const MEMODUE_PROGRAM_ID = "AQXQkQQ9ot5habVHuM9gtGnqL8kpud1ufavgwxZkDExE";
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const VERIFY_UNAVAILABLE_MESSAGE = "the chain check is unavailable right now; nothing was filed. Try again later.";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const TX_SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,100}$/;
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function base58Encode(bytes) {
  const input = Buffer.from(bytes);
  let n = 0n;
  for (const b of input) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of input) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export function base58Decode(text) {
  const s = String(text ?? "");
  if (!s || /[^1-9A-HJ-NP-Za-km-z]/.test(s)) throw invalid("not base58", "INVALID_ARGUMENT");
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt(ALPHABET.indexOf(ch));
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

/** The exact text the bidder signs. It names the link only by its sha256, never by value. */
export function deliveryMessage({ quoteRoundId, account, bidder, link }) {
  return `${DELIVER_DOMAIN}\n${quoteRoundId}\n${account}\n${bidder}\n${sha256Hex(String(link).trim())}`;
}

/** Sign a delivery message with a Solana secret key (64 bytes, or a 32-byte seed). Returns base58. */
export function signDelivery({ secretKey, message }) {
  const raw = Buffer.from(secretKey);
  if (raw.length !== 64 && raw.length !== 32) throw invalid("secret key must be 32 or 64 bytes", "INVALID_ARGUMENT");
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw.subarray(0, 32)]), format: "der", type: "pkcs8" });
  return base58Encode(edSign(null, Buffer.from(message, "utf8"), key));
}

/** Wallet address (base58) that a Solana secret key belongs to. */
export function walletFromSecretKey(secretKey) {
  const raw = Buffer.from(secretKey);
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw.subarray(0, 32)]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(key).export({ format: "der", type: "spki" });
  return base58Encode(spki.subarray(spki.length - 32));
}

export function verifyDeliverySignature({ bidder, message, signature }) {
  try {
    if (typeof signature !== "string" || !SIG_PATTERN.test(signature)) return false;
    const pub = base58Decode(bidder);
    const sig = base58Decode(signature);
    if (pub.length !== 32 || sig.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, pub]), format: "der", type: "spki" });
    return edVerify(null, Buffer.from(message, "utf8"), key, sig);
  } catch {
    return false;
  }
}

/**
 * Does this transaction really create the note, paid for by the bidder?
 * A MemoDue create is one transaction with two instructions: a System createAccount that funds
 * the new note account (owner = the MemoDue program) from the creator, and the MemoDue "begin"
 * instruction whose first two accounts are the note (a signer) and the creator (a signer).
 * Requiring both stops someone listing a rival's public note account in an unrelated transaction
 * of their own. Fails closed: anything missing is a problem. Returns a list of problem codes.
 */
/**
 * The program that owns a note. FACT: the official noteStatus (vendored agent/sdk.mjs around
 * lines 334-339) returns `{ programId: raw.owner, ... }`, not a top-level `owner`. We still
 * accept `owner` as an alias, so a status object that only names the owner still works.
 */
export function noteProgramId(obj) {
  if (!obj || typeof obj !== "object") return null;
  const id = obj.programId ?? obj.owner ?? null;
  return typeof id === "string" && id ? id : null;
}

export function createTxProblems({ tx, account, bidder, programId = MEMODUE_PROGRAM_ID }) {
  const problems = [];
  const ixs = Array.isArray(tx?.instructions) ? tx.instructions : [];
  const owner = base58Decode(programId);
  const system = ixs.find((ix) =>
    ix.programId === SYSTEM_PROGRAM_ID &&
    ix.accounts?.[0] === bidder &&
    ix.accounts?.[1] === account &&
    Buffer.isBuffer(ix.data) &&
    ix.data.length === 52 &&
    ix.data.readUInt32LE(0) === 0 &&
    ix.data.subarray(20, 52).equals(owner));
  if (!system) problems.push("NOT_CREATE_TX");
  const begin = ixs.find((ix) => ix.programId === programId && ix.accounts?.[0] === account && ix.accounts?.[1] === bidder);
  if (!begin) problems.push("NOT_MEMODUE_CREATE");
  return problems;
}

/**
 * Chain check for one delivered bid. noteStatus and getTransaction are the free read-only calls
 * the official tools already expose. No key is used and nothing is spent.
 * On top of the add-bid checks (judgeBid) the host requires: the note is owned by the MemoDue
 * program, the receipt names that program, the note's recorded creator (if noteStatus shows one)
 * is the bidder, the transaction contains the real create instructions for this note and bidder,
 * and the chain gave a block time.
 */
export function makeChainVerifier({ noteStatus, getTransaction, gateConfig = null, rpcUrl = null, programId = MEMODUE_PROGRAM_ID } = {}) {
  if (typeof noteStatus !== "function" || typeof getTransaction !== "function") {
    throw invalid("noteStatus and getTransaction are required for the chain check", "VERIFY_UNAVAILABLE");
  }
  return async ({ quoteRound, receipt, linkInfo }) => {
    const status = await noteStatus({ account: receipt.account, gateConfig, ...(rpcUrl ? { rpcUrl } : {}) });
    const tx = receipt.createSignature ? await getTransaction(receipt.createSignature) : null;
    const verify = judgeBid({ quoteRound, receipt, status, tx, linkInfo });
    const add = (code, reason) => {
      verify.problems.push({ code, reason });
      verify.fatal.push(code);
      verify.ok = false;
    };
    if (!tx) add("TX_NOT_FOUND", "create transaction was not found on chain");
    if (tx && tx.blockTime == null) add("NO_BLOCK_TIME", "chain did not return a block time for the create transaction");
    if (noteProgramId(receipt) !== programId) add("PROGRAM_MISMATCH", "receipt does not name the MemoDue program");
    if (status?.exists !== false && noteProgramId(status) !== programId) add("PROGRAM_MISMATCH", "the note account is not owned by the MemoDue program");
    const creator = status?.creator ?? status?.creatorWallet ?? null;
    if (creator && creator !== receipt.bidder) add("CREATOR_MISMATCH", "the note's recorded creator is not the bidder");
    if (tx) {
      for (const code of createTxProblems({ tx, account: receipt.account, bidder: tx.feePayer, programId })) {
        add(code, "the transaction is not the MemoDue create for this note paid by the bidder");
      }
    }
    return verify;
  };
}

function cleanReceipt(receipt, verify, nowUnix) {
  const text = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : null);
  const num = (v) => (Number.isFinite(v) ? v : null);
  if (typeof receipt.createSignature !== "string" || !TX_SIG_PATTERN.test(receipt.createSignature)) {
    throw invalid("receipt.createSignature is required to deliver a bid");
  }
  const signatures = Array.isArray(receipt.signatures)
    ? receipt.signatures.filter((s) => typeof s === "string" && TX_SIG_PATTERN.test(s)).slice(0, 8)
    : [receipt.createSignature];
  return {
    version: 1,
    kind: "bid-box-receipt",
    network: "solana-devnet",
    quoteRoundId: receipt.quoteRoundId,
    account: receipt.account,
    bidder: receipt.bidder,
    programId: text(receipt.programId, 64),
    unlockUnix: num(receipt.unlockUnix),
    expiryUnix: num(receipt.expiryUnix),
    unlockMatchesReveal: receipt.unlockMatchesReveal === true,
    createSignature: receipt.createSignature,
    signatures,
    // The host trusts the chain's block time over the bidder's own claim.
    submittedUnix: verify?.createdUnix ?? num(receipt.submittedUnix),
    receivedUnix: nowUnix,
    delivered: true,
    warnings: [],
  };
}

function deliveryOk({ quoteRound, receipt, replay, nowUnix, receivedUnix = nowUnix }) {
  return publicResult({
    ok: true,
    quoteRoundId: quoteRound.quoteRoundId,
    account: receipt.account,
    delivery: {
      state: "filed",
      idempotentReplay: replay,
      filedUnix: receivedUnix,
      filedAt: new Date(receivedUnix * 1000).toISOString(),
      checked: { bidderSignature: true, chain: true },
      meaning: "stored on this host and passed the add-bid and chain checks. It is not a promise the bid will be opened, counted or win.",
    },
    nowUnix,
    now: new Date(nowUnix * 1000).toISOString(),
  });
}

const locks = new Map();

/**
 * Per-quote-round in-process mutex. The host is a single instance on one disk, so this is enough to
 * make "check the cap, write, recount" one step. It does not protect two processes sharing a disk.
 */
export async function withQuoteRoundLock(quoteRoundId, fn) {
  const prev = locks.get(quoteRoundId) ?? Promise.resolve();
  let release;
  const mine = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => mine);
  locks.set(quoteRoundId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(quoteRoundId) === tail) locks.delete(quoteRoundId);
  }
}

/**
 * Global limit on concurrent chain checks (each one makes RPC calls). Up to `max` run at once,
 * up to `queue` more wait, and anything beyond that is refused with BUSY.
 */
export function createConcurrencyGate({ max = DEFAULT_MAX_CONCURRENT_CHECKS, queue = max * 4 } = {}) {
  let running = 0;
  const waiting = [];
  const gate = {
    stats: () => ({ running, waiting: waiting.length, max, peak }),
    async run(fn) {
      if (running >= max) {
        if (waiting.length >= queue) throw invalid("the host is busy checking other bids; try again in a few seconds", "BUSY");
        await new Promise((resolve) => waiting.push(resolve));
      } else {
        running += 1;
      }
      peak = Math.max(peak, running);
      try {
        return await fn();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else running -= 1;
      }
    },
  };
  let peak = 0;
  return gate;
}

async function readState(baseDir, quoteRound, account) {
  let existing = null;
  try {
    existing = await readLinkFor(baseDir, quoteRound, account);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return { existing, receipts: await listReceipts(baseDir, quoteRound) };
}

function assertOpenForDelivery({ quoteRound, nowUnix }) {
  if (nowUnix >= quoteRound.revealAtUnix) {
    throw invalid("the reveal time has passed; new bids cannot be filed", "DELIVERY_CLOSED");
  }
}

/**
 * File one delivered bid. Order: cheap checks, signature, then under the quote round lock the closed,
 * replay and cap checks; then the chain check (limited by the concurrency gate); then under the
 * lock again every check is repeated, the files are written atomically and the count is re-read.
 * Throws an error with a stable `code` on any refusal; nothing is written unless every check passed.
 *
 * Caps: maxBids per quote round, maxPerBidder per wallet (rebids count), and per-client counts
 * (client = { key, max, counts: Map }) kept in memory only; no IP is written to disk.
 */
export async function fileDelivery({
  quoteRound,
  receipt,
  link,
  signature,
  baseDir,
  verifyChain = null,
  maxBids = DEFAULT_MAX_BIDS,
  maxPerBidder = DEFAULT_MAX_PER_BIDDER,
  client = null,
  checkGate = null,
  log = null,
  nowUnix = Math.floor(Date.now() / 1000),
} = {}) {
  assertQuoteRound(quoteRound);
  if (!receipt || typeof receipt !== "object") throw invalid("receipt is required");
  assertReceipt(receipt, quoteRound);
  if (typeof link !== "string" || !link.trim() || link.length > MAX_LINK_CHARS) {
    throw invalid(`link is required and must be at most ${MAX_LINK_CHARS} characters`);
  }
  const trimmed = link.trim();
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid("link is not a URL");
  }
  if (url.protocol !== "https:") throw invalid("link must be an https URL");
  const bidder = requireWallet("receipt.bidder", receipt.bidder);
  if (bidder === quoteRound.requester) {
    throw invalid("the requester wallet cannot bid in its own sealed quote round", "REQUESTER_BLOCKED");
  }
  if (typeof receipt.createSignature !== "string" || !TX_SIG_PATTERN.test(receipt.createSignature)) {
    throw invalid("receipt.createSignature is required to deliver a bid");
  }
  const meta = linkMeta(trimmed);
  if (!meta.hasKey) throw invalid("link has no key fragment");
  if (meta.account !== receipt.account) throw invalid("link points at a different note than the receipt", "LINK_ACCOUNT_MISMATCH");
  if (meta.reader !== quoteRound.requester) throw invalid("link is not bound to the requester wallet", "LINK_NOT_BOUND_TO_REQUESTER");

  const message = deliveryMessage({ quoteRoundId: quoteRound.quoteRoundId, account: receipt.account, bidder, link: trimmed });
  if (!verifyDeliverySignature({ bidder, message, signature })) {
    throw invalid("the delivery signature does not match the bidder wallet in the receipt", "BAD_SIGNATURE");
  }

  const clientKey = client?.key ? `${quoteRound.quoteRoundId}|${client.key}` : null;

  /** Checks shared by the early pass and the final pass. Returns an acknowledgement for a replay. */
  const guard = async () => {
    if (await loadOpened(baseDir, quoteRound)) {
      throw invalid("this sealed quote round has already been opened; new bids cannot be filed", "DELIVERY_CLOSED");
    }
    const state = await readState(baseDir, quoteRound, receipt.account);
    let linkAlreadyStored = false;
    if (state.existing != null) {
      const stored = state.receipts.find((r) => r.account === receipt.account);
      const sameLink = sha256Hex(state.existing) === sha256Hex(trimmed);
      // Replay: the same bidder sending the same link again just gets the same acknowledgement.
      if (sameLink && stored?.bidder === bidder) {
        return { replay: deliveryOk({ quoteRound, receipt, replay: true, nowUnix, receivedUnix: stored.receivedUnix ?? nowUnix }) };
      }
      // A link was stored but the receipt write never finished: let the same sender complete it.
      if (!(sameLink && !stored)) throw invalid(`bid ${receipt.account} is already filed`, "ALREADY_FILED");
      linkAlreadyStored = true;
    }
    assertOpenForDelivery({ quoteRound, nowUnix });
    if (!linkAlreadyStored) {
      if (state.receipts.length >= maxBids) throw invalid(`this sealed quote round already holds the most bids it accepts (${maxBids})`, "QUOTE_ROUND_FULL");
      if (maxPerBidder > 0 && state.receipts.filter((r) => r.bidder === bidder).length >= maxPerBidder) {
        throw invalid(`this wallet has already filed ${maxPerBidder} bids here, the most it can`, "BIDDER_LIMIT");
      }
      if (clientKey && client.max > 0 && (client.counts.get(clientKey) ?? 0) >= client.max) {
        throw invalid("too many bids have been filed from this connection for this sealed quote round", "CLIENT_LIMIT");
      }
    }
    return { linkAlreadyStored };
  };

  const early = await withQuoteRoundLock(quoteRound.quoteRoundId, guard);
  if (early.replay) return early.replay;

  if (typeof verifyChain !== "function") {
    throw invalid(VERIFY_UNAVAILABLE_MESSAGE, "VERIFY_UNAVAILABLE");
  }
  let verify;
  try {
    const run = () => verifyChain({ quoteRound, receipt, linkInfo: meta });
    verify = await (checkGate ? checkGate.run(run) : run());
  } catch (err) {
    if (err?.code === "BUSY") throw err;
    // The detail (an SDK path, an RPC URL) stays in the server log, not in the response.
    log?.error?.(`chain check failed for ${quoteRound.quoteRoundId}: ${redactError(err).message}`);
    throw invalid(VERIFY_UNAVAILABLE_MESSAGE, "VERIFY_UNAVAILABLE");
  }
  if (!verify?.ok || !verify.bidderVerified || verify.bidder !== bidder) {
    const codes = (verify?.fatal?.length ? verify.fatal : ["BIDDER_NOT_VERIFIED"]).join(", ");
    throw invalid(`the bid failed the chain check: ${codes}`, "INVALID_BID");
  }

  const clean = cleanReceipt(receipt, verify, nowUnix);
  return withQuoteRoundLock(quoteRound.quoteRoundId, async () => {
    const again = await guard();
    if (again.replay) return again.replay;
    let wroteLink = false;
    if (!again.linkAlreadyStored) {
      try {
        await saveLink(baseDir, quoteRound, clean.account, trimmed);
        wroteLink = true;
      } catch (err) {
        if (err.code === "EEXIST") throw invalid(`bid ${receipt.account} is already filed`, "ALREADY_FILED");
        throw err;
      }
    }
    try {
      await saveReceipt(baseDir, quoteRound, clean);
    } catch (err) {
      if (wroteLink) await rm(join(quoteRoundDir(baseDir, quoteRound), "links", `${clean.account}.link`), { force: true });
      throw err;
    }
    // Recount: if anything ever let the cap be passed, undo this bid rather than keep it.
    const total = (await listReceipts(baseDir, quoteRound)).length;
    if (total > maxBids) {
      await rm(join(quoteRoundDir(baseDir, quoteRound), "receipts", `${clean.account}.json`), { force: true });
      await rm(join(quoteRoundDir(baseDir, quoteRound), "links", `${clean.account}.link`), { force: true });
      throw invalid(`this sealed quote round already holds the most bids it accepts (${maxBids})`, "QUOTE_ROUND_FULL");
    }
    if (clientKey) {
      client.counts.set(clientKey, (client.counts.get(clientKey) ?? 0) + 1);
      if (client.counts.size > 10_000) client.counts.delete(client.counts.keys().next().value);
    }
    return deliveryOk({ quoteRound, receipt: clean, replay: false, nowUnix });
  });
}
