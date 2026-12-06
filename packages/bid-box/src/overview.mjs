/**
 * Read-only overview of every quote round under BIDBOX_DIR.
 * Devnet only. Never reads link files, never prints amounts before a tally,
 * never spends. Default source is local receipts + opened.json.
 */
import { assertQuoteRound, applyDuplicateRule, invalid, judgeBid, rankBids } from "./core.mjs";
import { assertDevnetRpc } from "./config.mjs";
import { publicResult, redactError } from "./redact.mjs";
import {
  listQuoteRoundIds,
  listReceiptsById,
  loadQuoteRoundFile,
  loadOpened,
  linkExists,
} from "./store.mjs";

export const OVERVIEW_SCHEMA = "bidbox-overview.v1";
export const TZ = "Australia/Sydney";

export const STATUS_LABELS = Object.freeze({
  bidding_not_yet_open: "Bidding not open yet",
  open_for_bids: "Open for bids",
  bids_closed: "Bids closed, awaiting reveal",
  revealable: "Revealable",
  opened_tallied: "Opened and tallied",
  incomplete: "Incomplete (no round file)",
});

const REASON_BUCKET = Object.freeze({
  LATE_BID: "late",
  UNLOCK_MISMATCH: "UNLOCK_MISMATCH",
  RECEIPT_UNLOCK_MISMATCH: "UNLOCK_MISMATCH",
  REQUESTER_BLOCKED: "REQUESTER_BLOCKED",
  NOTE_UNFINISHED: "NOTE_UNFINISHED",
});

export function rejectBucket(code) {
  if (REASON_BUCKET[code]) return REASON_BUCKET[code];
  if (typeof code === "string" && /MISMATCH/.test(code)) return "mismatch";
  return "other";
}

export function quoteRoundStatus(quoteRound, { nowUnix, opened }) {
  if (opened) return "opened_tallied";
  if (nowUnix < quoteRound.firstBidUnix) return "bidding_not_yet_open";
  if (nowUnix < quoteRound.bidDeadlineUnix) return "open_for_bids";
  if (nowUnix < quoteRound.revealAtUnix) return "bids_closed";
  return "revealable";
}

