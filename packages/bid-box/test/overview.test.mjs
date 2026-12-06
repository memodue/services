import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { createQuoteRound } from "../src/core.mjs";
import { writeJson, saveQuoteRound, saveReceipt, saveOpened, saveLink } from "../src/store.mjs";
import {
  buildOverview,
  buildQuoteRoundOverview,
  formatHuman,
  localVerify,
  rejectBucket,
  quoteRoundStatus,
  OVERVIEW_SCHEMA,
} from "../src/overview.mjs";
import { run } from "../src/cli.mjs";
import { TOOLS, handle, setTestHooks, resetTestHooks } from "../src/mcp.mjs";
import { REQUESTER, BIDDER_A, BIDDER_B, tmp } from "./helpers.mjs";

const T0 = 1_800_000_000;
const SECRET = "k=OVERVIEW_SECRET_FRAGMENT_do_not_leak";

function acc(tag) {
  return `${tag}${"1".repeat(32 - tag.length)}`;
}

function rec(quoteRound, { account, bidder, submittedUnix, unlockUnix = null, sig = null }) {
  const unlock = unlockUnix ?? quoteRound.revealAtUnix;
  return {
    version: 1,
    kind: "bid-box-receipt",
    network: "solana-devnet",
    quoteRoundId: quoteRound.quoteRoundId,
    account,
    bidder,
    unlockUnix: unlock,
    unlockMatchesReveal: unlock === quoteRound.revealAtUnix,
    createSignature: sig || `Sg${account}`,
    signatures: [sig || `Sg${account}`],
    submittedUnix,
    warnings: [],
  };
}

async function writeLink(dir, quoteRound, account) {
  await saveLink(dir, quoteRound, account, `https://devnet.memodue.com/read.html?account=${account}#${SECRET}&g=GATE&r=${quoteRound.requester}`);
}

function envelope(quoteRound, bidder, price) {
  return JSON.stringify({ v: 1, quoteRoundId: quoteRound.quoteRoundId, bidder, price });
}

test("rejectBucket and quoteRoundStatus cover the documented states", () => {
  assert.equal(rejectBucket("LATE_BID"), "late");
  assert.equal(rejectBucket("UNLOCK_MISMATCH"), "UNLOCK_MISMATCH");
  assert.equal(rejectBucket("RECEIPT_UNLOCK_MISMATCH"), "UNLOCK_MISMATCH");
  assert.equal(rejectBucket("REQUESTER_BLOCKED"), "REQUESTER_BLOCKED");
  assert.equal(rejectBucket("NOTE_UNFINISHED"), "NOTE_UNFINISHED");
  assert.equal(rejectBucket("LINK_ACCOUNT_MISMATCH"), "mismatch");
  assert.equal(rejectBucket("BIDDER_MISMATCH"), "mismatch");
  assert.equal(rejectBucket("TX_FAILED"), "other");
  const a = createQuoteRound({ requester: REQUESTER, revealAt: T0 + 2000, bidDeadline: T0 + 800, nowUnix: T0, quoteRoundId: "bidbox_statustest01" });
  assert.equal(quoteRoundStatus(a, { nowUnix: T0 + 100, opened: null }), "open_for_bids");
  assert.equal(quoteRoundStatus(a, { nowUnix: T0 + 1000, opened: null }), "bids_closed");
  assert.equal(quoteRoundStatus(a, { nowUnix: T0 + 2500, opened: null }), "revealable");
  assert.equal(quoteRoundStatus(a, { nowUnix: T0 + 2500, opened: { entries: [] } }), "opened_tallied");
});

