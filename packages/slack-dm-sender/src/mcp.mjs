#!/usr/bin/env node
/**
 * Local stdio MCP server: seal a MemoDue note and send its link by Slack DM.
 * Devnet only. Keypairs and the Slack token via env, never as tool arguments.
 * Tool results never include the note link or plaintext.
 */
import { stdin, stdout, stderr } from "node:process";
import { resolve } from "node:path";
import { loadOfficialSdk } from "./sdk-loader.mjs";
import { loadConfig, requireKeypairPath, requireSlackToken, assertDevnetRpc } from "./config.mjs";
import { createSlackClient } from "./slack.mjs";
import { publicResult, redactText, containsSecret } from "./redact.mjs";
import { slackQuote, sealAndDm, resendDm, slackDmStatus } from "./sender.mjs";

const SERVER = { name: "memodue-slack-dm-sender", version: "0.1.0-devnet" };

const TOOLS = [
  {
    name: "memodue_slack_quote",
    description:
      "Estimate MemoDue create cost and live unlock caps on solana-devnet. Does not spend and does not send a Slack message.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "memodue_seal_and_dm",
    description:
      "Seal a MemoDue™ note on solana-devnet and send its secret link to one person by Slack DM. Requires confirm: true because this spends devnet SOL and sends a message. Strongly recommend readerWallet (the recipient's Solana wallet) so a leaked or admin-visible link is useless to anyone else. The link is written to link_out (or a new mode-600 file under MEMODUE_LINK_DIR / ~/.secrets/memodue-slack-dm) as soon as the create is sent, and is never returned. If the DM fails, the result is SLACK_DELIVERY_FAILED with that file path so you can resend after a restart. Devnet (test network) only. Keypairs from MEMODUE_KEYPAIR and the Slack token from SLACK_BOT_TOKEN, never as arguments. Terms (18+) apply.",
    inputSchema: {
      type: "object",
      required: ["plaintext", "recipient", "confirm"],
      properties: {
        plaintext: {
          type: "string",
          description: "Note body to seal. Max 4096 UTF-8 bytes. Never logged or returned.",
        },
        unlockAt: {
          type: "string",
          description: "ISO-8601 time or unix seconds. The allowed range is set on chain and can change; run quote. 120 seconds or more is recommended: 60s locks can fail with UNLOCK_TOO_SOON after Slack lookup or clock skew. Pass this or lockSeconds.",
        },
        lockSeconds: {
          type: "number",
          description: "Seconds from now until unlock. The allowed range is set on chain and can change; run quote. 120 or more is recommended: 60s locks can fail with UNLOCK_TOO_SOON after Slack lookup or clock skew. Pass this or unlockAt.",
        },
        readerWallet: {
          type: "string",
          description: "Recipient Solana wallet. Strongly recommended. If omitted, the result includes a warning and anyone with the link can open the note after unlock.",
        },
        recipient: {
          type: "string",
          description: "Slack user id (U… / W…) or email (looked up with users.lookupByEmail).",
        },
        note: {
          type: "string",
          description: "Optional short cover text included in the Slack DM next to the link and unlock time. Max 500 bytes. Not the sealed plaintext.",
        },
        confirm: {
          type: "boolean",
          description: "Must be true to spend devnet SOL and send the DM.",
        },
        link_out: {
          type: "string",
          description: "New file path (mode 600) where the secret link is written as soon as the create is sent. Optional; default is a new file under MEMODUE_LINK_DIR or ~/.secrets/memodue-slack-dm (dir 700).",
        },
        cleanup: {
          type: "boolean",
          description: "If true, delete the link file after a successful Slack DM.",
        },
      },
    },
  },
  {
    name: "memodue_slack_resend",
    description:
      "Retry Slack delivery of an already-sealed note. Requires confirm: true. Prefer link_file (the mode-600 file written at create). You can also pass the secret link, or the account of a delivery that failed in this same process. The link is never returned.",
    inputSchema: {
      type: "object",
      required: ["recipient", "confirm"],
      properties: {
        link_file: {
          type: "string",
          description: "Path to the mode-600 link file written when the note was sealed. Survives a process restart.",
        },
        link: {
          type: "string",
          description: "Secret MemoDue link, if you still have it and do not have the link file. Never logged or returned.",
        },
        account: {
          type: "string",
          description: "Note account. Used to look up a pending link kept in this process after a failed DM, or recorded alongside link_file.",
        },
        recipient: {
          type: "string",
          description: "Slack user id (U… / W…) or email.",
        },
        note: {
          type: "string",
          description: "Optional short cover text in the Slack DM. Max 500 bytes.",
        },
        unlockAt: {
          type: "string",
          description: "Optional unlock time label to include in the DM.",
        },
        confirm: {
          type: "boolean",
          description: "Must be true to send the DM.",
        },
        cleanup: {
          type: "boolean",
          description: "If true, delete the link file after a successful Slack DM.",
        },
      },
    },
  },
  {
    name: "memodue_slack_dm_status",
    description:
      "Look up MemoDue noteStatus for an account on solana-devnet. Does not spend and does not return a link.",
    inputSchema: {
      type: "object",
      required: ["account"],
      properties: {
        account: { type: "string", description: "MemoDue note account (Solana address)." },
      },
    },
  },
];