export function formatSydney(unix) {
  if (unix == null || !Number.isFinite(Number(unix))) return null;
  const d = new Date(Number(unix) * 1000);
  return new Intl.DateTimeFormat("en-AU", {
    timeZone: TZ,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(d);
}

export function formatRelative(seconds, { past = false } = {}) {
  const s = Math.abs(Math.floor(Number(seconds) || 0));
  let text;
  if (s < 60) text = `${s}s`;
  else if (s < 3600) text = `${Math.round(s / 60)} min`;
  else if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    text = m ? `${h} h ${m} min` : `${h} h`;
  } else {
    const d = Math.floor(s / 86400);
    const h = Math.round((s % 86400) / 3600);
    text = h ? `${d} d ${h} h` : `${d} d`;
  }
  if (past) return `${text} ago`;
  return `in ${text}`;
}

export function shortWallet(wallet) {
  if (typeof wallet !== "string" || wallet.length < 10) return wallet ?? null;
  return `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;
}

/** Classify one receipt from local fields only. No chain, no link files. */
export function localVerify(quoteRound, receipt) {
  const fatal = [];
  if (receipt.bidder && receipt.bidder === quoteRound.requester) fatal.push("REQUESTER_BLOCKED");
  if (receipt.unlockUnix != null && receipt.unlockUnix !== quoteRound.revealAtUnix) {
    fatal.push("UNLOCK_MISMATCH");
  } else if (receipt.unlockMatchesReveal === false) {
    fatal.push("UNLOCK_MISMATCH");
  }
  if (receipt.submittedUnix != null && receipt.submittedUnix > quoteRound.bidDeadlineUnix) {
    fatal.push("LATE_BID");
  }
  return {
    ok: fatal.length === 0,
    fatal,
    problems: fatal.map((code) => ({ code, reason: code })),
    bidder: receipt.bidder ?? null,
    bidderVerified: false,
    createdUnix: receipt.submittedUnix ?? null,
    slot: null,
    createSignature: receipt.createSignature ?? null,
    txChecked: false,
    status: null,
  };
}

function emptyCounts() {
  return {
    receipts: 0,
    counted: 0,
    superseded: 0,
    rejected: 0,
    rejectedByReason: {
      late: 0,
      UNLOCK_MISMATCH: 0,
      REQUESTER_BLOCKED: 0,
      NOTE_UNFINISHED: 0,
      mismatch: 0,
      other: 0,
    },
    uniqueBidders: 0,
  };
}

function summariseEntries(entries) {
  const counts = emptyCounts();
  counts.receipts = entries.length;
  const wallets = new Set();
  let latestBidUnix = null;
  const bidActivity = [];
  for (const e of entries) {
    if (e.verify?.bidder) wallets.add(e.verify.bidder);
    const t = e.verify?.createdUnix ?? e.receipt?.submittedUnix ?? null;
    if (t != null && (latestBidUnix == null || t > latestBidUnix)) latestBidUnix = t;
    let kind = "rejected";
    if (e.counted) {
      counts.counted += 1;
      kind = "counted";
    } else if (e.skipReason && String(e.skipReason).startsWith("duplicate:")) {
      counts.superseded += 1;
      kind = "superseded";
    } else {
      counts.rejected += 1;
      const codes = e.verify?.fatal?.length ? e.verify.fatal : ["other"];
      const bucket = rejectBucket(codes[0]);
      counts.rejectedByReason[bucket] = (counts.rejectedByReason[bucket] || 0) + 1;
      kind = "rejected";
    }
    bidActivity.push({ unix: t, kind });
  }
  counts.uniqueBidders = wallets.size;
  bidActivity.sort((a, b) => (a.unix ?? 0) - (b.unix ?? 0));
  return { counts, latestBidUnix, bidActivity };
}

function applyCounts(quoteRound, entries) {
  const dupes = applyDuplicateRule(quoteRound, entries);
  for (const e of entries) {
    const d = dupes.get(e.account);
    e.counted = Boolean(e.verify?.ok) && !(d && !d.counted);
    e.skipReason = !e.verify?.ok
      ? `failed checks: ${(e.verify?.fatal || []).join(", ")}`
      : d && !d.counted
        ? d.reason
        : null;
  }
  return entries;
}

function outcomeFromOpened(quoteRound, opened) {
  if (!opened?.entries) return null;
  const result = rankBids({
    quoteRound,
    entries: opened.entries.map((e) => ({
      account: e.account,
      verify: e.verify,
      read: e.read,
    })),
  });
  const w = result.winner;
  return {
    tallied: true,
    openedUnix: opened.openedUnix ?? null,
    openedAt: opened.openedUnix ? new Date(opened.openedUnix * 1000).toISOString() : null,
    win: result.win,
    tie: Boolean(result.tie),
    winner: w
      ? {
          account: w.account,
          bidder: w.bidder,
          price: w.price,
          currency: w.currency ?? quoteRound.rules?.currency ?? null,
        }
      : null,
    countedOpened: result.ranked.length,
    excluded: result.excluded.length,
  };
}

function iso(unix) {
  return unix == null ? null : new Date(unix * 1000).toISOString();
}

export function buildQuoteRoundOverview({
  quoteRound,
  receipts = [],
  opened = null,
  nowUnix,
  source = "local",
  chainEntries = null,
  quoteRoundId = null,
} = {}) {
  if (!quoteRound) {
    const counts = emptyCounts();
    counts.receipts = receipts.length;
    const latest = receipts.reduce((m, r) => Math.max(m ?? 0, r.submittedUnix ?? 0), null);
    return {
      quoteRoundId: quoteRoundId ?? receipts[0]?.quoteRoundId ?? null,
      title: null,
      requester: null,
      network: "solana-devnet",
      status: "incomplete",
      statusLabel: STATUS_LABELS.incomplete,
      firstBidUnix: null,
      firstBidAt: null,
      bidDeadlineUnix: null,
      bidDeadline: null,
      revealAtUnix: null,
      revealAt: null,
      secondsToDeadline: null,
      secondsToReveal: null,
      win: null,
      currency: null,
      counts,
      latestBidUnix: latest || null,
      latestBidAt: iso(latest || null),
      bidActivity: receipts
        .map((r) => ({ unix: r.submittedUnix ?? null, kind: "filed" }))
        .sort((a, b) => (a.unix ?? 0) - (b.unix ?? 0)),
      source,
      outcome: null,
    };
  }

  assertQuoteRound(quoteRound);
  const now = nowUnix ?? Math.floor(Date.now() / 1000);
  const status = quoteRoundStatus(quoteRound, { nowUnix: now, opened });
  let entries;
  if (chainEntries) {
    entries = chainEntries;
  } else {
    entries = receipts
      .filter((r) => !r.quoteRoundId || r.quoteRoundId === quoteRound.quoteRoundId)
      .map((receipt) => ({
        account: receipt.account,
        receipt,
        verify: localVerify(quoteRound, receipt),
      }));
    applyCounts(quoteRound, entries);
  }
  const { counts, latestBidUnix, bidActivity } = summariseEntries(entries);
  const showOutcome = status === "opened_tallied";
  return {
    quoteRoundId: quoteRound.quoteRoundId,
    title: quoteRound.rules?.title ?? null,
    requester: quoteRound.requester,
    network: quoteRound.network,
    status,
    statusLabel: STATUS_LABELS[status],
    firstBidUnix: quoteRound.firstBidUnix,
    firstBidAt: iso(quoteRound.firstBidUnix),
    bidDeadlineUnix: quoteRound.bidDeadlineUnix,
    bidDeadline: quoteRound.bidDeadline,
    revealAtUnix: quoteRound.revealAtUnix,
    revealAt: quoteRound.revealAt,
    secondsToDeadline: now < quoteRound.bidDeadlineUnix ? quoteRound.bidDeadlineUnix - now : null,
    secondsToReveal: now < quoteRound.revealAtUnix ? quoteRound.revealAtUnix - now : null,
    win: quoteRound.rules?.win ?? "lowest",
    currency: quoteRound.rules?.currency ?? null,
    counts,
    latestBidUnix,
    latestBidAt: iso(latestBidUnix),
    bidActivity,
    source,
    outcome: showOutcome ? outcomeFromOpened(quoteRound, opened) : null,
  };
}

/**
 * Chain check for overview: noteStatus + create tx only.
 * Does not read link file contents. Missing link files are flagged by existence.
 */
export async function chainEntriesFor({
  quoteRound,
  receipts,
  baseDir,
  noteStatus,
  getTransaction = null,
  gateConfig = null,
  rpcUrl = null,
} = {}) {
  assertQuoteRound(quoteRound);
  assertDevnetRpc(rpcUrl);
  if (typeof noteStatus !== "function") throw invalid("noteStatus (official SDK) is required");
  const entries = [];
  for (const receipt of receipts) {
    if (receipt.quoteRoundId && receipt.quoteRoundId !== quoteRound.quoteRoundId) continue;
    let verify;
    try {
      const status = await noteStatus({ account: receipt.account, gateConfig, ...(rpcUrl ? { rpcUrl } : {}) });
      let tx = null;
      if (getTransaction && receipt.createSignature) tx = await getTransaction(receipt.createSignature);
      verify = judgeBid({ quoteRound, receipt, status, tx, linkInfo: null });
      if (getTransaction && receipt.createSignature && !tx) {
        verify.problems.push({ code: "TX_NOT_FOUND", reason: "create transaction was not found on chain" });
        verify.fatal.push("TX_NOT_FOUND");
        verify.ok = false;
      }
      const hasLink = await linkExists(baseDir, quoteRound, receipt.account);
      if (!hasLink) {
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
  applyCounts(quoteRound, entries);
  return entries;
}

export async function buildOverview({
  baseDir,
  nowUnix = Math.floor(Date.now() / 1000),
  chain = false,
  noteStatus = null,
  getTransaction = null,
  gateConfig = null,
  rpcUrl = null,
} = {}) {
  if (!baseDir) throw invalid("BIDBOX_DIR is required");
  const source = chain ? "chain" : "local";
  const ids = await listQuoteRoundIds(baseDir);
  const active = [];
  const history = [];
  const incomplete = [];
  for (const quoteRoundId of ids) {
    let quoteRound = null;
    try {
      quoteRound = await loadQuoteRoundFile(baseDir, quoteRoundId);
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "INVALID_ARGUMENT") throw err;
    }
    const recs = await listReceiptsById(baseDir, quoteRoundId);
    const opened = quoteRound ? await loadOpened(baseDir, quoteRound) : null;
    let chainEntries = null;
    if (chain && quoteRound) {
      chainEntries = await chainEntriesFor({
        quoteRound,
        receipts: recs,
        baseDir,
        noteStatus,
        getTransaction,
        gateConfig,
        rpcUrl,
      });
    }
    const row = buildQuoteRoundOverview({
      quoteRound,
      receipts: recs,
      opened,
      nowUnix,
      source,
      chainEntries,
      quoteRoundId,
    });
    if (row.status === "opened_tallied") history.push(row);
    else if (row.status === "incomplete") incomplete.push(row);
    else active.push(row);
  }
  const sortKey = (a) => a.revealAtUnix ?? a.latestBidUnix ?? 0;
  active.sort((a, b) => sortKey(a) - sortKey(b));
  history.sort((a, b) => (b.outcome?.openedUnix ?? b.revealAtUnix ?? 0) - (a.outcome?.openedUnix ?? a.revealAtUnix ?? 0));
  return publicResult({
    ok: true,
    schema: OVERVIEW_SCHEMA,
    generatedUnix: nowUnix,
    generatedAt: iso(nowUnix),
    source,
    dataDir: baseDir,
    summary: {
      quoteRounds: ids.length,
      active: active.length,
      history: history.length,
      incomplete: incomplete.length,
    },
    active,
    history,
    incomplete,
  });
}


export function formatHuman(overview) {
  const lines = [];
  const src = overview.source === "chain" ? "chain-verified" : "local receipts";
  lines.push(`Bid box overview (${src})`);
  lines.push(`Generated ${formatSydney(overview.generatedUnix)}`);
  lines.push("");
  const sum = overview.summary || {};
  lines.push(
    `${sum.active ?? 0} active · ${sum.history ?? 0} past${sum.incomplete ? ` · ${sum.incomplete} incomplete` : ""}`,
  );

  const section = (title, rows, { history = false } = {}) => {
    lines.push("");
    lines.push(title);
    if (!rows.length) {
      lines.push("  None.");
      return;
    }
    for (const a of rows) {
      lines.push("");
      lines.push(a.statusLabel || a.status);
      if (a.title) lines.push(a.title);
      lines.push(`id ${a.quoteRoundId}`);
      if (a.requester) lines.push(`Requester ${shortWallet(a.requester)}`);
      if (!history) {
        if (a.secondsToDeadline != null) {
          lines.push(`Deadline ${formatRelative(a.secondsToDeadline)} (${formatSydney(a.bidDeadlineUnix)})`);
        } else if (a.bidDeadlineUnix) {
          lines.push(`Deadline passed (${formatSydney(a.bidDeadlineUnix)})`);
        }
        if (a.secondsToReveal != null) {
          lines.push(`Reveal ${formatRelative(a.secondsToReveal)} (${formatSydney(a.revealAtUnix)})`);
        } else if (a.revealAtUnix) {
          lines.push(`Reveal was ${formatSydney(a.revealAtUnix)}`);
        }
      } else if (a.outcome?.openedUnix) {
        lines.push(`Opened ${formatSydney(a.outcome.openedUnix)}`);
      } else if (a.revealAtUnix) {
        lines.push(`Reveal ${formatSydney(a.revealAtUnix)}`);
      }
      const c = a.counts || emptyCounts();
      const rejectBit = c.rejected ? `, ${c.rejected} rejected` : "";
      const superBit = c.superseded ? `, ${c.superseded} superseded` : "";
      lines.push(`Bids ${c.receipts} filed, ${c.counted} counted${superBit}${rejectBit}`);
      const latest =
        a.latestBidUnix != null
          ? a.latestBidUnix <= overview.generatedUnix
            ? formatRelative(overview.generatedUnix - a.latestBidUnix, { past: true })
            : formatSydney(a.latestBidUnix)
          : "none";
      lines.push(`Wallets ${c.uniqueBidders}  ·  Latest bid ${latest}`);
      if (c.rejected) {
        const bits = Object.entries(c.rejectedByReason || {})
          .filter(([, n]) => n > 0)
          .map(([k, n]) => `${k} ${n}`);
        if (bits.length) lines.push(`Rejected: ${bits.join(", ")}`);
      }
      if (history) {
        if (a.outcome?.winner) {
          const w = a.outcome.winner;
          const price = w.price != null ? ` at ${w.price}${w.currency ? ` ${w.currency}` : ""}` : "";
          const tie = a.outcome.tie ? " (tie)" : "";
          lines.push(`Winner (${a.outcome.win}): ${shortWallet(w.bidder) || w.account}${price}${tie}`);
        } else if (a.outcome?.tallied) {
          lines.push("No valid winner after tally.");
        }
      }
    }
  };

  section("ACTIVE", overview.active || []);
  section("HISTORY", overview.history || [], { history: true });
  if ((overview.incomplete || []).length) section("INCOMPLETE", overview.incomplete);
  lines.push("");
  lines.push(
    overview.source === "chain"
      ? "Source: chain checks of note accounts and create transactions. Link files were not read."
      : "Source: local receipts and opened files. Pass --chain to verify note accounts (free, no spend). Amounts are shown only after a tally.",
  );
  return lines.join("\n");
}