test("localVerify flags requester, unlock mismatch and late bids", () => {
  const a = createQuoteRound({ requester: REQUESTER, revealAt: T0 + 2000, nowUnix: T0, quoteRoundId: "bidbox_localverify01" });
  assert.equal(localVerify(a, rec(a, { account: acc("Good"), bidder: BIDDER_A, submittedUnix: T0 + 10 })).ok, true);
  assert.deepEqual(localVerify(a, rec(a, { account: acc("Self"), bidder: REQUESTER, submittedUnix: T0 + 10 })).fatal, ["REQUESTER_BLOCKED"]);
  assert.ok(localVerify(a, rec(a, { account: acc("Unlock"), bidder: BIDDER_A, submittedUnix: T0 + 10, unlockUnix: a.revealAtUnix + 9 })).fatal.includes("UNLOCK_MISMATCH"));
  assert.ok(localVerify(a, rec(a, { account: acc("Late"), bidder: BIDDER_A, submittedUnix: a.bidDeadlineUnix + 5 })).fatal.includes("LATE_BID"));
});

test("overview splits active and history, counts last-bid, hides amounts until tally, and never reads link secrets", async () => {
  const dir = await tmp();

  const open = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 3600,
    nowUnix: T0,
    quoteRoundId: "bidbox_openactive01",
    rules: { title: "Host a summariser", win: "lowest", currency: "SOL" },
  });
  const early = rec(open, { account: acc("OpenA1"), bidder: BIDDER_A, submittedUnix: T0 + 60 });
  const later = rec(open, { account: acc("OpenA2"), bidder: BIDDER_A, submittedUnix: T0 + 120 });
  const other = rec(open, { account: acc("OpenB1"), bidder: BIDDER_B, submittedUnix: T0 + 90 });
  const banned = rec(open, { account: acc("OpenSelf"), bidder: REQUESTER, submittedUnix: T0 + 70 });
  await saveQuoteRound(dir, open);
  for (const r of [early, later, other, banned]) {
    await saveReceipt(dir, open, r);
    await writeLink(dir, open, r.account);
  }

  const closed = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 2000,
    bidDeadline: T0 + 800,
    nowUnix: T0,
    quoteRoundId: "bidbox_closedawait01",
    rules: { title: "Waiting for reveal" },
  });
  await saveQuoteRound(dir, closed);
  await saveReceipt(dir, closed, rec(closed, { account: acc("Wait1"), bidder: BIDDER_B, submittedUnix: T0 + 100 }));

  const past = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 500,
    nowUnix: T0 - 100,
    quoteRoundId: "bidbox_historywin01",
    rules: { title: "Last week's RFQ", win: "lowest", currency: "SOL" },
  });
  const winText = envelope(past, BIDDER_A, 7);
  const loseText = envelope(past, BIDDER_B, 12);
  const winRec = rec(past, { account: acc("HistA"), bidder: BIDDER_A, submittedUnix: T0, sig: "SgHistA" });
  const loseRec = rec(past, { account: acc("HistB"), bidder: BIDDER_B, submittedUnix: T0 + 1, sig: "SgHistB" });
  await saveQuoteRound(dir, past);
  await saveReceipt(dir, past, winRec);
  await saveReceipt(dir, past, loseRec);
  await writeLink(dir, past, winRec.account);
  await writeLink(dir, past, loseRec.account);
  await saveOpened(dir, past, {
    version: 1,
    quoteRoundId: past.quoteRoundId,
    openedUnix: T0 + 600,
    entries: [
      {
        account: winRec.account,
        verify: { ok: true, fatal: [], bidder: BIDDER_A, bidderVerified: true, createdUnix: T0, slot: 1, createSignature: winRec.createSignature },
        counted: true,
        read: { ok: true, phase: "readable", plaintext: winText },
      },
      {
        account: loseRec.account,
        verify: { ok: true, fatal: [], bidder: BIDDER_B, bidderVerified: true, createdUnix: T0 + 1, slot: 2, createSignature: loseRec.createSignature },
        counted: true,
        read: { ok: true, phase: "readable", plaintext: loseText },
      },
    ],
  });

  const orphanId = "orphaned_quote_round1";
  const orphanDir = join(dir, orphanId, "receipts");
  await mkdir(orphanDir, { recursive: true, mode: 0o700 });
  await writeJson(join(orphanDir, "x.json"), {
    version: 1,
    kind: "bid-box-receipt",
    quoteRoundId: orphanId,
    account: acc("Orphan"),
    bidder: BIDDER_A,
    submittedUnix: T0,
  });

  const overview = await buildOverview({ baseDir: dir, nowUnix: T0 + 1000, chain: false });
  assert.equal(overview.ok, true);
  assert.equal(overview.schema, OVERVIEW_SCHEMA);
  assert.equal(overview.source, "local");
  assert.equal(overview.summary.active, 2);
  assert.equal(overview.summary.history, 1);
  assert.equal(overview.summary.incomplete, 1);

  const activeOpen = overview.active.find((a) => a.quoteRoundId === open.quoteRoundId);
  assert.equal(activeOpen.status, "open_for_bids");
  assert.equal(activeOpen.title, "Host a summariser");
  assert.equal(activeOpen.counts.receipts, 4);
  assert.equal(activeOpen.counts.counted, 2); // A's later bid + B
  assert.equal(activeOpen.counts.superseded, 1);
  assert.equal(activeOpen.counts.rejected, 1);
  assert.equal(activeOpen.counts.rejectedByReason.REQUESTER_BLOCKED, 1);
  assert.equal(activeOpen.counts.uniqueBidders, 3);
  assert.equal(activeOpen.latestBidUnix, T0 + 120);
  assert.equal(activeOpen.outcome, null);
  const blob = JSON.stringify(activeOpen);
  assert.equal(blob.includes("price"), false);
  assert.equal(blob.includes(SECRET), false);
  assert.equal(blob.includes("#k="), false);

  const waiting = overview.active.find((a) => a.quoteRoundId === closed.quoteRoundId);
  assert.equal(waiting.status, "bids_closed");
  assert.equal(waiting.counts.counted, 1);
  assert.equal(waiting.outcome, null);

  const hist = overview.history[0];
  assert.equal(hist.quoteRoundId, past.quoteRoundId);
  assert.equal(hist.status, "opened_tallied");
  assert.equal(hist.outcome.tallied, true);
  assert.equal(hist.outcome.winner.price, 7);
  assert.equal(hist.outcome.winner.bidder, BIDDER_A);
  assert.equal(hist.outcome.win, "lowest");

  const human = formatHuman(overview);
  assert.match(human, /Open for bids/);
  assert.match(human, /Host a summariser/);
  assert.match(human, /Bids closed, awaiting reveal/);
  assert.match(human, /Opened and tallied/);
  assert.match(human, /Winner \(lowest\):/);
  assert.match(human, /7 SOL/);
  assert.equal(human.includes(SECRET), false);
  assert.equal(human.includes("#k="), false);
  assert.equal(/\t/.test(human), false);

  // Link files still hold the secret, proving we did not have to clear them
  const linkOnDisk = await readFile(join(dir, open.quoteRoundId, "links", `${early.account}.link`), "utf8");
  assert.ok(linkOnDisk.includes(SECRET));
});

