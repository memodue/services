/** Env-only config. Refuse mainnet RPC URLs. Keypairs are paths, never values. */
import { invalid } from "./core.mjs";

export function assertDevnetRpc(rpcUrl) {
  if (rpcUrl != null && String(rpcUrl).trim() !== "" && /mainnet/i.test(String(rpcUrl))) {
    throw invalid("MEMODUE_RPC_URL looks like a mainnet endpoint. This package is devnet (test network) only.", "MAINNET_REFUSED");
  }
}

export function loadConfig(env = process.env) {
  const rpcUrl = env.MEMODUE_RPC_URL ? String(env.MEMODUE_RPC_URL).trim() : null;
  assertDevnetRpc(rpcUrl);
  return {
    rpcUrl: rpcUrl || null,
    keypairPath: env.MEMODUE_KEYPAIR ? String(env.MEMODUE_KEYPAIR).trim() : null,
    readerKeypairPath: env.MEMODUE_READER_KEYPAIR ? String(env.MEMODUE_READER_KEYPAIR).trim() : null,
    serverUrl: env.BIDBOX_SERVER_URL ? String(env.BIDBOX_SERVER_URL).trim() : null,
    dataDir: env.BIDBOX_DIR ? String(env.BIDBOX_DIR).trim() : "./bidbox-data",
  };
}
