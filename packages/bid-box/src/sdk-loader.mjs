/**
 * Load the official MemoDue SDK from a fetched vendor copy. No binaries are committed.
 * Order: MEMODUE_TOOLS_SDK, this package's vendor/, then a sibling package's vendor/.
 * Pinned SHA-256 of https://devnet.memodue.com/downloads/memodue-agent-tools.tar.gz (Apache-2.0, NOTICE: Copyright 2026 Mako Flux Pty Limited).
 */
export const EXPECTED_TOOLS_SHA256 = "8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d";
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const REL = "vendor/memodue-agent-tools/agent/sdk.mjs";
export const VENDOR_SDK = resolve(here, "..", REL);
const SIBLINGS = ["slack-dm-sender"].map((p) => resolve(here, "../..", p, REL));

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function resolveSdkPath(explicit = process.env.MEMODUE_TOOLS_SDK) {
  if (explicit) return explicit;
  for (const p of [VENDOR_SDK, ...SIBLINGS]) if (await exists(p)) return p;
  return VENDOR_SDK;
}

export async function loadOfficialSdk(sdkPath) {
  const path = sdkPath || (await resolveSdkPath());
  if (!(await exists(path))) {
    const err = new Error(`Official MemoDue SDK not found at ${path}. Run npm run fetch-tools in packages/bid-box (checks the pinned SHA-256 and the published .sha256, then npm ci --ignore-scripts).`);
    err.code = "SDK_NOT_FETCHED";
    throw err;
  }
  const sdk = await import(pathToFileURL(path).href);
  const rpc = await import(pathToFileURL(resolve(dirname(path), "rpc.mjs")).href);
  return { sdk, connectAgentRpc: rpc.connectAgentRpc, sdkPath: path };
}