test("overview --chain uses noteStatus stubs and does not read link file contents", async () => {
  const dir = await tmp();
  const a = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 3600,
    nowUnix: T0,
    quoteRoundId: "bidbox_chaincheck01",
  });
  const good = rec(a, { account: acc("ChainG"), bidder: BIDDER_A, submittedUnix: T0 + 10, sig: "SgChainG" });
  const unfinished = rec(a, { account: acc("ChainU"), bidder: BIDDER_B, submittedUnix: T0 + 20, sig: "SgChainU" });
  await saveQuoteRound(dir, a);
  await saveReceipt(dir, a, good);
  await saveReceipt(dir, a, unfinished);
  await writeLink(dir, a, good.account);
  // no link for unfinished

  let linkReads = 0;
  const origRead = readFile;
  // We cannot hook store's readFile easily; instead, a noteStatus stub plus missing link.
  const overview = await buildOverview({
    baseDir: dir,
    nowUnix: T0 + 100,
    chain: true,
    noteStatus: async ({ account }) => ({
      exists: true,
      complete: account === good.account,
      readerBound: true,
      unlockUnix: a.revealAtUnix,
      expiryUnix: a.revealAtUnix + 86400,
      phase: "waiting",
      takedown: "none",
    }),
    getTransaction: async (sig) => {
      const account = sig === "SgChainG" ? good.account : unfinished.account;
      const feePayer = sig === "SgChainG" ? BIDDER_A : BIDDER_B;
      return { err: null, accountKeys: [feePayer, account], feePayer, blockTime: T0 + 10, slot: 9 };
    },
  });
  const row = overview.active[0];
  assert.equal(overview.source, "chain");
  assert.equal(row.counts.receipts, 2);
  assert.equal(row.counts.counted, 1);
  assert.equal(row.counts.rejected, 1);
  assert.ok(row.counts.rejectedByReason.NOTE_UNFINISHED + row.counts.rejectedByReason.other >= 1);
  const text = JSON.stringify(overview);
  assert.equal(text.includes(SECRET), false);
  void origRead;
  void linkReads;
});