/** Test hooks. Production path leaves this empty and loads env + official SDK. */
let testHooks = null;

export function setTestHooks(hooks) {
  testHooks = hooks;
}

export function resetTestHooks() {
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

async function callTool(name, args = {}) {
  if (name === "memodue_slack_quote") {
    const config = testHooks?.config ?? loadConfig();
    assertDevnetRpc(config.rpcUrl);
    let quoteFn = testHooks?.quote ?? null;
    if (!quoteFn && !testHooks) {
      const sdk = await loadOfficialSdk();
      quoteFn = sdk.quote;
    }
    return slackQuote({ quote: quoteFn, rpcUrl: config.rpcUrl });
  }
  if (name === "memodue_seal_and_dm") {
    const { sdk, gateConfig, payer, config } = await official();
    return sealAndDm({
      ...args,
      linkOut: args.linkOut ?? args.link_out ?? null,
      linkDir: args.linkDir ?? args.link_dir ?? null,
      cleanup: args.cleanup === true,
      createAgentNote: testHooks?.createAgentNote ?? sdk.createAgentNote,
      slack: slackFrom(config),
      payer,
      gateConfig,
      rpcUrl: config.rpcUrl,
    });
  }
  if (name === "memodue_slack_resend") {
    const config = testHooks?.config ?? loadConfig();
    assertDevnetRpc(config.rpcUrl);
    requireSlackToken(config);
    return resendDm({
      ...args,
      linkFile: args.linkFile ?? args.link_file ?? null,
      cleanup: args.cleanup === true,
      slack: slackFrom(config),
      rpcUrl: config.rpcUrl,
    });
  }
  if (name === "memodue_slack_dm_status") {
    const config = testHooks?.config ?? loadConfig();
    assertDevnetRpc(config.rpcUrl);
    let noteStatus = testHooks?.noteStatus ?? null;
    let gateConfig = testHooks?.gateConfig ?? null;
    if (!noteStatus && !testHooks) {
      const sdk = await loadOfficialSdk();
      noteStatus = sdk.noteStatus;
      gateConfig = await sdk.loadAgentGateConfig();
    } else if (gateConfig == null && testHooks?.official) {
      // Reuse the same gateConfig official() already loads for sealAndDm.
      const off = await testHooks.official();
      gateConfig = off.gateConfig ?? null;
    }
    if (!noteStatus) throw new Error("noteStatus (official SDK) is required");
    return slackDmStatus({ account: args.account, noteStatus, rpcUrl: config.rpcUrl, gateConfig });
  }
  const err = new Error(`unknown tool: ${name}`);
  err.code = "UNKNOWN_TOOL";
  throw err;
}

function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  stdout.write(body);
}

function errorResult(id, err) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message: redactText(String(err.message || err)), data: { code: err.code || null } },
  };
}

function assertNoSecrets(payload) {
  if (containsSecret(payload)) {
    throw new Error("refusing to return a result that looks like it contains a note link or token");
  }
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER,
        instructions:
          "Devnet (test network) only. Seals a MemoDue™ note and sends the secret link by Slack DM. " +
          "Require confirm: true on memodue_seal_and_dm and memodue_slack_resend. " +
          "Use lockSeconds of 120 or more (60s locks can fail with UNLOCK_TOO_SOON). " +
          "Bind readerWallet when you can. Never log note links, keys, plaintext, or the Slack token. " +
          "The link is written to a mode-600 file at create; if the DM fails, resend from that file. A lost link cannot be recovered. Slack and workspace admins can read DMs. Terms (18+) apply. " +
          "These are MemoDue protocol costs, not a service price.",
      },
    };
  }
  if (method === "notifications/initialized" || method === "initialized") return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  if (method === "tools/call") {
    try {
      const result = publicResult(await callTool(params?.name, params?.arguments || {}));
      const text = redactText(JSON.stringify(result));
      assertNoSecrets(text);
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }], structuredContent: result, isError: false },
      };
    } catch (err) {
      const result = err.publicResult ? publicResult(err.publicResult) : null;
      const text = redactText(result ? JSON.stringify(result) : String(err.message || err));
      try {
        assertNoSecrets(text);
      } catch (scanErr) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: redactText(scanErr.message) }],
            isError: true,
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
          ...(result ? { structuredContent: result } : {}),
          isError: true,
        },
      };
    }
  }
  if (id === undefined) return null;
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
}

async function main() {
  stderr.write(
    `${SERVER.name} ${SERVER.version} (stdio, devnet only). Set MEMODUE_KEYPAIR and SLACK_BOT_TOKEN; never pass them as tool arguments.\n`,
  );
  let buffer = Buffer.alloc(0);
  stdin.on("data", async (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buffer.subarray(0, headerEnd).toString("utf8");
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (buffer.length < start + length) break;
      const body = buffer.subarray(start, start + length).toString("utf8");
      buffer = buffer.subarray(start + length);
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        continue;
      }
      try {
        const reply = await handle(message);
        if (reply) send(reply);
      } catch (err) {
        if (message.id !== undefined) send(errorResult(message.id, err));
      }
    }
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) main();

export { TOOLS, handle, callTool, send, SERVER };
