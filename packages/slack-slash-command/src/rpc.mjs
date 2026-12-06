/**
 * Refuse mainnet (and other unsafe) MemoDue RPC URLs. Devnet only.
 */
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function assertDevnetRpcUrl(rpcUrl) {
  if (typeof rpcUrl !== "string" || rpcUrl.trim() === "") {
    const err = new Error("invalid RPC URL: empty");
    err.code = "INVALID_RPC";
    throw err;
  }
  const trimmed = rpcUrl.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes("mainnet")) {
    const err = new Error("REFUSE_MAINNET: refusing mainnet RPC URL");
    err.code = "REFUSE_MAINNET";
    throw err;
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    const err = new Error("invalid RPC URL");
    err.code = "INVALID_RPC";
    throw err;
  }
  if (url.username || url.password) {
    const err = new Error("invalid RPC URL: credentials in the URL are refused");
    err.code = "INVALID_RPC";
    throw err;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol === "http:") {
    if (!LOOPBACK.has(host)) {
      const err = new Error("invalid RPC URL: http is allowed only for localhost");
      err.code = "INVALID_RPC";
      throw err;
    }
  } else if (url.protocol !== "https:") {
    const err = new Error("invalid RPC URL: https only");
    err.code = "INVALID_RPC";
    throw err;
  }
  if (host.includes("mainnet")) {
    const err = new Error("REFUSE_MAINNET: refusing mainnet RPC URL");
    err.code = "REFUSE_MAINNET";
    throw err;
  }
  return url;
}

export function optionalDevnetRpcUrl(rpcUrl) {
  if (rpcUrl == null || String(rpcUrl).trim() === "") return null;
  assertDevnetRpcUrl(rpcUrl);
  return String(rpcUrl).trim();
}
