/**
 * Mobile-first bid-box overview HTML, adapted from packages/bid-box/examples/overview.html.
 * Renders live JSON from buildOverview. Amounts appear only after a tally.
 */
import { formatHuman, formatRelative, formatSydney, shortWallet } from "../../bid-box/src/overview.mjs";

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function badgeClass(status) {
  if (status === "open_for_bids" || status === "revealable") return "open";
  if (status === "opened_tallied") return "hist";
  return "wait";
}

function barHeight(kind) {
  if (kind === "counted") return 28;
  if (kind === "superseded") return 18;
  return 14;
}

const TIMELINE_H = 36;

function timeline(activity, first, last) {
  if (!activity || !activity.length) return "";
  const times = activity.map((a) => a.unix).filter((t) => t != null);
  if (!times.length) return "";
  const start = first ?? Math.min(...times);
  const end = last ?? Math.max(...times, start + 1);
  const span = Math.max(end - start, 1);
  const bars = activity
    .map((a) => {
      if (a.unix == null) return "";
      const x = Math.min(100, Math.max(0, ((a.unix - start) / span) * 100));
      const h = barHeight(a.kind);
      const y = TIMELINE_H - h;
      return `<rect class="bar ${esc(a.kind)}" x="${x.toFixed(1)}%" y="${y}" width="6" height="${h}" transform="translate(-3,0)" />`;
    })
    .join("");
  return `<div class="timeline" aria-hidden="true"><svg width="100%" height="${TIMELINE_H}" focusable="false">${bars}</svg></div>
    <div class="legend"><span><i class="dot counted"></i>counted</span><span><i class="dot superseded"></i>superseded</span><span><i class="dot rejected"></i>rejected</span></div>`;
}

function card(a, history, now) {
  const c = a.counts || {};
  const whenDeadline =
    a.secondsToDeadline != null
      ? `Deadline ${formatRelative(a.secondsToDeadline)} (${formatSydney(a.bidDeadlineUnix)})`
      : a.bidDeadlineUnix
        ? `Deadline passed (${formatSydney(a.bidDeadlineUnix)})`
        : "";
  const whenReveal =
    a.secondsToReveal != null
      ? `Reveal ${formatRelative(a.secondsToReveal)} (${formatSydney(a.revealAtUnix)})`
      : a.revealAtUnix
        ? `Reveal was ${formatSydney(a.revealAtUnix)}`
        : "";
  const latest =
    a.latestBidUnix != null
      ? a.latestBidUnix <= now
        ? formatRelative(now - a.latestBidUnix, { past: true })
        : formatSydney(a.latestBidUnix)
      : "none";
  const rejectBits = Object.entries(c.rejectedByReason || {})
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  let outcome = "";
  if (history && a.outcome?.winner) {
    const w = a.outcome.winner;
    const price = w.price != null ? ` at ${esc(w.price)}${w.currency ? ` ${esc(w.currency)}` : ""}` : "";
    outcome = `<div class="winner">Winner (${esc(a.outcome.win)}): ${esc(shortWallet(w.bidder) || w.account)}${price}${a.outcome.tie ? " (tie)" : ""}</div>`;
  }
  const opened =
    history && a.outcome?.openedUnix
      ? `<div class="row muted">Opened ${esc(formatSydney(a.outcome.openedUnix))}</div>`
      : "";
  const tEnd = history ? a.outcome?.openedUnix || a.revealAtUnix : a.bidDeadlineUnix;
  return `<article class="card">
    <span class="badge ${badgeClass(a.status)}">${esc(a.statusLabel || a.status)}</span>
    <div class="title">${esc(a.title || a.quoteRoundId)}</div>
    <div class="id">${esc(a.quoteRoundId)}</div>
    ${opened}
    ${!history && whenDeadline ? `<div class="row">${esc(whenDeadline)}</div>` : ""}
    ${!history && whenReveal ? `<div class="row">${esc(whenReveal)}</div>` : ""}
    <div class="counts">
      <span class="stat"><b>${c.counted ?? 0}</b> counted</span>
      <span class="stat"><b>${c.receipts ?? 0}</b> filed</span>
      <span class="stat"><b>${c.uniqueBidders ?? 0}</b> wallets</span>
    </div>
    <div class="row muted">${c.superseded ? `${c.superseded} superseded · ` : ""}${c.rejected ? `${c.rejected} rejected${rejectBits ? ` (${esc(rejectBits)})` : ""} · ` : ""}Latest bid ${esc(latest)}</div>
    ${history ? outcome : timeline(a.bidActivity, a.firstBidUnix, tEnd)}
  </article>`;
}

