import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sealAndDm,
  resendDm,
  resetPendingDeliveries,
  peekPending,
} from "../src/sender.mjs";
import {
  checkOutPath,
  defaultLinkDir,
  ensureSecretDir,
  readSecretFile,
  removeSecretFile,
  resolveLinkOut,
  writeSecretFile,
} from "../src/files.mjs";
import { handle, setTestHooks, resetTestHooks } from "../src/mcp.mjs";
import { parseArgs, toOpArgs, runCommand, setCliHooks, resetCliHooks, USAGE, main } from "../src/cli.mjs";
import { formatDmText } from "../src/slack.mjs";

const NOW = 1_700_000_000;
const READER = "MemoDueReader111111111111111111111111111";
const ACCOUNT = "NoteAccount11111111111111111111111111111";
const SECRET_LINK = "https://devnet.memodue.com/index.html?account=NoteAccount#k=SUPERSECRET";
const FAKE_TOKEN = "FAKE_TOKEN_FOR_TESTS";

function mockSlack(overrides = {}) {
  const calls = { lookup: [], open: [], post: [] };
  return {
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
}

function fakeCreate(overrides = {}) {
  return async (args) => {
    fakeCreate.lastArgs = args;
    if (typeof args?.deps?.onSent === "function") {
      fakeCreate.onSentAt = Date.now();
      args.deps.onSent({ link: overrides.link ?? SECRET_LINK, account: overrides.account ?? ACCOUNT });
    }
    if (overrides.delayMs) await new Promise((r) => setTimeout(r, overrides.delayMs));
    return {
      account: ACCOUNT,
      link: SECRET_LINK,
      unlockUnix: NOW + 3600,
      expiryUnix: NOW + 3600 + 86400,
      signatures: ["5FakeSignature111111111111111111111111111111111111"],
      ...overrides,
    };
  };
}

function failingSlack() {
  return mockSlack({
    postMessage: async () => {
      throw new Error("channel_not_found");
    },
  });
}

function assertNoLinkLeak(...values) {
  for (const value of values) {
    const dumped = typeof value === "string" ? value : JSON.stringify(value);
    assert.equal(dumped.includes("SUPERSECRET"), false, dumped);
    assert.equal(dumped.includes("#k="), false, dumped);
  }
}

function modeOf(path) {
  return statSync(path).mode & 0o777;
}

describe("secret file helpers", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "memodue-files-"));
    chmodSync(dir, 0o700);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("creates a mode-700 dir and writes a mode-600 file that cannot be overwritten", () => {
    const nested = join(dir, "links");
    const made = ensureSecretDir(nested);
    assert.equal(modeOf(made), 0o700);
    const path = join(nested, "note.link");
    const written = writeSecretFile(path, `${SECRET_LINK}\n`, { label: "linkOut" });
    assert.equal(written, path);
    assert.equal(modeOf(path), 0o600);
    assert.equal(readFileSync(path, "utf8").trim(), SECRET_LINK);
    assert.throws(() => writeSecretFile(path, "other\n", { label: "linkOut" }), /already exists/);
    assert.equal(readFileSync(path, "utf8").trim(), SECRET_LINK);
  });

  it("refuses to read a world-readable link file and refuses to follow a symlink", () => {
    const path = join(dir, "loose.link");
    writeFileSync(path, `${SECRET_LINK}\n`, { mode: 0o644 });
    chmodSync(path, 0o644);
    assert.throws(() => readSecretFile(path, { label: "linkFile" }), /FILE_IN_INSECURE/);
    chmodSync(path, 0o600);
    assert.equal(readSecretFile(path, { label: "linkFile" }).trim(), SECRET_LINK);
    const target = join(dir, "target.link");
    writeFileSync(target, `${SECRET_LINK}\n`, { mode: 0o600 });
    const link = join(dir, "sym.link");
    symlinkSync(target, link);
    assert.throws(() => readSecretFile(link, { label: "linkFile" }), /symlink/);
  });

  it("defaultLinkDir uses MEMODUE_LINK_DIR when set, otherwise ~/.secrets/memodue-slack-dm", () => {
    assert.equal(defaultLinkDir({ env: { MEMODUE_LINK_DIR: dir }, home: "/tmp/fake-home" }), dir);
    assert.match(defaultLinkDir({ env: {}, home: "/tmp/fake-home" }), /\/tmp\/fake-home\/\.secrets\/memodue-slack-dm$/);
  });

  it("resolveLinkOut reserves an explicit path or a new file under a 700 dir", () => {
    const explicit = join(dir, "explicit.link");
    assert.equal(resolveLinkOut({ linkOut: explicit }), explicit);
    const reserved = resolveLinkOut({ linkDir: dir });
    assert.equal(reserved.startsWith(dir), true);
    assert.match(reserved, /note-.*\.link$/);
    assert.equal(modeOf(dir), 0o700);
    // resolveLinkOut only reserves the path; the file is not written yet
    assert.equal(existsSync(explicit), false);
    assert.equal(existsSync(reserved), false);
    writeSecretFile(explicit, "x\n");
    assert.throws(() => checkOutPath(explicit, "linkOut"), /already exists/);
  });

  it("removeSecretFile unlinks a regular file and is a no-op if missing", () => {
    const path = join(dir, "gone.link");
    writeSecretFile(path, "x\n");
    assert.equal(removeSecretFile(path), true);
    assert.equal(existsSync(path), false);
    assert.equal(removeSecretFile(path), false);
  });
});

