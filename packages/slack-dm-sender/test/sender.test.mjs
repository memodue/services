import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  slackQuote,
  sealAndDm,
  resendDm,
  slackDmStatus,
  resolveUnlockUnix,
  validatePlaintext,
  requireConfirm,
  DOCUMENTED_CAPS,
  MAX_PLAINTEXT_BYTES,
  RECOMMENDED_MIN_LOCK_SECS,
  resetPendingDeliveries,
  peekPending,
  rememberUndelivered,
  deliveryFailedResult,
  shortLockWarning,
  wrapCreateError,
} from "../src/sender.mjs";
import { loadConfig, isMainnetRpcUrl, assertDevnetRpc } from "../src/config.mjs";
import { redactText, publicResult, containsSecret } from "../src/redact.mjs";
import { looksLikeEmail, looksLikeSlackUserId, formatDmText } from "../src/slack.mjs";
import { TOOLS, handle, setTestHooks, resetTestHooks } from "../src/mcp.mjs";

const NOW = 1_700_000_000;
const READER = "MemoDueReader111111111111111111111111111";
const ACCOUNT = "NoteAccount11111111111111111111111111111";
const SECRET_LINK = "https://devnet.memodue.com/index.html?account=NoteAccount#k=SUPERSECRET";
const FAKE_TOKEN = "FAKE_TOKEN_FOR_TESTS";

let testLinkDir;
function beginTestLinkDir() {
  testLinkDir = mkdtempSync(join(tmpdir(), "memodue-dm-link-"));
  process.env.MEMODUE_LINK_DIR = testLinkDir;
}
function endTestLinkDir() {
  delete process.env.MEMODUE_LINK_DIR;
  if (testLinkDir) {
    rmSync(testLinkDir, { recursive: true, force: true });
    testLinkDir = undefined;
  }
}

beforeEach(beginTestLinkDir);
afterEach(endTestLinkDir);


function mockSlack(overrides = {}) {
  const calls = { lookup: [], open: [], post: [] };
  const slack = {
    calls,
    async lookupByEmail(email) {
      calls.lookup.push(email);
      if (overrides.lookupByEmail) return overrides.lookupByEmail(email);
      return { id: "U012ABCDEF", name: "reader" };
    },
    async openDm(userId) {
      calls.open.push(userId);
      if (overrides.openDm) return overrides.openDm(userId);
      return { channel: "D012CHANNEL" };
    },
    async postMessage(channel, text, opts = {}) {
      calls.post.push({ channel, text, blocks: opts.blocks ?? null });
      if (overrides.postMessage) return overrides.postMessage(channel, text, opts);
      return { channel, ts: "1700000000.000100" };
    },
  };
  return slack;
}

function fakeCreate(overrides = {}) {
  return async (args) => {
    fakeCreate.lastArgs = args;
    fakeCreate.calls = (fakeCreate.calls || 0) + 1;
    return {
      account: ACCOUNT,
      link: SECRET_LINK,
      unlockUnix: NOW + 3600,
      expiryUnix: NOW + 3600 + 86400,
      ...overrides,
    };
  };
}

