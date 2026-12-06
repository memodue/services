/**
 * Local files for one quote round. Links and opened bids are written 0600 in 0700 directories.
 * Layout:  <dir>/<quoteRoundId>/receipts/<account>.json
 *          <dir>/<quoteRoundId>/links/<account>.link   (SECRET: never print)
 *          <dir>/<quoteRoundId>/opened.json            (bid plaintext, 0600)
 */
import { mkdir, readFile, readdir, chmod, stat, open, link, rename, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { resolve, join, dirname, basename } from "node:path";
import { invalid, assertQuoteRound } from "./core.mjs";

const NAME = /^[A-Za-z0-9_-]{8,64}$/;

export function quoteRoundDir(baseDir, quoteRound) {
  assertQuoteRound(quoteRound);
  if (!NAME.test(quoteRound.quoteRoundId)) throw invalid("quoteRoundId has unsafe characters");
  return resolve(baseDir, quoteRound.quoteRoundId);
}

async function ensureDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

/**
 * Atomic write: data goes to a temp file in the same directory (0600), is fsynced, then
 * published. An exclusive create uses link(), which fails with EEXIST if the target exists, so
 * two writers can never both win and a reader never sees a half-written file. An overwrite
 * uses rename(), which replaces the target in one step. A crash leaves at most a stray temp file.
 */
/** Codes that mean this file system cannot hard-link, so we fall back to an exclusive create. */
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EXDEV"]);

/**
 * Injected file ops, for tests. Production uses the node:fs/promises functions of the same names.
 * A test can make `link` fail with EPERM/ENOTSUP/EXDEV to exercise the exclusive-create fallback.
 */
export const fsOps = { open, link, rename, unlink, chmod };

/**
 * Atomic write: data goes to a temp file in the same directory, is fsynced, then published.
 * An exclusive create prefers link() (fails with EEXIST if the target exists, so two writers can
 * never both win and a reader never sees a half-written file). If link() is not supported
 * (EPERM, ENOTSUP, EXDEV), it reserves the final path with open(path, "wx") and then rename()s
 * the already-synced temp over it, so a reader does not see a half-written payload. If that
 * rename is also unsupported, it writes the bytes into the reserved path and fsyncs. On any
 * failure after the path was reserved, the dest is unlinked (ENOENT ignored) so a retry can
 * succeed and a partial file is not left behind. An overwrite uses rename(). A crash leaves at
 * most a stray temp, or an empty reserved dest that a retry will refuse with EEXIST only if the
 * process died after reserve and before the cleanup (the retry-safe path is the failure cleanup).
 */
export async function atomicWrite(path, data, { overwrite = false, mode = 0o600 } = {}) {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${randomBytes(6).toString("hex")}`);
  const handle = await fsOps.open(tmp, "wx", mode);
  try {
    await handle.writeFile(data, { encoding: "utf8" });
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (overwrite) {
      await fsOps.rename(tmp, path);
    } else {
      try {
        await fsOps.link(tmp, path);
        await fsOps.unlink(tmp);
      } catch (err) {
        if (!LINK_UNSUPPORTED.has(err.code)) throw err;
        await publishWithoutLink(tmp, path, data, mode);
      }
    }
  } catch (err) {
    await fsOps.unlink(tmp).catch(() => {});
    throw err;
  }
  await fsOps.chmod(path, mode);
  return path;
}

/** Ignore ENOENT (and only ENOENT) so a cleanup never hides the original error. */
async function unlinkIgnoreMissing(path) {
  try {
    await fsOps.unlink(path);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

/**
 * Exclusive publish when hard-link is not available. Reserve the dest name, then rename the
 * already-synced temp over it. If rename also fails, write into the reserved path. Any failure
 * after the reserve unlinks the dest so a later retry is not blocked by a partial file.
 */
async function publishWithoutLink(tmp, path, data, mode) {
  let reserved = false;
  try {
    const dest = await fsOps.open(path, "wx", mode);
    reserved = true;
    await dest.close();
    try {
      await fsOps.rename(tmp, path);
      return;
    } catch {
      // Same-directory rename is usual even when link() is not. If it is not, write in place.
      const out = await fsOps.open(path, "w", mode);
      try {
        await out.writeFile(data, { encoding: "utf8" });
        await out.sync();
      } finally {
        await out.close();
      }
      await unlinkIgnoreMissing(tmp);
    }
  } catch (err) {
    if (reserved) {
      try {
        await unlinkIgnoreMissing(path);
      } catch {
        // Keep the original error; a dest unlink failure must not hide the write failure.
      }
    }
    throw err;
  }
}

async function writePrivate(path, data, { overwrite = false } = {}) {
  return atomicWrite(path, data, { overwrite, mode: 0o600 });
}

function accountName(account) {
  if (!NAME.test(account)) throw invalid("account has unsafe characters");
  return account;
}

export async function saveLink(baseDir, quoteRound, account, link) {
  const dir = join(quoteRoundDir(baseDir, quoteRound), "links");
  await ensureDir(dir);
  return writePrivate(join(dir, `${accountName(account)}.link`), String(link).trim());
}

export async function readLinkFor(baseDir, quoteRound, account) {
  const path = join(quoteRoundDir(baseDir, quoteRound), "links", `${accountName(account)}.link`);
  return (await readFile(path, "utf8")).trim();
}

export function linkPathFor(baseDir, quoteRound, account) {
  return join(quoteRoundDir(baseDir, quoteRound), "links", `${accountName(account)}.link`);
}

export async function saveReceipt(baseDir, quoteRound, receipt, { overwrite = false } = {}) {
  const dir = join(quoteRoundDir(baseDir, quoteRound), "receipts");
  await ensureDir(dir);
  return writePrivate(join(dir, `${accountName(receipt.account)}.json`), `${JSON.stringify(receipt, null, 2)}\n`, { overwrite });
}

async function readReceiptDir(dir) {
  let names = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const out = [];
  for (const n of names) {
    const path = join(dir, n);
    let parsed = null;
    try {
      parsed = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") continue;
      parsed = null;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.account === "string") {
      out.push(parsed);
      continue;
    }
    // Unparseable or wrong-shaped: move it aside so one bad file cannot break every request.
    await rename(path, `${path}.corrupt-${Math.floor(Date.now() / 1000)}`).catch(() => {});
  }
  return out;
}

export async function listReceipts(baseDir, quoteRound) {
  return readReceiptDir(join(quoteRoundDir(baseDir, quoteRound), "receipts"));
}

export async function listReceiptsById(baseDir, quoteRoundId) {
  if (!NAME.test(quoteRoundId)) throw invalid("quoteRoundId has unsafe characters");
  return readReceiptDir(join(resolve(baseDir), quoteRoundId, "receipts"));
}

export async function saveOpened(baseDir, quoteRound, opened) {
  const dir = quoteRoundDir(baseDir, quoteRound);
  await ensureDir(dir);
  return writePrivate(join(dir, "opened.json"), `${JSON.stringify(opened, null, 2)}\n`, { overwrite: true });
}

export async function loadOpened(baseDir, quoteRound) {
  try {
    return JSON.parse(await readFile(join(quoteRoundDir(baseDir, quoteRound), "opened.json"), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}


export async function saveQuoteRound(baseDir, quoteRound) {
  const dir = quoteRoundDir(baseDir, quoteRound);
  await ensureDir(dir);
  const path = join(dir, "quote-round.json");
  await writeJson(path, quoteRound);
  return path;
}

export async function loadQuoteRoundFile(baseDir, quoteRoundId) {
  if (!NAME.test(quoteRoundId)) throw invalid("quoteRoundId has unsafe characters");
  return assertQuoteRound(await readJson(join(resolve(baseDir), quoteRoundId, "quote-round.json")));
}

/** Directory names under BIDBOX_DIR that look like quote-round ids. */
export async function listQuoteRoundIds(baseDir) {
  let ents = [];
  try {
    ents = await readdir(resolve(baseDir), { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return ents
    .filter((e) => e.isDirectory() && NAME.test(e.name))
    .map((e) => e.name)
    .sort();
}

/** True if a link file exists. Does not read its contents. */
export async function linkExists(baseDir, quoteRound, account) {
  try {
    await stat(linkPathFor(baseDir, quoteRound, account));
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

export async function writeJson(path, value) {
  await mkdir(resolve(path, ".."), { recursive: true });
  await atomicWrite(resolve(path), `${JSON.stringify(value, null, 2)}\n`, { overwrite: true, mode: 0o644 });
}

export async function readJson(path) {
  return JSON.parse(await readFile(resolve(path), "utf8"));
}
