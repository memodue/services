import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseArgs,
  helpText,
  publicE2eResult,
  runE2e,
  DEFAULT_PLAINTEXT,
} from "../scripts/e2e-devnet-dm.mjs";
import { containsSecret, redactText } from "../src/redact.mjs";
import { RECOMMENDED_MIN_LOCK_SECS } from "../src/sender.mjs";

const SECRET_LINK = "https://devnet.memodue.com/index.html?account=NoteAccount#k=SUPERSECRET";
const ACCOUNT = "NoteAccount11111111111111111111111111111";
const TOKEN = "FAKE_TOKEN_FOR_TESTS";

describe("e2e script helpers", () => {
  it("parses args and defaults lockSeconds to the recommended minimum", () => {
    const opts = parseArgs(["--recipient", "U0EXAMPLE01", "--confirm"]);
    assert.equal(opts.recipient, "U0EXAMPLE01");
    assert.equal(opts.confirm, true);
    assert.equal(opts.lockSeconds, RECOMMENDED_MIN_LOCK_SECS);
    assert.equal(opts.plaintext, DEFAULT_PLAINTEXT);
    assert.match(helpText(), /Never prints/);
    assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
  });

  it("public e2e output omits the link, token, and plaintext", () => {
    const body = publicE2eResult({
      ok: true,
      delivered: true,
      account: ACCOUNT,
      signatures: ["5FakeSignature111111111111111111111111111111111111"],
      unlockAt: "2026-12-05T01:00:00.000Z",
      link: SECRET_LINK,
      plaintext: "board pack",
      token: TOKEN,
      slackChannel: "D0CN708BPEK",
      slackTs: "1700000000.000100",
      slackUserId: "U0EXAMPLE01",
      readerBound: false,
      warnings: ["No readerWallet was set."],
      payer: "G42B11M2rMDFpUT2iAfCnJcMDXiXaMMpPHdWe3DvqxhM",
    });
    const dumped = JSON.stringify(body);
    assert.equal(body.account, ACCOUNT);
    assert.equal(body.delivered, true);
    assert.equal(body.link, undefined);
    assert.equal(body.plaintext, undefined);
    assert.equal(body.token, undefined);
    assert.equal(dumped.includes("SUPERSECRET"), false);
    assert.equal(dumped.includes("#k="), false);
    assert.equal(dumped.includes("xoxb-"), false);
    assert.equal(containsSecret(body), false);
  });

  it("refuses to run without --confirm or --recipient, and never spends", async () => {
    let sealed = 0;
    await assert.rejects(
      () =>
        runE2e(
          { recipient: "U0EXAMPLE01", confirm: false, rpcUrl: "https://api.devnet.solana.com" },
          {
            loadSdk: async () => {
              throw new Error("should not load sdk");
            },
            seal: async () => {
              sealed += 1;
            },
            tokenLoader: async () => TOKEN,
          },
        ),
      /CONFIRM_REQUIRED/,
    );
    await assert.rejects(
      () =>
        runE2e(
          { recipient: null, confirm: true, rpcUrl: "https://api.devnet.solana.com" },
          {
            loadSdk: async () => {
              throw new Error("should not load sdk");
            },
            seal: async () => {
              sealed += 1;
            },
            tokenLoader: async () => TOKEN,
          },
        ),
      /recipient/,
    );
    await assert.rejects(
      () =>
        runE2e(
          { recipient: "U0EXAMPLE01", confirm: true, rpcUrl: "https://api.mainnet-beta.solana.com" },
          {
            loadSdk: async () => {
              throw new Error("should not load sdk");
            },
            seal: async () => {
              sealed += 1;
            },
            tokenLoader: async () => TOKEN,
          },
        ),
      /MAINNET_REFUSED/,
    );
    assert.equal(sealed, 0);
  });

  it("wires sealAndDm with the official SDK hooks and returns a public result", async () => {
    let seen = null;
    const result = await runE2e(
      {
        recipient: "U0EXAMPLE01",
        confirm: true,
        lockSeconds: 180,
        rpcUrl: "https://api.devnet.solana.com",
        keypairPath: "/tmp/fake-keypair.json",
        tokenPath: "/tmp/fake-token",
        plaintext: DEFAULT_PLAINTEXT,
        cover: "cover",
        readerWallet: null,
      },
      {
        tokenLoader: async () => TOKEN,
        loadSdk: async () => ({
          loadAgentGateConfig: async () => ({ fake: true }),
          loadKeypair: (path) => {
            assert.equal(path, "/tmp/fake-keypair.json");
            return { publicKey: { toBase58: () => "G42B11M2rMDFpUT2iAfCnJcMDXiXaMMpPHdWe3DvqxhM" } };
          },
          createAgentNote: async () => {
            throw new Error("seal wrapper should be used");
          },
        }),
        slackFactory: ({ token }) => {
          assert.equal(token, TOKEN);
          return { fake: true };
        },
        seal: async (args) => {
          seen = args;
          return {
            ok: true,
            delivered: true,
            account: ACCOUNT,
            signatures: ["5FakeSignature111111111111111111111111111111111111"],
            unlockUnix: 1_700_000_180,
            slackChannel: "D0CN708BPEK",
            slackTs: "1700000000.000100",
            slackUserId: "U0EXAMPLE01",
            readerBound: false,
            warnings: ["No readerWallet was set."],
            link: SECRET_LINK,
          };
        },
      },
    );
    assert.equal(seen.confirm, true);
    assert.equal(seen.recipient, "U0EXAMPLE01");
    assert.equal(seen.lockSeconds, 180);
    assert.equal(seen.rpcUrl, "https://api.devnet.solana.com");
    const body = publicE2eResult(result);
    assert.equal(body.account, ACCOUNT);
    assert.equal(body.payer, "G42B11M2rMDFpUT2iAfCnJcMDXiXaMMpPHdWe3DvqxhM");
    assert.equal(JSON.stringify(body).includes("SUPERSECRET"), false);
    assert.equal(redactText(SECRET_LINK).includes("SUPERSECRET"), false);
  });
});