describe("validation", () => {
  it("rejects oversized plaintext and missing unlock", () => {
    assert.throws(() => validatePlaintext("x".repeat(MAX_PLAINTEXT_BYTES + 1)), /TEXT_TOO_LONG|4096/);
    assert.throws(() => resolveUnlockUnix({ nowUnix: NOW }), /unlockAt or lockSeconds/);
  });

  it("rejects unlock times that are too soon or too far", () => {
    assert.throws(() => resolveUnlockUnix({ lockSeconds: 10, nowUnix: NOW }), /UNLOCK_TOO_SOON|min lock/);
    assert.throws(
      () => resolveUnlockUnix({ lockSeconds: 10, nowUnix: NOW }),
      /120 seconds or more is recommended/,
    );
    assert.throws(
      () => resolveUnlockUnix({ lockSeconds: DOCUMENTED_CAPS.maxUnlockAfterCreateSecs + 100, nowUnix: NOW }),
      /UNLOCK_TOO_FAR|max unlock/,
    );
  });

  it("accepts lockSeconds and unlockAt inside the window", () => {
    const a = resolveUnlockUnix({ lockSeconds: 3600, nowUnix: NOW });
    assert.equal(a.unlockUnix >= NOW + 3600, true);
    const b = resolveUnlockUnix({ unlockAt: NOW + 120, nowUnix: NOW });
    assert.equal(b.unlockUnix >= NOW + 120, true);
    assert.throws(() => resolveUnlockUnix({ unlockAt: NOW + 120, lockSeconds: 120, nowUnix: NOW }), /not both/);
  });

  it("rejects a bad reader wallet before sealing", async () => {
    let called = 0;
    await assert.rejects(
      () =>
        sealAndDm({
          confirm: true,
          plaintext: "hello",
          lockSeconds: 120,
          nowUnix: NOW,
          readerWallet: "not-a-wallet",
          recipient: "U012ABCDEF",
          createAgentNote: async () => {
            called += 1;
            throw new Error("should not be called");
          },
          slack: mockSlack(),
        }),
      /wallet/,
    );
    assert.equal(called, 0);
  });
});

describe("confirm gate", () => {
  it("refuses seal and resend without confirm: true", async () => {
    assert.throws(() => requireConfirm({}), /CONFIRM_REQUIRED/);
    assert.throws(() => requireConfirm({ confirm: false }), /CONFIRM_REQUIRED/);
    assert.throws(() => requireConfirm({ confirm: "true" }), /CONFIRM_REQUIRED/);
    let called = 0;
    await assert.rejects(
      () =>
        sealAndDm({
          plaintext: "hello",
          lockSeconds: 120,
          nowUnix: NOW,
          recipient: "U012ABCDEF",
          createAgentNote: async () => {
            called += 1;
          },
          slack: mockSlack(),
        }),
      /CONFIRM_REQUIRED/,
    );
    await assert.rejects(
      () => resendDm({ link: SECRET_LINK, recipient: "U012ABCDEF", slack: mockSlack() }),
      /CONFIRM_REQUIRED/,
    );
    assert.equal(called, 0);
  });
});

describe("mainnet refusal", () => {
  it("detects mainnet RPC URLs and refuses config load", () => {
    assert.equal(isMainnetRpcUrl("https://api.mainnet-beta.solana.com"), true);
    assert.equal(isMainnetRpcUrl("https://api.devnet.solana.com"), false);
    assert.equal(isMainnetRpcUrl(""), false);
    assert.throws(() => assertDevnetRpc("https://mainnet.helius-rpc.com/?api-key=test"), /MAINNET_REFUSED/);
    assert.throws(
      () => loadConfig({ MEMODUE_RPC_URL: "https://api.mainnet-beta.solana.com" }),
      /MAINNET_REFUSED/,
    );
    const cfg = loadConfig({
      MEMODUE_RPC_URL: "https://api.devnet.solana.com",
      SLACK_BOT_TOKEN: FAKE_TOKEN,
      MEMODUE_KEYPAIR: "/tmp/does-not-need-to-exist.json",
    });
    assert.equal(cfg.rpcUrl.includes("devnet"), true);
  });
});

describe("redaction", () => {
  it("redacts links, fragment keys, and Slack tokens from text and objects", () => {
    const text = redactText(`open ${SECRET_LINK} with ${FAKE_TOKEN} and Bearer ${FAKE_TOKEN}`);
    assert.equal(text.includes("SUPERSECRET"), false);
    assert.equal(text.includes("#k="), false);
    assert.equal(text.includes("xoxb-"), false);
    assert.equal(text.includes("secretvalue"), false);
    assert.match(text, /redacted-link/);
    assert.match(text, /redacted-token/);
    const cleaned = publicResult({
      account: ACCOUNT,
      link: SECRET_LINK,
      plaintext: "top secret body",
      token: FAKE_TOKEN,
      ok: true,
    });
    assert.equal(cleaned.link, undefined);
    assert.equal(cleaned.plaintext, undefined);
    assert.equal(cleaned.token, undefined);
    assert.equal(cleaned.account, ACCOUNT);
    assert.equal(containsSecret({ link: SECRET_LINK }), true);
    assert.equal(containsSecret(cleaned), false);
  });
});