describe("sealAndDm link persistence", () => {
  let dir;
  beforeEach(() => {
    resetPendingDeliveries();
    dir = mkdtempSync(join(tmpdir(), "memodue-persist-"));
    chmodSync(dir, 0o700);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes the link to a mode-600 file as soon as create is sent, before the DM", async () => {
    const linkOut = join(dir, "before-dm.link");
    let sawFileBeforePost = false;
    const slack = mockSlack({
      postMessage: async () => {
        sawFileBeforePost = existsSync(linkOut) && modeOf(linkOut) === 0o600 && readFileSync(linkOut, "utf8").trim() === SECRET_LINK;
        return { channel: "D012CHANNEL", ts: "1700000000.000100" };
      },
    });
    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 180,
      nowUnix: NOW,
      readerWallet: READER,
      recipient: "U012ABCDEF",
      createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
      slack,
      linkOut,
    });
    assert.equal(result.ok, true);
    assert.equal(result.sealed, true);
    assert.equal(result.delivered, true);
    assert.equal(result.linkFile, linkOut);
    assert.equal(result.cleanedUp, false);
    assert.equal(result.link, undefined);
    assert.equal(sawFileBeforePost, true);
    assert.equal(modeOf(linkOut), 0o600);
    assert.equal(modeOf(dir), 0o700);
    assertNoLinkLeak(result);
  });

  it("on DM failure after create, returns ok:false sealed:true SLACK_DELIVERY_FAILED with the path, never the link", async () => {
    const linkOut = join(dir, "failed.link");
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
        slack: failingSlack(),
        linkOut,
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
    assert.equal(body.linkFile, linkOut);
    assert.equal(body.account, ACCOUNT);
    assert.equal(body.link, undefined);
    assert.match(body.error, /saved to /);
    assert.match(body.error, /failed\.link/);
    assert.equal(existsSync(linkOut), true);
    assert.equal(modeOf(linkOut), 0o600);
    assert.equal(readFileSync(linkOut, "utf8").trim(), SECRET_LINK);
    assertNoLinkLeak(body, caught.message);
  });

  it("refuses to spend if the link-out path already exists", async () => {
    const linkOut = join(dir, "exists.link");
    writeFileSync(linkOut, "old\n", { mode: 0o600 });
    let called = 0;
    await assert.rejects(
      () =>
        sealAndDm({
          confirm: true,
          plaintext: "hello",
          lockSeconds: 180,
          nowUnix: NOW,
          recipient: "U012ABCDEF",
          createAgentNote: async () => {
            called += 1;
            throw new Error("should not be called");
          },
          slack: mockSlack(),
          linkOut,
        }),
      /already exists/,
    );
    assert.equal(called, 0);
    assert.equal(readFileSync(linkOut, "utf8").trim(), "old");
  });

  it("optional cleanup deletes the link file after a successful DM", async () => {
    const linkOut = join(dir, "cleanup.link");
    const result = await sealAndDm({
      confirm: true,
      plaintext: "hello",
      lockSeconds: 180,
      nowUnix: NOW,
      recipient: "U012ABCDEF",
      createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
      slack: mockSlack(),
      linkOut,
      cleanup: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.delivered, true);
    assert.equal(result.cleanedUp, true);
    assert.equal(result.linkFile, null);
    assert.equal(existsSync(linkOut), false);
    assertNoLinkLeak(result);
  });
});

