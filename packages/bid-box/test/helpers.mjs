import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuoteRound } from "../src/core.mjs";

export const REQUESTER = "9BYyy5ysz5tkPKX6qyexYDcC1Nf3kX258q7i6SGfMkmU";
export const BIDDER_A = "G42B11M2rMDFpUT2iAfCnJcMDXiXaMMpPHdWe3DvqxhM";
export const BIDDER_B = "Vote111111111111111111111111111111111111111";
export const NOW = 1_800_000_000;
export const SECRET_FRAGMENT = "k=SECRETKEYPART123456789abcdefghijklmnopqrstuvw";

export const tmp = () => mkdtemp(join(tmpdir(), "bidbox-"));

export function quoteRound(extra = {}, now = NOW) {
  return createQuoteRound({ requester: REQUESTER, revealAt: now + 600, rules: { win: "lowest", currency: "SOL" }, nowUnix: now, ...extra });
}

export const keypair = (wallet) => ({ publicKey: { toBase58: () => wallet } });

/** A stub createAgentNote that records calls and returns a deterministic note. */
export function stubCreate(a, { bidderWallet = BIDDER_A, unlockOffset = 0, counter = { n: 0 } } = {}) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    counter.n += 1;
    const account = `Note${String(counter.n).replace(/0/g, "z")}${"1".repeat(31)}`;
    return {
      account,
      link: `https://devnet.memodue.com/read.html?account=${account}#${SECRET_FRAGMENT}&g=GATEWRAP&r=${a.requester}`,
      unlockUnix: a.revealAtUnix + unlockOffset,
      expiryUnix: a.revealAtUnix + 86400,
      programId: "AQXQkQQ9ot5habVHuM9gtGnqL8kpud1ufavgwxZkDExE",
      signatures: [`Sg${account}${"2".repeat(40)}`],
      _bidder: bidderWallet,
    };
  };
  fn.calls = calls;
  return fn;
}

/** A real ed25519 wallet for signature tests: Solana-style 64-byte secret key and base58 address. */
export async function realWallet() {
  const { generateKeyPairSync } = await import("node:crypto");
  const { base58Encode } = await import("../src/delivery.mjs");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { secretKey: Buffer.concat([seed, pub]), wallet: base58Encode(pub) };
}

export const MEMODUE_PROGRAM = "AQXQkQQ9ot5habVHuM9gtGnqL8kpud1ufavgwxZkDExE";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/** A getTransaction result shaped like a real MemoDue create: System createAccount + program begin. */
export async function createTx({ wallet, account, blockTime = NOW + 10, slot = 3, program = MEMODUE_PROGRAM, extra = {} }) {
  const { base58Decode } = await import("../src/delivery.mjs");
  const data = Buffer.alloc(52);
  data.writeUInt32LE(0, 0);
  data.writeBigUInt64LE(2_000_000n, 4);
  data.writeBigUInt64LE(300n, 12);
  base58Decode(program).copy(data, 20);
  return {
    err: null,
    accountKeys: [wallet, account, program, SYSTEM_PROGRAM],
    feePayer: wallet,
    blockTime,
    slot,
    instructions: [
      { programId: SYSTEM_PROGRAM, accounts: [wallet, account], data },
      { programId: program, accounts: [account, wallet, "FeeCfg11111111111111111111111111111111111"], data: Buffer.from([0]) },
    ],
    ...extra,
  };
}

/** A noteStatus result for a note owned by the MemoDue program. */
export function noteStatusFor(a, extra = {}) {
  return { exists: true, complete: true, readerBound: true, unlockUnix: a.revealAtUnix, expiryUnix: a.revealAtUnix + 86400, takedown: "none", phase: "waiting", createdUnix: NOW, programId: MEMODUE_PROGRAM, ...extra };
}