describe("sealAndDm", () => {
  beforeEach(() => resetPendingDeliveries());

  it("seals, opens a DM, posts the link, and omits the link and plaintext from the result", async () => {
    const slack = mockSlack();
    const createAgentNote = fakeCreate({ unlockUnix: NOW + 3600 });
    const result = await sealAndDm({
      confirm: true,
      plaintext: "board pack",
      lockSeconds: 3600,
      nowUnix: NOW,
      readerWallet: READER,
      recipient: "U012ABCDEF",
      note: "For the Friday meeting",
      createAgentNote,
      slack,
    });
    assert.equal(result.ok, true);
    assert.equal(result.delivered, true);
    assert.equal(result.account, ACCOUNT);
    assert.equal(result.slackChannel, "D012CHANNEL");
    assert.equal(result.slackTs, "1700000000.000100");
    assert.equal(result.readerBound, true);
    assert.equal(result.link, undefined);
    assert.equal(result.plaintext, undefined);
    const dumped = JSON.stringify(result);
    assert.equal(dumped.includes("SUPERSECRET"), false);
    assert.equal(dumped.includes("#k="), false);
    assert.equal(dumped.includes("board pack"), false);
    assert.equal(fakeCreate.lastArgs.reader, READER);
    assert.equal(slack.calls.post.length, 1);
    assert.match(slack.calls.post[0].text, /SUPERSECRET/);
    assert.match(slack.calls.post[0].text, /Friday meeting/);
    assert.equal(peekPending(ACCOUNT), false);
  });

  it("warns when readerWallet is omitted, still binds nothing", async () => {
    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 120,
      nowUnix: NOW,
      recipient: "U012ABCDEF",
      createAgentNote: fakeCreate({ unlockUnix: NOW + 120 }),
      slack: mockSlack(),
    });
    assert.equal(result.readerBound, false);
    assert.match(result.warnings.join(" "), /readerWallet/);
    assert.equal(fakeCreate.lastArgs.reader, undefined);
  });

  it("looks up a recipient email before sealing", async () => {
    const slack = mockSlack();
    const createAgentNote = fakeCreate({ unlockUnix: NOW + 180 });
    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 180,
      nowUnix: NOW,
      readerWallet: READER,
      recipient: "reader@example.com",
      createAgentNote,
      slack,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(slack.calls.lookup, ["reader@example.com"]);
    assert.equal(slack.calls.open[0], "U012ABCDEF");
    assert.equal(result.slackUserId, "U012ABCDEF");
  });

  it("does not seal if email lookup fails", async () => {
    let called = 0;
    const slack = mockSlack({
      lookupByEmail: async () => {
        const err = new Error("SLACK_API_ERROR: users_not_found");
        err.code = "SLACK_API_ERROR";
        throw err;
      },
    });
    await assert.rejects(
      () =>
        sealAndDm({
          confirm: true,
          plaintext: "hello",
          lockSeconds: 180,
          nowUnix: NOW,
          recipient: "missing@example.com",
          createAgentNote: async () => {
            called += 1;
            throw new Error("should not be called");
          },
          slack,
        }),
      /users_not_found|SLACK_API_ERROR/,
    );
    assert.equal(called, 0);
  });

  it("on Slack failure after seal, returns the account and link file path, never the link", async () => {
    const slack = mockSlack({
      postMessage: async () => {
        throw new Error(`failed to post ${SECRET_LINK} token=${FAKE_TOKEN}`);
      },
    });
    let caught;
    try {
      await sealAndDm({
        confirm: true,
        plaintext: "hello",
        lockSeconds: 180,
        nowUnix: NOW,
        readerWallet: READER,
        recipient: "U012ABCDEF",
        createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
        slack,
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(caught.code, "SLACK_DELIVERY_FAILED");
    const body = caught.publicResult;
    assert.equal(body.ok, false);
    assert.equal(body.sealed, true);
    assert.equal(body.delivered, false);
    assert.equal(body.code, "SLACK_DELIVERY_FAILED");
    assert.equal(body.account, ACCOUNT);
    assert.equal(body.link, undefined);
    assert.ok(body.linkFile);
    const dumped = JSON.stringify(body) + caught.message;
    assert.equal(dumped.includes("SUPERSECRET"), false);
    assert.equal(dumped.includes("#k="), false);
    assert.equal(dumped.includes("xoxb-"), false);
    assert.match(body.error, /was not delivered/);
    assert.match(body.error, /saved to /);
    assert.match(body.error, /mode 600/);
    assert.equal(peekPending(ACCOUNT), true);
  });

  it("forwards rpcUrl to createAgentNote when provided", async () => {
    const rpcUrl = "https://api.devnet.solana.com";
    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 180,
      nowUnix: NOW,
      recipient: "U012ABCDEF",
      createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
      slack: mockSlack(),
      rpcUrl,
    });
    assert.equal(result.ok, true);
    assert.equal(fakeCreate.lastArgs.rpcUrl, rpcUrl);
  });

  it("does not pass rpcUrl to createAgentNote when it is omitted", async () => {
    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 180,
      nowUnix: NOW,
      recipient: "U012ABCDEF",
      createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
      slack: mockSlack(),
    });
    assert.equal(result.ok, true);
    assert.equal("rpcUrl" in fakeCreate.lastArgs, false);
  });
});

