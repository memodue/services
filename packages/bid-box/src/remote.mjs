/**
 * Client side of gaps 2A and 1A: fetch a public quote round from a host, and deliver a sealed bid to it.
 * The host URL comes from BIDBOX_SERVER_URL (or a CLI flag), never from a tool argument, so a
 * prompt-injected agent cannot be told to post its secret link to some other host.
 * Devnet only. A link is read from the bidder's own 0600 file, sent once over https, and never
 * printed, returned or logged.
 */
import { assertQuoteRound, invalid, requireWallet } from "./core.mjs";
import { deliveryMessage, signDelivery, walletFromSecretKey } from "./delivery.mjs";
import { publicResult, redactError, redactText } from "./redact.mjs";
import { listReceipts, loadQuoteRoundFile, readLinkFor, saveQuoteRound } from "./store.mjs";
import { QUOTE_ROUND_SCHEMA, publicQuoteRound } from "./public-view.mjs";

const MAX_RESPONSE_BYTES = 64 * 1024;
const TIMEOUT_MS = 10_000;
const QUOTE_ROUND_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** https only, no credentials, no path. Plain http is allowed for localhost tests only. */
export function normaliseServerUrl(value) {
  if (value == null || String(value).trim() === "") {
    throw invalid("no host is set. Set BIDBOX_SERVER_URL to the https address of the bid-box host.", "NO_SERVER");
  }
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw invalid("BIDBOX_SERVER_URL is not a URL", "NO_SERVER");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw invalid("the bid-box host must be an https URL", "NO_SERVER");
  }
  if (url.username || url.password) throw invalid("the host URL must not contain credentials", "NO_SERVER");
  if (/mainnet/i.test(url.hostname)) throw invalid("the host looks like a mainnet address; this package is devnet only", "MAINNET_REFUSED");
  return url.origin;
}

async function request(fetchImpl, url, init) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal, redirect: "error" });
    const text = (await res.text()).slice(0, MAX_RESPONSE_BYTES);
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch (err) {
    throw invalid(`could not reach the host: ${redactText(err?.name === "AbortError" ? "timed out" : err?.message || "network error")}`, "HOST_UNREACHABLE");
  } finally {
    clearTimeout(timer);
  }
}

function hostError(res, fallback) {
  const code = typeof res.body?.code === "string" && /^[A-Z_]{3,40}$/.test(res.body.code) ? res.body.code : "HOST_ERROR";
  const message = typeof res.body?.message === "string" ? redactText(res.body.message).slice(0, 300) : fallback;
  return invalid(message, code);
}

/**
 * Fetch a quote round from the host and save it as a local quote-round.json so submit can use it.
 * Pass expectRequester to pin the wallet: bidders seal to the requester the host names, so a
 * wrong host could otherwise point them at someone else's wallet.
 */
