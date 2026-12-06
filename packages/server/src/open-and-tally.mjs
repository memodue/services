/**
 * Production hook for AUTO_REVEAL. Loads official SDK and keypairs only when
 * called (never at process start unless the scheduler is enabled and a tick runs).
 * Logs never include note links or key material.
 */
import { makeGetTransaction, openBids, tally } from "../../bid-box/src/box.mjs";
import { loadConfig } from "../../bid-box/src/config.mjs";
import { loadOfficialSdk } from "../../bid-box/src/sdk-loader.mjs";
import { redactError } from "../../bid-box/src/redact.mjs";

export async function defaultOpenAndTally(quoteRound, { baseDir, env = process.env, rpcUrl = null, loadSdk = loadOfficialSdk, nowUnix = null } = {}) {
  const config = loadConfig(env);
  const loaded = await loadSdk();
  try {
    const readerPath = config.readerKeypairPath || config.keypairPath;
    if (!readerPath) {
      const err = new Error("AUTO_REVEAL needs MEMODUE_READER_KEYPAIR or MEMODUE_KEYPAIR as a keypair file path");
      err.code = "needs-wallet";
      throw err;
    }
    const readerKeypair = loaded.sdk.loadKeypair(readerPath);
    const gateConfig = await loaded.sdk.loadAgentGateConfig();
    const rpc = rpcUrl || config.rpcUrl || null;
    // Same wiring as the CLI and MCP: noteStatus takes ({ account, gateConfig, rpcUrl }) and the
    // create transaction comes from an RPC connection through makeGetTransaction.
    const { connection } = await loaded.connectAgentRpc({ ...(rpc ? { rpcUrl: rpc } : {}) });
    const opened = await openBids({
      quoteRound,
      baseDir,
      noteStatus: loaded.sdk.noteStatus,
      readNote: loaded.sdk.readNote,
      getTransaction: makeGetTransaction(connection),
      readerKeypair,
      gateConfig,
      rpcUrl: rpc,
      confirm: true,
      ...(nowUnix != null ? { nowUnix } : {}),
    });
    if (!opened?.ok) {
      const err = new Error(opened?.reason || "auto-reveal open did not complete");
      err.code = opened?.code || "OPEN_FAILED";
      throw err;
    }
    const ranked = await tally({ quoteRound, baseDir });
    return { opened: { ok: opened.ok, quoteRoundId: opened.quoteRoundId, summary: opened.summary }, tally: ranked };
  } finally {
    try {
      loaded.sdk.closeAgentRpc?.();
    } catch {
      // ignore
    }
  }
}

export function redactOpenError(err) {
  return redactError(err);
}