describe("resend after restart", () => {
  let dir;
  beforeEach(() => {
    resetPendingDeliveries();
    dir = mkdtempSync(join(tmpdir(), "memodue-resend-"));
    chmodSync(dir, 0o700);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("simulates a DM failure, process restart, and resend from the saved file", async () => {
    const linkOut = join(dir, "restart.link");
    await assert.rejects(
      () =>
        sealAndDm({
          confirm: true,
          plaintext: "hello",
          lockSeconds: 180,
          nowUnix: NOW,
          readerWallet: READER,
          recipient: "U012ABCDEF",
          createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
          slack: failingSlack(),
          linkOut,
        }),
      /SLACK_DELIVERY_FAILED/,
    );
    assert.equal(peekPending(ACCOUNT), true);
    // Restart: in-memory pending deliveries are gone; the file remains.
    resetPendingDeliveries();
    assert.equal(peekPending(ACCOUNT), false);
    assert.equal(existsSync(linkOut), true);

    await assert.rejects(
      () => resendDm({ confirm: true, account: ACCOUNT, recipient: "U012ABCDEF", slack: mockSlack() }),
      /LINK_NOT_IN_MEMORY/,
    );

    const slack = mockSlack();
    const result = await resendDm({
      confirm: true,
      linkFile: linkOut,
      account: ACCOUNT,
      recipient: "U012ABCDEF",
      slack,
    });
    assert.equal(result.ok, true);
    assert.equal(result.delivered, true);
    assert.equal(result.account, ACCOUNT);
    assert.equal(result.linkFile, linkOut);
    assert.equal(result.cleanedUp, false);
    assert.equal(result.link, undefined);
    assert.match(slack.calls.post[0].text, /SUPERSECRET/);
    assert.equal(existsSync(linkOut), true);
    assertNoLinkLeak(result);
  });

  it("cleanup after a successful resend deletes the saved file", async () => {
    const linkOut = join(dir, "resend-clean.link");
    writeFileSync(linkOut, `${SECRET_LINK}\n`, { mode: 0o600 });
    chmodSync(linkOut, 0o600);
    const result = await resendDm({
      confirm: true,
      linkFile: linkOut,
      account: ACCOUNT,
      recipient: "U012ABCDEF",
      slack: mockSlack(),
      cleanup: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.cleanedUp, true);
    assert.equal(result.linkFile, null);
    assert.equal(existsSync(linkOut), false);
    assertNoLinkLeak(result);
  });
});

describe("MCP tools persist and resend from file", () => {
  let dir;
  beforeEach(() => {
    resetPendingDeliveries();
    resetTestHooks();
    dir = mkdtempSync(join(tmpdir(), "memodue-mcp-persist-"));
    chmodSync(dir, 0o700);
    process.env.MEMODUE_LINK_DIR = dir;
  });
  afterEach(() => {
    resetTestHooks();
    delete process.env.MEMODUE_LINK_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  const hooks = (slack) => ({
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
  });

  it("seal_and_dm writes link_out, and resend from that file works after a simulated restart", async () => {
    const linkOut = join(dir, "mcp.link");
    setTestHooks(hooks(failingSlack()));
    const failed = await handle({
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
          link_out: linkOut,
        },
      },
    });
    assert.equal(failed.result.isError, true);
    const failBody = failed.result.structuredContent;
    assert.equal(failBody.ok, false);
    assert.equal(failBody.sealed, true);
    assert.equal(failBody.code, "SLACK_DELIVERY_FAILED");
    assert.equal(failBody.linkFile, linkOut);
    assertNoLinkLeak(failed.result.content[0].text, failBody);

    resetPendingDeliveries();
    const slack = mockSlack();
    setTestHooks(hooks(slack));
    const resent = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "memodue_slack_resend",
        arguments: {
          link_file: linkOut,
          account: ACCOUNT,
          recipient: "U012ABCDEF",
          confirm: true,
        },
      },
    });
    assert.equal(resent.result.isError, false);
    const body = JSON.parse(resent.result.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.delivered, true);
    assert.equal(body.linkFile, linkOut);
    assert.equal(slack.calls.post[0].text, formatDmText({ link: SECRET_LINK }));
    assertNoLinkLeak(resent.result.content[0].text, body);
  });
});