describe("resendDm", () => {
  beforeEach(() => resetPendingDeliveries());

  it("resends from the in-memory pending link after a failed DM", async () => {
    const failing = mockSlack({
      postMessage: async () => {
        throw new Error("channel_not_found");
      },
    });
    await assert.rejects(
      () =>
        sealAndDm({
          confirm: true,
          plaintext: "hello",
          lockSeconds: 180,
          nowUnix: NOW,
          recipient: "U012ABCDEF",
          createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
          slack: failing,
        }),
      /SLACK_DELIVERY_FAILED/,
    );
    const slack = mockSlack();
    const result = await resendDm({
      confirm: true,
      account: ACCOUNT,
      recipient: "U012ABCDEF",
      slack,
    });
    assert.equal(result.ok, true);
    assert.equal(result.delivered, true);
    assert.equal(result.account, ACCOUNT);
    assert.equal(JSON.stringify(result).includes("SUPERSECRET"), false);
    assert.match(slack.calls.post[0].text, /SUPERSECRET/);
    assert.equal(peekPending(ACCOUNT), false);
  });

  it("accepts a caller-supplied link and never returns it", async () => {
    const slack = mockSlack();
    const result = await resendDm({
      confirm: true,
      link: SECRET_LINK,
      recipient: "U012ABCDEF",
      slack,
    });
    assert.equal(result.ok, true);
    assert.equal(result.link, undefined);
    assert.equal(JSON.stringify(result).includes("SUPERSECRET"), false);
    assert.equal(slack.calls.post[0].text, formatDmText({ link: SECRET_LINK }));
  });
});

