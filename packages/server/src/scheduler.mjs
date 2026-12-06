/**
 * Optional in-process auto-reveal. Runs open+tally only when AUTO_REVEAL=true
 * (default false), because opening pays MemoDue read fees. Idempotent: skips
 * quote rounds that already have opened.json, and holds an in-memory lock per id.
 * Logs never include note links or key material.
 */
import { quoteRoundStatus } from "../../bid-box/src/overview.mjs";
import { listQuoteRoundIds, loadQuoteRoundFile, loadOpened } from "../../bid-box/src/store.mjs";
import { redactError } from "../../slack-slash-command/src/redact.mjs";

export function createScheduler({
  enabled = false,
  intervalMs = 30_000,
  bidboxDir,
  nowUnix = () => Math.floor(Date.now() / 1000),
  openAndTally,
  log = { info() {}, error() {} },
  listIds = listQuoteRoundIds,
  loadQuoteRound = loadQuoteRoundFile,
  loadOpenedFn = loadOpened,
} = {}) {
  const inflight = new Set();
  let timer = null;

  async function tick() {
    if (!enabled) return { skipped: true, reason: "AUTO_REVEAL off", ran: [] };
    if (typeof openAndTally !== "function") {
      return { skipped: true, reason: "no openAndTally", ran: [] };
    }
    const ids = await listIds(bidboxDir);
    const ran = [];
    const errors = [];
    for (const quoteRoundId of ids) {
      let quoteRound = null;
      try {
        quoteRound = await loadQuoteRound(bidboxDir, quoteRoundId);
      } catch {
        continue;
      }
      if (!quoteRound) continue;
      let opened = null;
      try {
        opened = await loadOpenedFn(bidboxDir, quoteRound);
      } catch {
        opened = null;
      }
      const now = nowUnix();
      const status = quoteRoundStatus(quoteRound, { nowUnix: now, opened });
      if (status !== "revealable") continue;
      if (inflight.has(quoteRoundId)) continue;
      inflight.add(quoteRoundId);
      try {
        await openAndTally(quoteRound);
        ran.push(quoteRoundId);
        log.info(`auto-reveal finished for ${quoteRoundId}`);
      } catch (err) {
        const e = redactError(err);
        errors.push({ quoteRoundId, error: e.message });
        log.error(`auto-reveal failed for ${quoteRoundId}: ${e.message}`);
      } finally {
        inflight.delete(quoteRoundId);
      }
    }
    return { skipped: false, ran, errors };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => log.error(redactError(err).message));
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { tick, start, stop, enabled };
}
