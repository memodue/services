#!/usr/bin/env node
/**
 * memodue-key-release CLI. JSON on stdout. Devnet only.
 * Keypairs come from the environment (MEMODUE_KEYPAIR = sender, MEMODUE_READER_KEYPAIR = recipient).
 * Secrets and links go in and out through 0600 files, never argv and never stdout.
 */
import { readFileSync } from "node:fs";
import { stdout, stderr, exit, argv } from "node:process";
import { runOp } from "./ops.mjs";
import { redactText, publicResult } from "./redact.mjs";
import { generateKeypairJson } from "./wallet.mjs";
import { writeSecretFile } from "./files.mjs";
import { invalid, publicError } from "./release.mjs";

export const USAGE = `usage: memodue-key-release <command> [flags]   (devnet only)
Commands:
  quote
  keygen --out <file>                         make a recipient wallet; prints the address only
  seal --reader <wallet> (--at <ISO> | --in <duration>) [--readable <duration>]
       (--secret-file <file> | --secret-stdin) --link-out <file> [--dm <slack-user-or-email>]
       [--cover <text>] [--max-fee <lamports>] --confirm
  status <account>
  wait <account> [--timeout <duration>] [--poll <seconds>]
  open --link-file <file> --out <file> [--claim-rent] [--max-fee <lamports>] --confirm
  claim-rent [--computation <account>] --confirm
  resend-dm --link-file <file> --dm <slack-user-or-email> [--cover <text>] [--account <note>] --confirm
Keys: MEMODUE_KEYPAIR (sender: seal), MEMODUE_READER_KEYPAIR (recipient: open, claim-rent).
Slack: SLACK_BOT_TOKEN (env only) when using --dm / resend-dm.
Optional: MEMODUE_RPC_URL (devnet only). Spending commands need --confirm.
Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply.
The secret goes in via a mode-600 file or stdin, comes out into a new mode-600 file, and the link is written to --link-out (and optionally sent by Slack DM). None of them is ever printed. MemoDue and Slack errors are printed as JSON with their original code.`;

const SPEC = {
  quote: { value: [], bool: [] },
  keygen: { value: ["out"], bool: [] },
  seal: {
    value: ["reader", "at", "in", "readable", "secret-file", "link-out", "max-fee", "dm", "cover"],
    bool: ["secret-stdin", "confirm"],
  },
  status: { value: ["account"], bool: [] },
  wait: { value: ["account", "timeout", "poll"], bool: [] },
  open: { value: ["link-file", "out", "max-fee"], bool: ["claim-rent", "confirm"] },
  "claim-rent": { value: ["computation"], bool: ["confirm"] },
  "resend-dm": { value: ["link-file", "dm", "cover", "account", "unlock-at"], bool: ["confirm"] },
};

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

export function toOpArgs({ command, opts }) {
  if (command === "status") return { account: opts._[0] ?? opts.account };
  if (command === "wait") {
    return {
      account: opts._[0] ?? opts.account,
      ...(opts.timeout ? { timeoutSecs: durationToSecs(opts.timeout) } : {}),
      ...(opts.poll ? { pollSecs: Number(opts.poll) } : {}),
    };
  }
  if (command === "seal") {
    if (opts.at && opts.in) throw invalid("pass --at or --in, not both");
    return {
      readerWallet: opts.reader,
      unlockAt: opts.at,
      lockSeconds: opts.in,
      readable: opts.readable,
      secretFile: opts["secret-file"],
      linkOut: opts["link-out"],
      maxFeeLamports: opts["max-fee"] ?? null,
      slackRecipient: opts.dm,
      slackNote: opts.cover,
      confirm: opts.confirm === true,
      secret: opts["secret-stdin"] ? readStdinSecret() : undefined,
    };
  }
  if (command === "open") {
    return {
      linkFile: opts["link-file"],
      out: opts.out,
      claimRent: opts["claim-rent"] === true,
      maxFee: opts["max-fee"] ?? null,
      confirm: opts.confirm === true,
    };
  }
  if (command === "claim-rent") return { computation: opts.computation, confirm: opts.confirm === true };
  if (command === "resend-dm") {
    return {
      linkFile: opts["link-file"],
      slackRecipient: opts.dm,
      slackNote: opts.cover,
      account: opts.account,
      unlockAt: opts["unlock-at"],
      confirm: opts.confirm === true,
    };
  }
  return {};
}

function durationToSecs(text) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*$/i.exec(String(text));
  if (!m) throw invalid("duration must look like 90s, 30m, 2h or 1d");
  return Math.round(Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase()]);
}

function readStdinSecret() {
  const text = readFileSync(0, "utf8");
  return text.replace(/\r?\n$/, "");
}

export async function main(args = argv.slice(2)) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs(args);
    if (parsed.command === "keygen") {
      if (!parsed.opts.out) throw invalid("keygen needs --out <file> (a new file; mode 600)");
      const { address, secretKeyJson } = generateKeypairJson();
      const file = writeSecretFile(parsed.opts.out, secretKeyJson, { label: "out" });
      stdout.write(`${JSON.stringify({ ok: true, address, keypairFile: file, note: "The recipient (not the sender) pays each read. This wallet needs about 0.01 devnet SOL plus network/gate fees and refundable rent before it can open a note. The keypair is in the file; it was not printed." })}\n`);
      return 0;
    }
    const result = await runOp(parsed.command, toOpArgs(parsed));
    const safe = publicResult(result);
    stdout.write(`${redactText(JSON.stringify(safe, (_, v) => (typeof v === "bigint" ? v.toString() : v)))}\n`);
    return safe?.ok === false ? 1 : 0;
  } catch (err) {
    const payload = publicError(err);
    stderr.write(`${redactText(JSON.stringify(payload, (_, v) => (typeof v === "bigint" ? v.toString() : v)))}\n`);
    return 2;
  }
}

const isMain = argv[1] && /cli\.mjs$/.test(argv[1]);
if (isMain) {
  main().then((code) => {
    // The SDK keeps RPC connections open; end explicitly.
    exit(code);
  });
}