describe("quote and status", () => {
  it("quote does not spend and can use a live quote callback", async () => {
    const result = await slackQuote({
      quote: async () => ({
        maxUnlockAfterCreateSecs: 1000,
        minLockAfterCreateSecs: 60,
        createFeeLamports: 10_000_000,
        link: SECRET_LINK,
      }),
    });
    assert.equal(result.spent, false);
    assert.equal(result.caps.maxUnlockAfterCreateSecs, 1000);
    assert.equal(result.capsSource, "quote");
    assert.equal(result.quote.link, undefined);
    assert.match(result.createFeeNote, /protocol costs, not a service price/);
  });

  it("status calls noteStatus and reports in-memory pending state", async () => {
    resetPendingDeliveries();
    rememberUndelivered(ACCOUNT, SECRET_LINK, {});
    const result = await slackDmStatus({
      account: ACCOUNT,
      gateConfig: { flags: { tier1: true } },
      noteStatus: async ({ account }) => ({ account, phase: "waiting", link: SECRET_LINK }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.pendingDeliveryInMemory, true);
    assert.equal(result.status.phase, "waiting");
    assert.equal(result.status.link, undefined);
    assert.equal(JSON.stringify(result).includes("SUPERSECRET"), false);
  });

  it("forwards gateConfig to noteStatus, which the official SDK needs", async () => {
    // Official noteStatus calls gateEnabled(gateConfig), which reads gateConfig.flags
    // and throws "Cannot read properties of undefined (reading 'flags')" when it is missing.
    const FAKE_GATE = {
      flags: { tier1: true, tierChoice: true },
      tier1: { programId: "Gate11111111111111111111111111111111111111" },
    };
    let seen = null;
    const noteStatus = async (args) => {
      seen = args;
      if (!args.gateConfig?.flags) {
        throw new TypeError("Cannot read properties of undefined (reading 'flags')");
      }
      return { account: args.account, phase: "waiting" };
    };
    const result = await slackDmStatus({
      account: ACCOUNT,
      noteStatus,
      gateConfig: FAKE_GATE,
      rpcUrl: "https://api.devnet.solana.com",
    });
    assert.equal(result.ok, true);
    assert.equal(seen.account, ACCOUNT);
    assert.equal(seen.gateConfig, FAKE_GATE);
    assert.equal(seen.rpcUrl, "https://api.devnet.solana.com");
    assert.equal(result.status.phase, "waiting");
  });
});

describe("MCP surface", () => {
  beforeEach(() => {
    resetPendingDeliveries();
    resetTestHooks();
  });
  afterEach(() => resetTestHooks());

  const devnetHooks = (slack = mockSlack()) => ({
    config: {
      slackBotToken: FAKE_TOKEN,
      keypairPath: "/tmp/fake-keypair.json",
      rpcUrl: "https://api.devnet.solana.com",
    },
    official: async () => ({
      sdk: { createAgentNote: fakeCreate({ unlockUnix: Math.floor(Date.now() / 1000) + 180 }) },
      gateConfig: { fake: true },
      payer: { fake: true },
      config: {
        slackBotToken: FAKE_TOKEN,
        keypairPath: "/tmp/fake-keypair.json",
        rpcUrl: "https://api.devnet.solana.com",
      },
    }),
    createAgentNote: fakeCreate({ unlockUnix: Math.floor(Date.now() / 1000) + 180 }),
    slack,
    quote: async () => ({ maxUnlockAfterCreateSecs: 604800, minLockAfterCreateSecs: 60 }),
    noteStatus: async ({ account }) => ({ account, phase: "waiting" }),
  });

  it("lists the four tools and initialize stays devnet-only", async () => {
    const names = TOOLS.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "memodue_seal_and_dm",
      "memodue_slack_dm_status",
      "memodue_slack_quote",
      "memodue_slack_resend",
    ]);
    const listed = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(listed.result.tools.length, 4);
    const init = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    assert.match(init.result.instructions, /Devnet/);
    assert.equal(init.result.serverInfo.name, "memodue-slack-dm-sender");
  });

  it("quote and confirm gate go through tools/call", async () => {
    setTestHooks(devnetHooks());
    const quoted = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memodue_slack_quote", arguments: {} },
    });
    assert.equal(quoted.result.isError, false);
    const body = JSON.parse(quoted.result.content[0].text);
    assert.equal(body.spent, false);

    const refused = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "memodue_seal_and_dm",
        arguments: { plaintext: "hello", lockSeconds: 180, recipient: "U012ABCDEF" },
      },
    });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /CONFIRM_REQUIRED/);
  });

  it("refuses a mainnet RPC on quote", async () => {
    setTestHooks({
      config: { rpcUrl: "https://api.mainnet-beta.solana.com" },
      quote: async () => {
        throw new Error("should not quote mainnet");
      },
    });
    const res = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memodue_slack_quote", arguments: {} },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /MAINNET_REFUSED/);
  });

  it("successful seal_and_dm and the Slack-failure path never leak the link or token", async () => {
    setTestHooks(devnetHooks());
    const ok = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memodue_seal_and_dm",
        arguments: {
          plaintext: "hello",
          lockSeconds: 180,
          recipient: "U012ABCDEF",
          readerWallet: READER,
          confirm: true,
        },
      },
    });
    assert.equal(ok.result.isError, false);
    const okText = ok.result.content[0].text;
    assert.equal(okText.includes("SUPERSECRET"), false);
    assert.equal(okText.includes("#k="), false);
    assert.equal(okText.includes("xoxb-"), false);
    const okBody = JSON.parse(okText);
    assert.equal(okBody.delivered, true);
    assert.ok(okBody.account);

    const slack = mockSlack({
      postMessage: async () => {
        throw new Error(`cannot send ${SECRET_LINK} ${FAKE_TOKEN}`);
      },
    });
    setTestHooks(devnetHooks(slack));
    const failed = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "memodue_seal_and_dm",
        arguments: {
          plaintext: "hello",
          lockSeconds: 180,
          recipient: "reader@example.com",
          confirm: true,
        },
      },
    });
    assert.equal(failed.result.isError, true);
    const failText = failed.result.content[0].text;
    assert.equal(failText.includes("SUPERSECRET"), false);
    assert.equal(failText.includes("#k="), false);
    assert.equal(failText.includes("xoxb-"), false);
    assert.match(failText, /was not delivered/);
    assert.equal(failText.includes("SUPERSECRET"), false);
    assert.equal(failed.result.structuredContent.account, ACCOUNT);
    assert.equal(failed.result.structuredContent.delivered, false);
    assert.equal(failed.result.structuredContent.sealed, true);
    assert.equal(failed.result.structuredContent.code, "SLACK_DELIVERY_FAILED");
    assert.ok(failed.result.structuredContent.linkFile);
    assert.equal(failed.result.structuredContent.link, undefined);
  });

  it("status tool uses the mocked noteStatus", async () => {
    setTestHooks(devnetHooks());
    const res = await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "memodue_slack_dm_status", arguments: { account: ACCOUNT } },
    });
    assert.equal(res.result.isError, false);
    const body = JSON.parse(res.result.content[0].text);
    assert.equal(body.status.phase, "waiting");
  });

  it("status tool forwards official() gateConfig to noteStatus", async () => {
    let seen = null;
    const hooks = devnetHooks();
    hooks.noteStatus = async (args) => {
      seen = args;
      if (!args.gateConfig) {
        throw new TypeError("Cannot read properties of undefined (reading 'flags')");
      }
      return { account: args.account, phase: "readable" };
    };
    setTestHooks(hooks);
    const res = await handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "memodue_slack_dm_status", arguments: { account: ACCOUNT } },
    });
    assert.equal(res.result.isError, false);
    const body = JSON.parse(res.result.content[0].text);
    assert.equal(body.status.phase, "readable");
    assert.deepEqual(seen.gateConfig, { fake: true });
    assert.equal(seen.account, ACCOUNT);
    assert.equal(seen.rpcUrl, "https://api.devnet.solana.com");
  });
});