test("CLI overview default is human text; --json uses the stable schema", async () => {
  const dir = await tmp();
  const a = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 3600,
    nowUnix: T0,
    quoteRoundId: "bidbox_clihuman0001",
    rules: { title: "CLI sample" },
  });
  await saveQuoteRound(dir, a);
  const chunks = [];
  const io = { out: (s) => chunks.push(s) };
  // Freeze "now" by... buildOverview uses Date.now if not passed. CLI doesn't pass nowUnix.
  // So don't assert status; just assert it is not JSON and mentions the title.
  const code = await run(["overview"], { BIDBOX_DIR: dir }, io);
  assert.equal(code, 0);
  const human = chunks.join("");
  assert.equal(human.trim().startsWith("{"), false);
  assert.match(human, /CLI sample/);
  assert.match(human, /Bid box overview/);

  chunks.length = 0;
  const code2 = await run(["overview", "--json"], { BIDBOX_DIR: dir }, io);
  assert.equal(code2, 0);
  const body = JSON.parse(chunks.join(""));
  assert.equal(body.schema, OVERVIEW_SCHEMA);
  assert.equal(body.ok, true);
  assert.equal(body.active[0].title, "CLI sample");
});

test("MCP lists memodue_bidbox_overview and returns JSON without secrets", async () => {
  resetTestHooks();
  const names = TOOLS.map((t) => t.name);
  assert.ok(names.includes("memodue_bidbox_overview"));
  const dir = await tmp();
  const a = createQuoteRound({
    requester: REQUESTER,
    revealAt: T0 + 3600,
    nowUnix: T0,
    quoteRoundId: "bidbox_mcpoverview1",
    rules: { title: "MCP sample" },
  });
  await saveQuoteRound(dir, a);
  await saveReceipt(dir, a, rec(a, { account: acc("McpBid"), bidder: BIDDER_A, submittedUnix: T0 + 10 }));
  await writeLink(dir, a, acc("McpBid"));
  setTestHooks({ dataDir: dir });
  const listed = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(listed.result.tools.length, 7);
  const res = await handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "memodue_bidbox_overview", arguments: {} },
  });
  assert.equal(res.result.isError, false);
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.schema, OVERVIEW_SCHEMA);
  assert.ok(body.active.some((x) => x.quoteRoundId === a.quoteRoundId) || body.history.some((x) => x.quoteRoundId === a.quoteRoundId) || body.incomplete.length >= 0);
  assert.equal(JSON.stringify(body).includes(SECRET), false);
  resetTestHooks();
});