export async function fetchQuoteRound({ serverUrl, quoteRoundId, baseDir, expectRequester = null, fetchImpl = globalThis.fetch } = {}) {
  const origin = normaliseServerUrl(serverUrl);
  if (typeof quoteRoundId !== "string" || !QUOTE_ROUND_ID.test(quoteRoundId)) throw invalid("quoteRoundId is not valid");
  if (typeof fetchImpl !== "function") throw invalid("fetch is not available", "HOST_UNREACHABLE");
  const res = await request(fetchImpl, `${origin}/bidbox/${quoteRoundId}/quote-round.json`, { method: "GET", headers: { accept: "application/json" } });
  if (res.status !== 200 || res.body?.ok !== true) throw hostError(res, `the host answered ${res.status}`);
  if (res.body.schema !== QUOTE_ROUND_SCHEMA) throw invalid("the host did not return a bid-box sealed quote round", "HOST_ERROR");
  const quoteRound = res.body.quoteRound;
  assertQuoteRound(quoteRound);
  if (quoteRound.quoteRoundId !== quoteRoundId) throw invalid("the host returned a different sealed quote round", "HOST_ERROR");
  for (const k of ["revealAtUnix", "firstBidUnix", "bidDeadlineUnix"]) {
    if (!Number.isFinite(quoteRound[k])) throw invalid(`the host returned a sealed quote round without ${k}`, "HOST_ERROR");
  }
  if (quoteRound.bidDeadlineUnix > quoteRound.revealAtUnix) throw invalid("the host returned a sealed quote round whose deadline is after its reveal", "HOST_ERROR");
  if (expectRequester != null && requireWallet("expectRequester", expectRequester) !== quoteRound.requester) {
    throw invalid("the host names a different requester wallet than the one you expected; nothing was saved", "REQUESTER_MISMATCH");
  }
  const clean = { ...publicQuoteRound(quoteRound) };
  let existing = null;
  try {
    existing = await loadQuoteRoundFile(baseDir, quoteRoundId);
  } catch {
    existing = null;
  }
  if (existing && (existing.requester !== clean.requester || existing.revealAtUnix !== clean.revealAtUnix)) {
    throw invalid("a different sealed quote round with this id is already saved locally; nothing was changed", "QUOTE_ROUND_CONFLICT");
  }
  const file = await saveQuoteRound(baseDir, clean);
  return publicResult({
    ok: true,
    quoteRoundId,
    requester: clean.requester,
    mode: res.body.mode ?? clean.rules.mode,
    status: res.body.status,
    statusLabel: res.body.statusLabel,
    acceptingBids: res.body.acceptingBids === true,
    secondsToDeadline: res.body.secondsToDeadline ?? null,
    secondsToReveal: res.body.secondsToReveal ?? null,
    requesterPinned: expectRequester != null,
    quoteRoundFile: file,
    quoteRound: clean,
  });
}

/**
 * Deliver one of the bidder's own sealed bids to the host. Sends the receipt and the secret link
 * over https with a signature from the bidder's wallet. Needs confirm: true because it hands a
 * secret to another machine. No MemoDue spend, no new key: it signs with the existing bidder key.
 */
export async function deliverToHost({ serverUrl, quoteRound, account, baseDir, secretKey, confirm = false, fetchImpl = globalThis.fetch } = {}) {
  assertQuoteRound(quoteRound);
  if (confirm !== true) {
    throw invalid("delivery sends your sealed link to the host named by BIDBOX_SERVER_URL; pass confirm: true", "CONFIRM_REQUIRED");
  }
  const origin = normaliseServerUrl(serverUrl);
  if (!secretKey) throw invalid("set MEMODUE_KEYPAIR (path to the bidder's devnet keypair)", "needs-wallet");
  if (typeof fetchImpl !== "function") throw invalid("fetch is not available", "HOST_UNREACHABLE");
  const receipts = await listReceipts(baseDir, quoteRound);
  const receipt = receipts.find((r) => r.account === account && r.quoteRoundId === quoteRound.quoteRoundId);
  if (!receipt) throw invalid(`no receipt for ${String(account).slice(0, 44)} in this sealed quote round on this machine`, "UNKNOWN_BID");
  let link;
  try {
    link = await readLinkFor(baseDir, quoteRound, account);
  } catch (err) {
    if (err.code === "ENOENT") throw invalid("the link file for this bid is missing on this machine", "LINK_MISSING");
    throw err;
  }
  const wallet = walletFromSecretKey(secretKey);
  if (wallet !== receipt.bidder) {
    throw invalid("MEMODUE_KEYPAIR is not the wallet that paid for this bid; only that wallet can deliver it", "BIDDER_KEY_MISMATCH");
  }
  const signature = signDelivery({ secretKey, message: deliveryMessage({ quoteRoundId: quoteRound.quoteRoundId, account, bidder: wallet, link }) });
  const res = await request(fetchImpl, `${origin}/bidbox/${quoteRound.quoteRoundId}/bids`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ receipt, link, signature }),
  });
  if (res.status !== 200 || res.body?.ok !== true || res.body?.delivery?.state !== "filed") {
    throw hostError(res, `the host answered ${res.status}`);
  }
  return publicResult({
    ok: true,
    quoteRoundId: quoteRound.quoteRoundId,
    account,
    delivery: res.body.delivery,
    sentTo: origin,
  });
}

export { redactError };