export const OVERVIEW_CSS = `
:root { --bg:#f4f1ea; --card:#fffdf8; --ink:#1c1914; --muted:#5c564c; --line:#e4ddd0; --open:#0f7a4a; --open-bg:#e4f6ec; --wait:#9a6400; --wait-bg:#fff3d6; --hist:#3d4a66; --hist-bg:#e8edf6; --reject:#9b2c2c; --banner:#3d4a66; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif; }
.phone { width:400px; max-width:100%; margin:0 auto; padding:16px 16px 28px; }
.banner { background:var(--banner); color:#fff; font-weight:700; font-size:13px; letter-spacing:.04em; text-transform:uppercase; text-align:center; padding:8px 10px; border-radius:8px; margin-bottom:14px; }
h1 { font-size:22px; margin:0 0 4px; }
.meta { color:var(--muted); font-size:13px; margin:0 0 16px; }
h2 { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); margin:18px 0 8px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px 14px 14px; margin:0 0 10px; }
.badge { display:inline-block; font-size:12px; font-weight:600; padding:2px 8px; border-radius:999px; }
.badge.open { background:var(--open-bg); color:var(--open); }
.badge.wait { background:var(--wait-bg); color:var(--wait); }
.badge.hist { background:var(--hist-bg); color:var(--hist); }
.title { font-size:18px; font-weight:650; margin:6px 0 2px; }
.id { font-size:12px; color:var(--muted); word-break:break-all; }
.row { margin:6px 0 0; font-size:15px; }
.muted { color:var(--muted); font-size:13px; }
.counts { margin-top:8px; }
.stat { display:inline-block; margin:0 12px 0 0; font-size:14px; }
.stat b { font-size:18px; }
.timeline { margin-top:10px; height:36px; position:relative; border-bottom:1px solid var(--line); }
.timeline svg { display:block; width:100%; height:36px; overflow:visible; }
.bar.counted { fill:var(--open); }
.bar.superseded { fill:#c4a35a; }
.bar.rejected { fill:var(--reject); }
.legend { font-size:11px; color:var(--muted); margin-top:4px; }
.legend span { margin-right:10px; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:4px; vertical-align:middle; }
.dot.counted { background:var(--open); }
.dot.superseded { background:#c4a35a; }
.dot.rejected { background:var(--reject); }
.winner { margin-top:8px; background:var(--hist-bg); border-radius:8px; padding:8px 10px; }
.empty { color:var(--muted); font-size:14px; }
footer { margin-top:16px; font-size:11px; color:var(--muted); }
`;

export function renderOverviewPage(overview) {
  const now = overview.generatedUnix ?? Math.floor(Date.now() / 1000);
  const src = overview.source === "chain" ? "chain-verified" : "local receipts";
  const sum = overview.summary || {};
  const active = (overview.active || []).map((a) => card(a, false, now)).join("") || '<p class="empty">None.</p>';
  const history = (overview.history || []).map((a) => card(a, true, now)).join("") || '<p class="empty">None.</p>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Bid box overview</title>
  <style>${OVERVIEW_CSS}</style>
</head>
<body>
  <div class="phone">
    <div class="banner">Protected requester view — not public</div>
    <h1>Bid box overview</h1>
    <p class="meta">${esc(formatSydney(now))} · ${esc(src)}<br>
    ${sum.active ?? 0} active · ${sum.history ?? 0} past · devnet only</p>
    <h2>Active</h2>
    ${active}
    <h2>History</h2>
    ${history}
    <footer>Schema ${esc(overview.schema || "")}. Amounts are shown only after a tally. This page is behind OVERVIEW_TOKEN because it lists titles and wallets.</footer>
  </div>
</body>
</html>`;
}

export { formatHuman };
