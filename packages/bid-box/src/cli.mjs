#!/usr/bin/env node
/**
 * bid-box CLI (devnet only). Prints JSON. Never prints note links, keys or keypairs.
 * Keypairs come from env paths: MEMODUE_KEYPAIR (bidder / payer), MEMODUE_READER_KEYPAIR (requester).
 */
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { loadConfig } from "./config.mjs";
import { fetchQuoteRound, deliverToHost } from "./remote.mjs";
import { createQuoteRound, assertQuoteRound, invalid, requireWallet, DOCUMENTED_CAPS } from "./core.mjs";
import { submitBid, addBid, listBids, openBids, tally, probeEarlyOpen, makeGetTransaction } from "./box.mjs";
import { readJson, writeJson, saveQuoteRound } from "./store.mjs";
import { loadOfficialSdk } from "./sdk-loader.mjs";
import { publicResult, redactError } from "./redact.mjs";
import { buildOverview, formatHuman } from "./overview.mjs";
import { readFile } from "node:fs/promises";

export const HELP = `bid-box (devnet only): sealed bids that open together at one reveal time

  quote                                   live fees and caps (no spend)
  open-quote-round --reveal-at <t> --out quote-round.json [--requester <wallet>] [--bid-deadline <t>]
               [--mode private] [--win lowest|highest] [--currency X] [--title X]
               [--readable 24h] [--max-bid-bytes N]      announce a sealed quote round (no spend)
  get-quote-round --id <quoteRoundId> --out quote-round.json [--server <https url>] [--requester <wallet>]
                                          fetch a host's public terms of a sealed quote round (free, read-only)
  submit  --quote-round quote-round.json --price N [--offer text] [--contact text] [--field k=v ...] --confirm
                                          seal one bid (spends: create fee + rent)
  deliver --quote-round quote-round.json --account <note account> [--server <https url>] --confirm
                                          send your own sealed bid to the host (signed, no spend)
  add-bid --quote-round quote-round.json --receipt r.json --link-file f
                                          the requester files a bidder's receipt and link
  list    --quote-round quote-round.json [--offline]
                                          check filed bids against the chain (no spend)
  open    --quote-round quote-round.json --confirm [--claim-rent] [--attempt-early]
                                          open all bids after the reveal (pays reads)
  tally   --quote-round quote-round.json          rank the opened bids (offline)
  overview [--json] [--chain]             read-only summary of every sealed quote round in BIDBOX_DIR
                                          (no spend; amounts only after a tally)

  <t> = ISO time, unix seconds, or +120s / +10m / +2h / +1d.
  Env: MEMODUE_KEYPAIR, MEMODUE_READER_KEYPAIR (paths), MEMODUE_RPC_URL (devnet only), BIDBOX_DIR,
  BIDBOX_SERVER_URL (https host for get-quote-round and deliver).
`;

const BOOLEAN = new Set(["confirm", "offline", "claim-rent", "attempt-early", "help", "json", "chain"]);

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  const fields = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) throw invalid(`unexpected argument ${a}`);
    const name = a.slice(2);
    if (BOOLEAN.has(name)) {
      flags[name] = true;
      continue;
    }
    const value = rest[++i];
    if (value == null) throw invalid(`--${name} needs a value`);
    if (name === "field") fields.push(value);
    else flags[name] = value;
  }
  return { cmd, flags, fields };
}

async function readQuoteRound(flags) {
  if (!flags["quote-round"]) throw invalid("--quote-round is required");
  return assertQuoteRound(await readJson(flags["quote-round"]));
}

function official() {
  return loadOfficialSdk();
}

function parseFields(flags, fields, quoteRound) {
  const out = {};
  if (flags.price != null) out[quoteRound.rules.priceField] = Number(flags.price);
  if (flags.offer != null) out.offer = String(flags.offer);
  if (flags.contact != null) out.contact = String(flags.contact);
  if (flags.currency != null) out.currency = String(flags.currency);
  for (const f of fields) {
    const idx = f.indexOf("=");
    if (idx < 1) throw invalid("--field needs key=value");
    out[f.slice(0, idx)] = f.slice(idx + 1);
  }
  return out;
}

