/**
 * Build the Slack DM body for a sealed MemoDue note.
 * The secret link appears once, as a labeled "Read this note" link to the
 * official human read page. Never log the link or the #k= fragment.
 */
export const HUMAN_READ_ORIGIN = "https://devnet.memodue.com";
export const HUMAN_READ_PATH = "/read.html";
export const OFFICIAL_READ_HOSTS = Object.freeze(["devnet.memodue.com"]);
export const DISPLAY_TIME_ZONE = "Australia/Sydney";
export const DOCUMENTED_READ_FEE =
  "0.01 devnet SOL at time of writing, paid by the reader's wallet";

export function isOfficialReadHost(hostname) {
  return OFFICIAL_READ_HOSTS.includes(String(hostname || "").toLowerCase());
}

/**
 * Rewrite an official SDK/agent link (usually /index.html on the agent host)
 * to the canonical human read page, keeping ?account= and the #k=&g= fragment.
 * Unofficial hosts are left unchanged so a key is never moved onto a new host.
 */
export function toHumanReadLink(link) {
  if (link == null) return null;
  const raw = String(link).trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    const err = new Error("INVALID_ARGUMENT: note link is not a valid URL");
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
  if (!isOfficialReadHost(url.hostname)) return raw;
  return `${HUMAN_READ_ORIGIN}${HUMAN_READ_PATH}${url.search}${url.hash}`;
}

export function slackReadLink(link, label = "Read this note") {
  const href = toHumanReadLink(link);
  if (!href) return null;
  return `<${href}|${label}>`;
}

export function countKeyFragments(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  const matches = text.match(/#k=[A-Za-z0-9_-]/gi);
  return matches ? matches.length : 0;
}

function unitPhrase(amount, one, many) {
  return `${amount} ${amount === 1 ? one : many}`;
}

export function formatRelativeTime(fromUnix, nowUnix) {
  if (!Number.isFinite(Number(fromUnix)) || !Number.isFinite(Number(nowUnix))) return null;
  const delta = Math.trunc(Number(fromUnix) - Number(nowUnix));
  const abs = Math.abs(delta);
  let label;
  if (abs < 60) label = unitPhrase(abs, "sec", "sec");
  else if (abs < 3600) label = unitPhrase(Math.round(abs / 60), "min", "min");
  else if (abs < 86400) label = unitPhrase(Math.round(abs / 3600), "hour", "hours");
  else label = unitPhrase(Math.round(abs / 86400), "day", "days");
  if (abs === 0 || label.startsWith("0 ")) return "now";
  return delta >= 0 ? `in ${label}` : `${label} ago`;
}

export function formatLocalTime(unix, timeZone = DISPLAY_TIME_ZONE) {
  if (!Number.isFinite(Number(unix))) return null;
  const formatted = new Intl.DateTimeFormat("en-AU", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(new Date(Number(unix) * 1000));
  return `${formatted.replace(/\u202f/g, " ")} (${timeZone})`;
}

export function isoUtc(unix) {
  if (!Number.isFinite(Number(unix))) return null;
  return new Date(Number(unix) * 1000).toISOString();
}

export function resolveUnix(unix, isoOrUnix) {
  if (unix != null && Number.isFinite(Number(unix))) return Number(unix);
  if (isoOrUnix == null) return null;
  if (typeof isoOrUnix === "number" && Number.isFinite(isoOrUnix)) {
    return isoOrUnix > 1e12 ? Math.floor(isoOrUnix / 1000) : isoOrUnix;
  }
  const ms = Date.parse(String(isoOrUnix));
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

function boundLine(readerBound, readerWallet) {
  if (readerBound) {
    const wallet = typeof readerWallet === "string" && readerWallet.trim() ? ` ${readerWallet.trim()}` : "";
    return `This note is bound to one wallet${wallet ? ` (${wallet})` : ""}. It is designed to open only for that wallet, and only after the unlock time.`;
  }
  return "This note is not bound to a wallet. Anyone who has the link is designed to be able to open it after unlock.";
}

function detailsLines({
  unlockUnix,
  expiryUnix,
  note,
  readerBound,
  readerWallet,
  nowUnix,
  timeZone,
  senderLabel,
}) {
  const lines = [];
  if (unlockUnix != null) {
    const local = formatLocalTime(unlockUnix, timeZone);
    const relative = formatRelativeTime(unlockUnix, nowUnix);
    const utc = isoUtc(unlockUnix);
    const when = [local, relative ? `(${relative})` : null].filter(Boolean).join(" ");
    lines.push(`Unlocks ${when}.`);
    if (utc) lines.push(`UTC: ${utc}`);
  }
  if (expiryUnix != null) {
    const local = formatLocalTime(expiryUnix, timeZone);
    const utc = isoUtc(expiryUnix);
    const relative = formatRelativeTime(expiryUnix, nowUnix);
    lines.push(
      `Readable until ${local}${relative ? ` (${relative})` : ""}${utc ? `. UTC: ${utc}` : ""}`,
    );
  }
  if (note) lines.push(String(note));
  lines.push(`Opening it costs ${DOCUMENTED_READ_FEE}.`);
  lines.push(boundLine(readerBound, readerWallet));
  const sender = typeof senderLabel === "string" && senderLabel.trim() ? senderLabel.trim() : "the sender";
  lines.push(`Sent by an automated tool on behalf of ${sender}.`);
  lines.push(
    "Agents: after unlock, open this same link with the official CLI (`node agent/cli.mjs read --link-file <file>`) or the MCP/SDK tool `memodue_read_note`. Do not log the link or its key fragment.",
  );
  return lines;
}

/**
 * Slack text + Block Kit payload. The secret fragment is in the labeled
 * "Read this note" link only, never also pasted as a raw second URL.
 */
export function formatDmPayload({
  unlockAt = null,
  unlockUnix = null,
  expiryAt = null,
  expiryUnix = null,
  link = null,
  note = null,
  readerBound = false,
  readerWallet = null,
  nowUnix = Math.floor(Date.now() / 1000),
  timeZone = DISPLAY_TIME_ZONE,
  senderLabel = null,
} = {}) {
  const readLink = toHumanReadLink(link);
  const labeled = readLink ? slackReadLink(readLink) : null;
  const details = detailsLines({
    unlockUnix: resolveUnix(unlockUnix, unlockAt),
    expiryUnix: resolveUnix(expiryUnix, expiryAt),
    note,
    readerBound: Boolean(readerBound),
    readerWallet,
    nowUnix,
    timeZone,
    senderLabel,
  });
  const text = ["A MemoDue note is ready.", labeled, ...details].filter(Boolean).join("\n");
  const blocks = [
    {
      type: "header",
      text: { type: "plain_text", text: "A MemoDue note is ready", emoji: true },
    },
    ...(labeled
      ? [
          {
            type: "section",
            text: { type: "mrkdwn", text: labeled },
          },
        ]
      : []),
    {
      type: "section",
      text: { type: "mrkdwn", text: details.join("\n") },
    },
  ];
  return { text, blocks, readLink: readLink || null };
}

export function formatDmText(args = {}) {
  return formatDmPayload(args).text;
}
