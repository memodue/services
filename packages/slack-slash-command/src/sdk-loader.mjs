/**
 * Load the official MemoDue SDK from a fetched vendor copy. No binaries are committed.
 * Pinned SHA-256 of https://devnet.memodue.com/downloads/memodue-agent-tools.tar.gz (Apache-2.0, NOTICE: Copyright 2026 Mako Flux Pty Limited).
 */
export const EXPECTED_TOOLS_SHA256 = "8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d";
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const VENDOR_SDK = resolve(here, "../vendor/memodue-agent-tools/agent/sdk.mjs");

export async function loadOfficialSdk(sdkPath = process.env.MEMODUE_TOOLS_SDK || VENDOR_SDK) {
  try {
    await access(sdkPath);
  } catch {
    const err = new Error(
      `Official MemoDue SDK not found at ${sdkPath}. Run npm run fetch-tools in packages/slack-slash-command (checks the pinned SHA-256 and the published .sha256, then npm ci --ignore-scripts).`,
    );
    err.code = "SDK_NOT_FETCHED";
    throw err;
  }
  return import(pathToFileURL(sdkPath).href);
}