describe("recipient helpers", () => {
  it("classifies email and Slack user ids", () => {
    assert.equal(looksLikeEmail("reader@example.com"), true);
    assert.equal(looksLikeEmail("U012ABCDEF"), false);
    assert.equal(looksLikeSlackUserId("U012ABCDEF"), true);
    assert.equal(looksLikeSlackUserId("W012ABCDEF"), true);
    assert.equal(looksLikeSlackUserId("reader@example.com"), false);
  });
});

describe("deliveryFailedResult redaction", () => {
  it("strips a link or token that sneaks into the reason", () => {
    const body = deliveryFailedResult({
      account: ACCOUNT,
      unlockUnix: NOW + 180,
      unlockAt: new Date((NOW + 180) * 1000).toISOString(),
      reason: `post failed ${SECRET_LINK} ${FAKE_TOKEN}`,
    });
    const dumped = JSON.stringify(body);
    assert.equal(dumped.includes("SUPERSECRET"), false);
    assert.equal(dumped.includes("#k="), false);
    assert.equal(dumped.includes("xoxb-"), false);
    assert.equal(body.account, ACCOUNT);
  });
});

describe("recommended lock and create-error wrapping", () => {
  beforeEach(() => resetPendingDeliveries());

  it("warns when lockSeconds is under the recommended 120s but still allows 60s", async () => {
    assert.equal(RECOMMENDED_MIN_LOCK_SECS, 120);
    const warning = shortLockWarning({ unlockUnix: NOW + 60, nowUnix: NOW });
    assert.match(warning, /under 120 seconds/);
    assert.equal(shortLockWarning({ unlockUnix: NOW + 120, nowUnix: NOW }), null);

    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 60,
      nowUnix: NOW,
      recipient: "U012ABCDEF",
      createAgentNote: fakeCreate({ unlockUnix: NOW + 60 }),
      slack: mockSlack(),
    });
    assert.equal(result.ok, true);
    assert.match(result.warnings.join(" "), /under 120 seconds/);
    assert.match(result.warnings.join(" "), /readerWallet/);
  });

  it("wraps a createAgentNote UNLOCK_TOO_SOON error with a 120s recommendation and does not treat it as delivered", async () => {
    const wrapped = wrapCreateError(Object.assign(new Error("unlock must be at least 60 s (UNLOCK_TOO_SOON)"), { code: "UNLOCK_TOO_SOON" }));
    assert.equal(wrapped.code, "UNLOCK_TOO_SOON");
    assert.match(wrapped.message, /120 or more/);
    assert.equal(wrapped.message.includes("SUPERSECRET"), false);

    let called = 0;
    await assert.rejects(
      () =>
        sealAndDm({
          confirm: true,
          plaintext: "hello",
          lockSeconds: 120,
          nowUnix: NOW,
          recipient: "U012ABCDEF",
          createAgentNote: async () => {
            called += 1;
            const err = new Error("unlock must be at least 60 s in the future (UNLOCK_TOO_SOON)");
            err.code = "UNLOCK_TOO_SOON";
            throw err;
          },
          slack: mockSlack(),
        }),
      /UNLOCK_TOO_SOON[\s\S]*120 or more/,
    );
    assert.equal(called, 1);
    assert.equal(peekPending(ACCOUNT), false);
  });

  it("re-checks unlock after Slack lookup and refuses a 60s lock that has gone stale, before spending", async () => {
    let now = NOW;
    let called = 0;
    const slack = mockSlack({
      lookupByEmail: async () => {
        now = NOW + 30;
        return { id: "U012ABCDEF", name: "reader" };
      },
    });
    await assert.rejects(
      () =>
        sealAndDm({
          confirm: true,
          plaintext: "hello",
          unlockAt: NOW + 60,
          getNow: () => now,
          recipient: "reader@example.com",
          createAgentNote: async () => {
            called += 1;
            throw new Error("should not be called");
          },
          slack,
        }),
      /UNLOCK_TOO_SOON/,
    );
    assert.equal(called, 0);
  });

  it("includes create signatures in the public result and not the link", async () => {
    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 180,
      nowUnix: NOW,
      recipient: "U012ABCDEF",
      createAgentNote: fakeCreate({
        unlockUnix: NOW + 180,
        signatures: ["5FakeSignature111111111111111111111111111111111111"],
      }),
      slack: mockSlack(),
    });
    assert.deepEqual(result.signatures, ["5FakeSignature111111111111111111111111111111111111"]);
    assert.equal(result.link, undefined);
  });
});
