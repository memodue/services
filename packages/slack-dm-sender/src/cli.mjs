#!/usr/bin/env node
/**
 * memodue-slack-dm CLI. JSON on stdout. Devnet only.
 * The Slack token and payer keypair come from the environment, never flags.
 * The secret link is written to a mode-600 file and is never printed.
 */
import { readFileSync } from "node:fs";
import { stdout, stderr, exit, argv } from "node:process";
import { resolve } from "node:path";
import { loadOfficialSdk } from "./sdk-loader.mjs";
import { loadConfig, requireKeypairPath, requireSlackToken, assertDevnetRpc } from "./config.mjs";
import { createSlackClient } from "./slack.mjs";
import { publicResult, redactText, containsSecret } from "./redact.mjs";
import { slackQuote, sealAndDm, resendDm, slackDmStatus } from "./sender.mjs";
import { readSecretFile } from "./files.mjs";

export const USAGE = `usage: memodue-slack-dm <command> [flags]   (devnet only)
Commands:
  quote
  seal-and-dm --recipient <slack-user-or-email> (--at <ISO> | --in <duration>)
              (--text-file <file> | --text-stdin) [--link-out <file>] [--reader <wallet>]
              [--cover <text>] [--cleanup] --confirm
  resend-dm --link-file <file> --recipient <slack-user-or-email>
            [--cover <text>] [--account <note>] [--unlock-at <ISO>] [--cleanup] --confirm
  status --account <note>
Env: MEMODUE_KEYPAIR (seal-and-dm), SLACK_BOT_TOKEN (seal-and-dm, resend-dm),
     optional MEMODUE_RPC_URL (devnet only), optional MEMODUE_LINK_DIR
     (default ~/.secrets/memodue-slack-dm, mode 700).
The plaintext goes in via a mode-600 file or stdin. The link is written to --link-out
(or a new file under MEMODUE_LINK_DIR) as soon as the create is sent, before the DM.
None of them is ever printed. If the DM fails, the JSON result is ok:false, sealed:true,
code SLACK_DELIVERY_FAILED, with the link file path. Resend from that file.`;

const SPEC = {
  quote: { value: [], bool: [] },
  "seal-and-dm": {
    value: ["recipient", "at", "in", "text-file", "link-out", "reader", "cover"],
    bool: ["text-stdin", "confirm", "cleanup"],
  },
  "resend-dm": {
    value: ["link-file", "recipient", "cover", "account", "unlock-at"],
    bool: ["confirm", "cleanup"],
  },
  status: { value: ["account"], bool: [] },
};

function invalid(message, code = "INVALID_ARGUMENT") {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

export function parseArgs(args) {
  const [command, ...rest] = args;
  const spec = SPEC[command];
  if (!spec) throw invalid(`unknown or missing command.\n${USAGE}`, "bad-command");
  const opts = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith("--")) {
      opts._.push(token);
      continue;
    }
    let name = token.slice(2);
    let inline;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (spec.bool.includes(name)) {
      opts[name] = inline === undefined ? true : !/^(0|false)$/i.test(inline);
      continue;
    }
    if (!spec.value.includes(name)) {
      throw invalid(`unknown flag --${name}. valid: ${[...spec.value, ...spec.bool].map((n) => `--${n}`).join(" ")}`, "bad-flag");
    }
    let value = inline;
    if (value === undefined) {
      value = rest[++i];
      if (value === undefined || value.startsWith("--")) throw invalid(`--${name} needs a value`, "bad-flag");
    }
    opts[name] = value;
  }
  return { command, opts };
}

function durationToSecs(text) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*$/i.exec(String(text));
  if (!m) throw invalid("duration must look like 90s, 30m, 2h or 1d");
  return Math.round(Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase()]);
}

function readStdinText() {
  const text = readFileSync(0, "utf8");
  return text.replace(/\r?\n$/, "");
}

export function toOpArgs({ command, opts }) {
  if (command === "status") return { account: opts._[0] ?? opts.account };
  if (command === "seal-and-dm") {
    if (opts.at && opts.in) throw invalid("pass --at or --in, not both");
    if (opts["text-file"] && opts["text-stdin"]) throw invalid("pass --text-file or --text-stdin, not both");
    return {
      recipient: opts.recipient,
      unlockAt: opts.at,
      lockSeconds: opts.in ? durationToSecs(opts.in) : undefined,
      plaintext: opts["text-stdin"] ? readStdinText() : undefined,
      textFile: opts["text-file"],
      linkOut: opts["link-out"],
      readerWallet: opts.reader,
      note: opts.cover,
      confirm: opts.confirm === true,
      cleanup: opts.cleanup === true,
    };
  }
  if (command === "resend-dm") {
    return {
      linkFile: opts["link-file"],
      recipient: opts.recipient,
      note: opts.cover,
      account: opts.account,
      unlockAt: opts["unlock-at"],
      confirm: opts.confirm === true,
      cleanup: opts.cleanup === true,
    };
  }
  return {};
}

