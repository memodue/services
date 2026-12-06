/**
 * The public face of a quote round (gap 2A): an explicit allow-list, not a strip.
 * It never includes receipts, links, bid counts, amounts, contacts, file paths or `dataDir`.
 * The `quoteRound` member is the same shape as `quote-round.json`, so a bidder can save it as-is.
 */
import { assertQuoteRound, quoteRoundMode } from "./core.mjs";
import { STATUS_LABELS, quoteRoundStatus } from "./overview.mjs";
import { listQuoteRoundIds, loadQuoteRoundFile, loadOpened } from "./store.mjs";

export const QUOTE_ROUND_SCHEMA = "bidbox-quote-round.v1";

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj?.[k] !== undefined) out[k] = obj[k];
  return out;
}

/** The fields of quote-round.json that are safe and needed to bid. */
export function publicQuoteRound(quoteRound) {
  assertQuoteRound(quoteRound);
  return {
    ...pick(quoteRound, ["version", "quoteRoundId", "network", "requester", "revealAtUnix", "revealAt", "firstBidUnix", "bidDeadlineUnix", "bidDeadline", "createdUnix", "capsSource"]),
    rules: {
      mode: quoteRoundMode(quoteRound),
      ...pick(quoteRound.rules ?? {}, ["win", "priceField", "currency", "title", "onDuplicate", "maxBidBytes", "readable"]),
    },
    caps: pick(quoteRound.caps ?? {}, ["maxUnlockAfterCreateSecs", "minLockAfterCreateSecs", "minGraceAfterUnlockSecs", "maxExpiryAfterUnlockSecs"]),
  };
}

export function publicQuoteRoundView(quoteRound, { nowUnix = Math.floor(Date.now() / 1000), opened = null } = {}) {
  const pub = publicQuoteRound(quoteRound);
  const status = quoteRoundStatus(quoteRound, { nowUnix, opened });
  const acceptingBids = status === "open_for_bids";
  const iso = (u) => new Date(u * 1000).toISOString();
  return {
    ok: true,
    schema: QUOTE_ROUND_SCHEMA,
    mode: pub.rules.mode,
    status,
    statusLabel: STATUS_LABELS[status],
    acceptingBids,
    secondsToDeadline: nowUnix < quoteRound.bidDeadlineUnix ? quoteRound.bidDeadlineUnix - nowUnix : null,
    secondsToReveal: nowUnix < quoteRound.revealAtUnix ? quoteRound.revealAtUnix - nowUnix : null,
    quoteRound: pub,
    links: {
      self: `/bidbox/${quoteRound.quoteRoundId}/quote-round.json`,
      deliver: `/bidbox/${quoteRound.quoteRoundId}/bids`,
    },
    resultsVisibility: "requester",
    nowUnix,
    now: iso(nowUnix),
  };
}

/**
 * Read-only: the public view of one quote round in `dir`, or null if it is missing, unreadable or the
 * id is not valid. It is exactly what GET /bidbox/:id/quote-round.json serves. It reads quote-round.json
 * and checks only whether opened.json exists; it never reads receipts, links or bid text.
 */
export async function getPublicQuoteRound(dir, quoteRoundId, { nowUnix = Math.floor(Date.now() / 1000) } = {}) {
  let quoteRound;
  try {
    quoteRound = await loadQuoteRoundFile(dir, quoteRoundId);
  } catch {
    return null;
  }
  let opened = null;
  try {
    opened = await loadOpened(dir, quoteRound);
  } catch {
    opened = null;
  }
  return publicQuoteRoundView(quoteRound, { nowUnix, opened: opened ? {} : null });
}

/**
 * Read-only: the public view of every readable quote round in `dir`, newest reveal first. Same
 * projection as getPublicQuoteRound. Folders that are not quote rounds are skipped.
 */
export async function listPublicQuoteRounds(dir, { nowUnix = Math.floor(Date.now() / 1000) } = {}) {
  const out = [];
  for (const id of await listQuoteRoundIds(dir)) {
    const view = await getPublicQuoteRound(dir, id, { nowUnix });
    if (view) out.push(view);
  }
  return out.sort((a, b) => b.quoteRound.revealAtUnix - a.quoteRound.revealAtUnix || (a.quoteRound.quoteRoundId < b.quoteRound.quoteRoundId ? -1 : 1));
}
