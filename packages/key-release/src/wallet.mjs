/**
 * Solana address checks without extra dependencies.
 * A reader wallet must be a valid ed25519 PUBLIC KEY (on the curve). A program-derived
 * address (off the curve) can never sign, so a note bound to one could never be opened.
 */
import { generateKeyPairSync } from "node:crypto";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(str) {
  let n = 0n;
  for (const ch of String(str)) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error("not base58");
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  for (const ch of String(str)) {
    if (ch === "1") zeros++;
    else break;
  }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
}

export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = `1${out}`;
    else break;
  }
  return out;
}

const P = 2n ** 255n - 19n;
const D = (((-121665n % P) + P) % P * modPow(121666n, P - 2n, P)) % P;

function modPow(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** True if the 32 bytes decode to a point on the ed25519 curve (RFC 8032 section 5.1.3). */
export function isOnCurve(bytes32) {
  if (!bytes32 || bytes32.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes32[i]);
  y &= (1n << 255n) - 1n; // drop the sign bit
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  const x2 = (u * modPow(v, P - 2n, P)) % P;
  if (x2 === 0n) return (bytes32[31] & 0x80) === 0; // x = 0 with sign bit set is invalid
  // x2 is a square iff x2^((p-1)/2) == 1
  return modPow(x2, (P - 1n) / 2n, P) === 1n;
}

/** Returns the validated base58 address, or throws a coded error. */
export function parseReaderWallet(value, name = "readerWallet") {
  const s = typeof value === "string" ? value.trim() : "";
  let bytes;
  try {
    bytes = base58Decode(s);
  } catch {
    bytes = null;
  }
  if (!bytes || bytes.length !== 32) {
    const err = new Error(`INVALID_ARGUMENT: ${name} must be a Solana wallet address (32-byte base58)`);
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
  if (!isOnCurve(bytes)) {
    const err = new Error(
      `READER_NOT_A_WALLET: ${name} is not an ed25519 public key (it looks like a program-derived address). It could never sign a read, so the note could never be opened. Nothing was signed or paid.`,
    );
    err.code = "READER_NOT_A_WALLET";
    throw err;
  }
  return s;
}

/**
 * Generate a Solana-format keypair: returns { address, secretKeyJson }.
 * secretKeyJson is the 64-byte array JSON that `solana-keygen` and the MemoDue tools read.
 * The caller writes it with writeSecretFile and must never print it.
 */
export function generateKeypairJson() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  const seed = Buffer.from(jwk.d, "base64url");
  const pub = Buffer.from(jwk.x, "base64url");
  const secret = Buffer.concat([seed, pub]);
  return { address: base58Encode(pub), secretKeyJson: JSON.stringify([...secret]) };
}