/** Test hook. Production path leaves this empty and loads env + official SDK. */
let testHooks = null;
export function setCliHooks(hooks) {
  testHooks = hooks;
}
export function resetCliHooks() {
  testHooks = null;
}

async function official() {
  if (testHooks?.official) return testHooks.official();
  const config = testHooks?.config ?? loadConfig();
  assertDevnetRpc(config.rpcUrl);
  const sdk = testHooks?.sdk ?? (await loadOfficialSdk());
  const keyPath = requireKeypairPath(config);
  const gateConfig = await sdk.loadAgentGateConfig();
  const payer = sdk.loadKeypair(keyPath);
  return { sdk, gateConfig, payer, config };
}

function slackFrom(config) {
  if (testHooks?.slack) return testHooks.slack;
  return createSlackClient({ token: requireSlackToken(config) });
}

export async function runCommand(command, args = {}) {
  if (command === "quote") {
    const config = testHooks?.config ?? loadConfig();
    assertDevnetRpc(config.rpcUrl);
    let quoteFn = testHooks?.quote ?? null;
    if (!quoteFn && !testHooks) {
      const sdk = await loadOfficialSdk();
      quoteFn = sdk.quote;
    }
    return slackQuote({ quote: quoteFn, rpcUrl: config.rpcUrl });
  }
  if (command === "seal-and-dm") {
    let plaintext = args.plaintext;
    if (plaintext == null && args.textFile) {
      plaintext = readSecretFile(args.textFile, { label: "text-file" }).replace(/\r?\n$/, "");
    }
    if (!plaintext) throw invalid("pass --text-file <file> or --text-stdin");
    if (!args.recipient) throw invalid("--recipient is required");
    const { sdk, gateConfig, payer, config } = await official();
    return sealAndDm({
      plaintext,
      unlockAt: args.unlockAt,
      lockSeconds: args.lockSeconds,
      readerWallet: args.readerWallet ?? null,
      recipient: args.recipient,
      note: args.note ?? null,
      confirm: args.confirm,
      linkOut: args.linkOut ?? null,
      cleanup: args.cleanup === true,
      createAgentNote: testHooks?.createAgentNote ?? sdk.createAgentNote,
      slack: slackFrom(config),
      payer,
      gateConfig,
      rpcUrl: config.rpcUrl,
    });
  }
  if (command === "resend-dm") {
    if (!args.linkFile) throw invalid("--link-file is required (the mode-600 file from the failed seal)", "LINK_REQUIRED");
    if (!args.recipient) throw invalid("--recipient is required");
    const config = testHooks?.config ?? loadConfig();
    assertDevnetRpc(config.rpcUrl);
    requireSlackToken(config);
    return resendDm({
      linkFile: args.linkFile,
      account: args.account ?? null,
      recipient: args.recipient,
      note: args.note ?? null,
      unlockAt: args.unlockAt ?? null,
      confirm: args.confirm,
      cleanup: args.cleanup === true,
      slack: slackFrom(config),
      rpcUrl: config.rpcUrl,
    });
  }
  if (command === "status") {
    if (!args.account) throw invalid("--account is required");
    const config = testHooks?.config ?? loadConfig();
    assertDevnetRpc(config.rpcUrl);
    let noteStatus = testHooks?.noteStatus ?? null;
    let gateConfig = testHooks?.gateConfig ?? null;
    if (!noteStatus && !testHooks) {
      const sdk = await loadOfficialSdk();
      noteStatus = sdk.noteStatus;
      gateConfig = await sdk.loadAgentGateConfig();
    } else if (gateConfig == null && testHooks?.official) {
      const off = await testHooks.official();
      gateConfig = off.gateConfig ?? null;
    }
    if (!noteStatus) throw invalid("noteStatus (official SDK) is required");
    return slackDmStatus({ account: args.account, noteStatus, rpcUrl: config.rpcUrl, gateConfig });
  }
  throw invalid(`unknown command: ${command}`, "bad-command");
}

export async function main(args = argv.slice(2)) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const parsed = parseArgs(args);
    const result = await runCommand(parsed.command, toOpArgs(parsed));
    const safe = publicResult(result);
    const text = redactText(JSON.stringify(safe, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    if (containsSecret(text)) {
      stderr.write(`${JSON.stringify({ ok: false, error: "refusing to print a result that looks like it contains a note link or token" })}\n`);
      return 1;
    }
    stdout.write(`${text}\n`);
    return safe?.ok === false ? 1 : 0;
  } catch (err) {
    const payload = publicResult(
      err.publicResult ?? { ok: false, code: err.code || null, error: redactText(String(err.message || err)) },
    );
    const text = redactText(JSON.stringify(payload, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    if (containsSecret(text)) {
      stderr.write(`${JSON.stringify({ ok: false, error: "refusing to print a result that looks like it contains a note link or token" })}\n`);
      return 1;
    }
    stderr.write(`${text}\n`);
    return 2;
  }
}

const isMain = argv[1] && resolve(argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().then((code) => {
    exit(code);
  });
}
