/**
 * Shared operations behind the CLI and the MCP server. Environment (keypair paths, RPC) is
 * read here; arguments never carry keys. `hooks` lets tests inject a fake SDK.
 */
import { loadConfig, assertDevnetRpc, requireSenderKeypairPath, requireReaderKeypairPath, requireSlackToken } from "./config.mjs";
import { loadOfficialSdk } from "./sdk-loader.mjs";
import { readSecretFile } from "./files.mjs";
import {
  releaseQuote,
  sealForWallet,
  releaseStatus,
  waitUntilOpenable,
  openAsWallet,
  claimReadRent,
  getLamports,
  invalid,
} from "./release.mjs";
import { resendDm } from "../../slack-dm-sender/src/sender.mjs";
import { createSlackClient, resolveSlackUser } from "../../slack-dm-sender/src/slack.mjs";

async function sdkFrom(hooks) {
  return hooks?.sdk ?? (await loadOfficialSdk());
}

function configFrom(hooks, env) {
  const config = hooks?.config ?? loadConfig(env);
  assertDevnetRpc(config.rpcUrl);
  return config;
}

async function gateConfigFrom(sdk, hooks) {
  if (hooks && "gateConfig" in hooks) return hooks.gateConfig;
  return sdk.loadAgentGateConfig();
}

function gateDeps(env) {
  const deps = {};
  if (env.MEMODUE_GATE_STATUS_OVERRIDE) deps.gateStatusOverride = env.MEMODUE_GATE_STATUS_OVERRIDE;
  if (env.GATE_FORCE_DOWN) deps.gateForceDown = env.GATE_FORCE_DOWN;
  return Object.keys(deps).length ? deps : undefined;
}

export const OPS = ["quote", "seal", "status", "wait", "open", "claim-rent", "resend-dm"];

export async function runOp(op, args = {}, { hooks = null, env = process.env } = {}) {
  const config = configFrom(hooks, env);
  const sdk = await sdkFrom(hooks);

  if (op === "quote") {
    return releaseQuote({ quote: sdk.quote, rpcUrl: config.rpcUrl });
  }

  if (op === "status") {
    return releaseStatus({
      account: args.account,
      noteStatus: sdk.noteStatus,
      rpcUrl: config.rpcUrl,
      gateConfig: await gateConfigFrom(sdk, hooks),
    });
  }

  if (op === "wait") {
    return waitUntilOpenable({
      account: args.account,
      noteStatus: sdk.noteStatus,
      rpcUrl: config.rpcUrl,
      gateConfig: await gateConfigFrom(sdk, hooks),
      timeoutSecs: args.timeoutSecs ?? 3600,
      pollSecs: args.pollSecs ?? 5,
      ...(hooks?.sleep ? { sleep: hooks.sleep } : {}),
    });
  }

  if (op === "seal") {
    let secret = args.secret ?? null;
    if (secret == null) {
      if (!args.secretFile) throw invalid("secretFile is required (a file holding the secret, mode 600)");
      secret = readSecretFile(args.secretFile, { label: "secretFile" });
      secret = secret.replace(/\r?\n$/, ""); // one trailing newline from an editor is not part of the secret
    }
    // Look up live caps (no spend) so min/max lock and readable window follow the chain, not the docs.
    let caps = null;
    try {
      const live = await sdk.quote(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {});
      caps = live?.caps ?? null;
    } catch {
      caps = null; // fall back to documented caps; the SDK enforces the real ones at create
    }
    const keyPath = requireSenderKeypairPath(config);
    const payer = sdk.loadKeypair(keyPath);
    const wantDm = args.slackRecipient != null && String(args.slackRecipient).trim() !== "";
    let slack = hooks?.slack ?? null;
    let deliverLink = hooks?.deliverLink ?? null;
    let resolveRecipient = hooks?.resolveRecipient ?? resolveSlackUser;
    if (wantDm && !hooks) {
      requireSlackToken(config);
      slack = createSlackClient({ token: config.slackBotToken });
      deliverLink = resendDm;
    } else if (wantDm && !slack) {
      requireSlackToken(config);
      slack = createSlackClient({ token: config.slackBotToken });
    }
    if (wantDm && !deliverLink) deliverLink = resendDm;
    return sealForWallet({
      secret,
      readerWallet: args.readerWallet,
      unlockAt: args.unlockAt,
      lockSeconds: args.lockSeconds,
      readable: args.readable ?? "24h",
      linkOut: args.linkOut,
      confirm: args.confirm,
      maxFeeLamports: args.maxFeeLamports ?? null,
      createAgentNote: sdk.createAgentNote,
      payer,
      gateConfig: await gateConfigFrom(sdk, hooks),
      caps,
      rpcUrl: config.rpcUrl,
      slackRecipient: wantDm ? args.slackRecipient : null,
      slackNote: args.slackNote ?? null,
      slack,
      deliverLink,
      resolveRecipient,
    });
  }

  if (op === "open") {
    if (!args.linkFile) throw invalid("linkFile is required (a file holding the note link)", "LINK_REQUIRED");
    if (!args.out) throw invalid("out is required: the secret is written to that file (mode 600), never printed", "OUT_REQUIRED");
    // The link alone is useless without the bound wallet, so a loosely-permissioned link file is allowed.
    const link = readSecretFile(args.linkFile, { label: "linkFile", allowLoose: true }).trim();
    const readerKeypair = sdk.loadKeypair(requireReaderKeypairPath(config));
    let liveQuote = hooks?.quoteResult ?? null;
    if (liveQuote == null) {
      try {
        liveQuote = await sdk.quote(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {});
      } catch (err) {
        // Fall back to documented costs for the pre-check; a later SDK error still flows through on the read.
        liveQuote = { quoteError: err?.message || String(err), quoteCode: err?.code ?? null };
      }
    }
    return openAsWallet({
      link,
      readerKeypair,
      readNote: sdk.readNote,
      gateConfig: await gateConfigFrom(sdk, hooks),
      confirm: args.confirm,
      out: args.out,
      claimRent: args.claimRent === true,
      maxFee: args.maxFee ?? null,
      rpcUrl: config.rpcUrl,
      deps: hooks?.readDeps ?? gateDeps(env),
      getBalance: hooks?.getBalance ?? getLamports,
      quote: liveQuote?.readFeeLamports != null ? liveQuote : null,
    });
  }

  if (op === "resend-dm") {
    if (!args.linkFile) throw invalid("linkFile is required (a file holding the note link)", "LINK_REQUIRED");
    const link = readSecretFile(args.linkFile, { label: "linkFile", allowLoose: true }).trim();
    const slack = hooks?.slack ?? createSlackClient({ token: requireSlackToken(config) });
    const deliverLink = hooks?.deliverLink ?? resendDm;
    return deliverLink({
      link,
      account: args.account ?? null,
      recipient: args.slackRecipient,
      note: args.slackNote ?? null,
      confirm: args.confirm,
      slack,
      rpcUrl: config.rpcUrl,
      unlockAt: args.unlockAt ?? null,
    });
  }

  if (op === "claim-rent") {
    const readerKeypair = sdk.loadKeypair(requireReaderKeypairPath(config));
    return claimReadRent({
      claimReadRent: sdk.claimReadRent,
      readerKeypair,
      gateConfig: await gateConfigFrom(sdk, hooks),
      rpcUrl: config.rpcUrl,
      computation: args.computation ?? null,
      confirm: args.confirm,
    });
  }

  const err = new Error(`unknown operation: ${op}`);
  err.code = "UNKNOWN_OP";
  throw err;
}