export async function run(argv, env = process.env, io = { out: (s) => process.stdout.write(s) }) {
  const { cmd, flags, fields } = parseArgs(argv);
  if (!cmd || cmd === "help" || flags.help) {
    io.out(HELP);
    return 0;
  }
  let result;
  let loaded = null;
  try {
    const config = loadConfig(env);
    const baseDir = resolve(config.dataDir);
    const rpc = config.rpcUrl ? { rpcUrl: config.rpcUrl } : {};
    if (cmd === "quote") {
      loaded = await official();
      const q = await loaded.sdk.quote({ ...rpc });
      result = { ok: true, caps: q.caps, feeLamports: q.feeLamports, readFeeLamports: q.readFeeLamports, readRentLamports: q.readRentLamports, warning: q.warning ?? null, note: "protocol figures, not a service price" };
    } else if (cmd === "open-quote-round") {
      if (!flags["reveal-at"]) throw invalid("--reveal-at is required");
      if (!flags.out) throw invalid("--out is required");
      let requester = flags.requester;
      let caps = null;
      loaded = await official();
      if (!requester) {
        if (!config.readerKeypairPath) throw invalid("pass --requester <wallet> or set MEMODUE_READER_KEYPAIR");
        requester = loaded.sdk.loadKeypair(config.readerKeypairPath).publicKey.toBase58();
      }
      try {
        caps = (await loaded.sdk.quote({ ...rpc })).caps;
      } catch {
        caps = null;
      }
      const quoteRound = createQuoteRound({
        requester: requireWallet("requester", requester),
        revealAt: flags["reveal-at"],
        bidDeadline: flags["bid-deadline"] ?? null,
        caps: caps ? { ...DOCUMENTED_CAPS, ...caps } : null,
        rules: {
          mode: flags.mode,
          win: flags.win,
          currency: flags.currency,
          title: flags.title,
          readable: flags.readable,
          maxBidBytes: flags["max-bid-bytes"],
        },
      });
      await writeJson(flags.out, quoteRound);
      const quoteRoundStore = await saveQuoteRound(baseDir, quoteRound);
      result = { ok: true, quoteRoundFile: resolve(flags.out), quoteRoundStore, quoteRound };
    } else if (cmd === "get-quote-round") {
      if (!flags.id) throw invalid("--id is required");
      result = await fetchQuoteRound({
        serverUrl: flags.server ?? config.serverUrl,
        quoteRoundId: flags.id,
        baseDir,
        expectRequester: flags.requester ?? null,
      });
      if (flags.out) await writeJson(flags.out, result.quoteRound);
    } else if (cmd === "deliver") {
      const quoteRound = await readQuoteRound(flags);
      if (!flags.account) throw invalid("--account is required");
      if (flags.confirm !== true) throw invalid("deliver sends your sealed link to the host; pass --confirm", "CONFIRM_REQUIRED");
      loaded = await official();
      if (!config.keypairPath) throw invalid("set MEMODUE_KEYPAIR (path to the bidder's devnet keypair)", "needs-wallet");
      result = await deliverToHost({
        serverUrl: flags.server ?? config.serverUrl,
        quoteRound,
        account: flags.account,
        baseDir,
        secretKey: loaded.sdk.loadKeypair(config.keypairPath).secretKey,
        confirm: true,
      });
    } else if (cmd === "submit") {
      const quoteRound = await readQuoteRound(flags);
      if (flags.confirm !== true) throw invalid("submit spends devnet SOL and cannot be undone; pass --confirm", "CONFIRM_REQUIRED");
      loaded = await official();
      if (!config.keypairPath) throw invalid("set MEMODUE_KEYPAIR (path to the bidder's devnet keypair)");
      result = await submitBid({
        quoteRound,
        fields: parseFields(flags, fields, quoteRound),
        baseDir,
        createAgentNote: loaded.sdk.createAgentNote,
        payer: loaded.sdk.loadKeypair(config.keypairPath),
        gateConfig: await loaded.sdk.loadAgentGateConfig(),
        rpcUrl: config.rpcUrl,
        confirm: flags.confirm === true,
      });
    } else if (cmd === "add-bid") {
      const quoteRound = await readQuoteRound(flags);
      if (!flags.receipt || !flags["link-file"]) throw invalid("--receipt and --link-file are required");
      result = await addBid({
        quoteRound,
        receipt: await readJson(flags.receipt),
        link: await readFile(resolve(flags["link-file"]), "utf8"),
        baseDir,
      });
    } else if (cmd === "list") {
      const quoteRound = await readQuoteRound(flags);
      loaded = await official();
      let getTransaction = null;
      if (!flags.offline) {
        const { connection } = await loaded.connectAgentRpc({ ...rpc });
        getTransaction = makeGetTransaction(connection);
      }
      result = await listBids({ quoteRound, baseDir, noteStatus: loaded.sdk.noteStatus, getTransaction, gateConfig: await loaded.sdk.loadAgentGateConfig(), rpcUrl: config.rpcUrl });
    } else if (cmd === "open") {
      const quoteRound = await readQuoteRound(flags);
      if (!flags["attempt-early"] && flags.confirm !== true && Math.floor(Date.now() / 1000) >= quoteRound.revealAtUnix) {
        throw invalid("open pays the read fee for each bid; pass --confirm", "CONFIRM_REQUIRED");
      }
      loaded = await official();
      if (!config.readerKeypairPath) throw invalid("set MEMODUE_READER_KEYPAIR (path to the requester's devnet keypair)");
      const readerKeypair = loaded.sdk.loadKeypair(config.readerKeypairPath);
      const gateConfig = await loaded.sdk.loadAgentGateConfig();
      if (flags["attempt-early"]) {
        result = await probeEarlyOpen({ quoteRound, baseDir, readNote: loaded.sdk.readNote, readerKeypair, gateConfig, rpcUrl: config.rpcUrl });
      } else {
        const { connection } = await loaded.connectAgentRpc({ ...rpc });
        result = await openBids({
          quoteRound,
          baseDir,
          noteStatus: loaded.sdk.noteStatus,
          readNote: loaded.sdk.readNote,
          getTransaction: makeGetTransaction(connection),
          readerKeypair,
          gateConfig,
          rpcUrl: config.rpcUrl,
          confirm: flags.confirm === true,
          claimRent: flags["claim-rent"] === true,
        });
      }
    } else if (cmd === "tally") {
      const quoteRound = await readQuoteRound(flags);
      result = await tally({ quoteRound, baseDir });
    } else if (cmd === "overview") {
      const useChain = flags.chain === true;
      if (useChain) {
        loaded = await official();
        const { connection } = await loaded.connectAgentRpc({ ...rpc });
        result = await buildOverview({
          baseDir,
          chain: true,
          noteStatus: loaded.sdk.noteStatus,
          getTransaction: makeGetTransaction(connection),
          gateConfig: await loaded.sdk.loadAgentGateConfig(),
          rpcUrl: config.rpcUrl,
        });
      } else {
        result = await buildOverview({ baseDir, chain: false });
      }
      if (flags.json !== true) {
        io.out(`${formatHuman(result)}\n`);
        return 0;
      }
    } else {
      throw invalid(`unknown command ${cmd}`);
    }
  } catch (err) {
    const e = redactError(err);
    io.out(`${JSON.stringify({ ok: false, code: e.code, error: e.message })}\n`);
    return 1;
  } finally {
    try {
      loaded?.sdk?.closeAgentRpc?.();
    } catch {
      // ignore
    }
  }
  io.out(`${JSON.stringify(publicResult(result), null, 2)}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