describe("CLI", () => {
  let dir;
  const prevLinkDir = process.env.MEMODUE_LINK_DIR;
  beforeEach(() => {
    resetPendingDeliveries();
    resetCliHooks();
    dir = mkdtempSync(join(tmpdir(), "memodue-cli-"));
    chmodSync(dir, 0o700);
    process.env.MEMODUE_LINK_DIR = dir;
  });
  afterEach(() => {
    resetCliHooks();
    if (prevLinkDir === undefined) delete process.env.MEMODUE_LINK_DIR;
    else process.env.MEMODUE_LINK_DIR = prevLinkDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("parses seal-and-dm and resend-dm flags", () => {
    const seal = parseArgs([
      "seal-and-dm",
      "--recipient",
      "U012ABCDEF",
      "--in",
      "120s",
      "--text-file",
      "/tmp/s",
      "--link-out",
      "/tmp/l",
      "--reader",
      READER,
      "--cover",
      "handoff",
      "--cleanup",
      "--confirm",
    ]);
    const sealArgs = toOpArgs(seal);
    assert.equal(sealArgs.recipient, "U012ABCDEF");
    assert.equal(sealArgs.lockSeconds, 120);
    assert.equal(sealArgs.linkOut, "/tmp/l");
    assert.equal(sealArgs.readerWallet, READER);
    assert.equal(sealArgs.confirm, true);
    assert.equal(sealArgs.cleanup, true);
    const resend = toOpArgs(parseArgs(["resend-dm", "--link-file", "/tmp/l", "--recipient", "U012ABCDEF", "--confirm"]));
    assert.equal(resend.linkFile, "/tmp/l");
    assert.equal(resend.recipient, "U012ABCDEF");
    assert.equal(resend.confirm, true);
    assert.match(USAGE, /link-out/);
  });

  it("seal-and-dm then restart then resend-dm from the saved file", async () => {
    const textFile = join(dir, "secret.txt");
    writeFileSync(textFile, "hello\n", { mode: 0o600 });
    chmodSync(textFile, 0o600);
    const linkOut = join(dir, "cli.link");
    setCliHooks({
      config: {
        slackBotToken: FAKE_TOKEN,
        keypairPath: "/tmp/fake-keypair.json",
        rpcUrl: "https://api.devnet.solana.com",
      },
      official: async () => ({
        sdk: { createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }) },
        gateConfig: { fake: true },
        payer: { fake: true },
        config: {
          slackBotToken: FAKE_TOKEN,
          keypairPath: "/tmp/fake-keypair.json",
          rpcUrl: "https://api.devnet.solana.com",
        },
      }),
      createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
      slack: failingSlack(),
    });
    let failed;
    try {
      await runCommand("seal-and-dm", {
        plaintext: "hello",
        lockSeconds: 180,
        recipient: "U012ABCDEF",
        linkOut,
        confirm: true,
      });
    } catch (err) {
      failed = err;
    }
    assert.equal(failed.code, "SLACK_DELIVERY_FAILED");
    assert.equal(failed.publicResult.sealed, true);
    assert.equal(failed.publicResult.linkFile, linkOut);
    assertNoLinkLeak(failed.publicResult);

    resetPendingDeliveries();
    const slack = mockSlack();
    setCliHooks({
      config: {
        slackBotToken: FAKE_TOKEN,
        keypairPath: "/tmp/fake-keypair.json",
        rpcUrl: "https://api.devnet.solana.com",
      },
      slack,
    });
    const result = await runCommand("resend-dm", {
      linkFile: linkOut,
      account: ACCOUNT,
      recipient: "U012ABCDEF",
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.delivered, true);
    assert.match(slack.calls.post[0].text, /SUPERSECRET/);
    assertNoLinkLeak(result);
  });

  it("main prints JSON without the link on a failed DM", async () => {
    const textFile = join(dir, "body.txt");
    writeFileSync(textFile, "hello\n", { mode: 0o600 });
    chmodSync(textFile, 0o600);
    const linkOut = join(dir, "main.link");
    setCliHooks({
      config: {
        slackBotToken: FAKE_TOKEN,
        keypairPath: "/tmp/fake-keypair.json",
        rpcUrl: "https://api.devnet.solana.com",
      },
      official: async () => ({
        sdk: { createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }) },
        gateConfig: { fake: true },
        payer: { fake: true },
        config: {
          slackBotToken: FAKE_TOKEN,
          keypairPath: "/tmp/fake-keypair.json",
          rpcUrl: "https://api.devnet.solana.com",
        },
      }),
      createAgentNote: fakeCreate({ unlockUnix: NOW + 180 }),
      slack: failingSlack(),
    });
    const chunks = [];
    const origWrite = process.stderr.write;
    process.stderr.write = (c) => {
      chunks.push(String(c));
      return true;
    };
    let code;
    try {
      code = await main([
        "seal-and-dm",
        "--recipient",
        "U012ABCDEF",
        "--in",
        "180s",
        "--text-file",
        textFile,
        "--link-out",
        linkOut,
        "--confirm",
      ]);
    } finally {
      process.stderr.write = origWrite;
    }
    assert.equal(code, 2);
    const out = chunks.join("");
    const body = JSON.parse(out);
    assert.equal(body.ok, false);
    assert.equal(body.sealed, true);
    assert.equal(body.code, "SLACK_DELIVERY_FAILED");
    assert.equal(body.linkFile, linkOut);
    assertNoLinkLeak(out, body);
  });
});
