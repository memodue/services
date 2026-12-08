/**
 * Secret-safe file helpers: mode 0600 files, mode 0700 dirs, never overwrite, never follow symlinks.
 * Adapted from packages/key-release/src/files.mjs so this package stays independent
 * (key-release already imports this package for resendDm).
 */
import { randomBytes } from "node:crypto";
import { constants, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

function fileError(message, code = "FILE_OUT_INVALID") {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

export function defaultLinkDir({ env = process.env, home = homedir() } = {}) {
  const fromEnv = env?.MEMODUE_LINK_DIR ? String(env.MEMODUE_LINK_DIR).trim() : "";
  if (fromEnv) return resolve(fromEnv);
  return join(home, ".secrets", "memodue-slack-dm");
}

/**
 * Create `dir` (and any missing parents) with mode 0700. Existing parents are left as they are.
 * The leaf directory is chmod'd 0700 and must not be group/world-accessible.
 */
export function ensureSecretDir(dir, { label = "link directory" } = {}) {
  if (typeof dir !== "string" || !dir.trim() || dir.includes("\0")) {
    throw fileError(`${label} is required: a directory path.`);
  }
  const full = resolve(dir);
  const missing = [];
  let cursor = full;
  while (true) {
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw fileError(`${label} cannot be used (${err.code ?? "error"}).`);
      }
      missing.push(cursor);
      const parent = dirname(cursor);
      if (parent === cursor) throw fileError(`${label}: cannot create ${full}.`);
      cursor = parent;
      continue;
    }
    if (st.isSymbolicLink()) throw fileError(`${label}: ${cursor} is a symlink.`);
    if (!st.isDirectory()) throw fileError(`${label}: ${cursor} is not a folder.`);
    break;
  }
  for (const d of missing.reverse()) {
    mkdirSync(d, { mode: 0o700 });
    chmodSync(d, 0o700);
  }
  chmodSync(full, 0o700);
  const st = statSync(full);
  if (!st.isDirectory()) throw fileError(`${label}: ${full} is not a folder.`);
  if ((st.mode & 0o077) !== 0) {
    throw fileError(
      `${label} is accessible by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 700 it first.`,
      "FILE_OUT_INSECURE",
    );
  }
  return full;
}

/**
 * Check an output path before anything is signed or paid.
 * The file must not exist (no overwrite). If the folder is missing it is created mode 0700.
 * Existing folders are not chmod'd (so an explicit --link-out under /tmp still works).
 */
export function checkOutPath(path, label = "output file") {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) {
    throw fileError(`${label} is required: a file path. Nothing was signed or paid.`);
  }
  const full = resolve(path);
  try {
    lstatSync(full);
    throw fileError(`${label} already exists; choose a path that does not exist. Nothing was signed or paid.`);
  } catch (err) {
    if (err.code === "FILE_OUT_INVALID") throw err;
    if (err.code !== "ENOENT") throw fileError(`${label} cannot be used (${err.code ?? "error"}). Nothing was signed or paid.`);
  }
  const parent = dirname(full);
  let parentStat;
  try {
    parentStat = lstatSync(parent);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw fileError(`${label}: the folder ${parent} cannot be used (${err.code ?? "error"}). Nothing was signed or paid.`);
    }
    ensureSecretDir(parent, { label: `${label} folder` });
    return full;
  }
  if (parentStat.isSymbolicLink()) {
    throw fileError(`${label}: the folder ${parent} is a symlink. Nothing was signed or paid.`);
  }
  if (!parentStat.isDirectory()) {
    throw fileError(`${label}: ${parent} is not a folder. Nothing was signed or paid.`);
  }
  return full;
}

/** Pick and reserve a link-out path. `linkOut` wins; otherwise a new file under `linkDir` or the default dir. */
export function resolveLinkOut({ linkOut = null, linkDir = null, env = process.env } = {}) {
  if (linkOut != null && String(linkOut).trim() !== "") {
    return checkOutPath(String(linkOut).trim(), "linkOut");
  }
  const dir = ensureSecretDir(linkDir || defaultLinkDir({ env }), { label: "linkDir" });
  const name = `note-${Date.now()}-${randomBytes(4).toString("hex")}.link`;
  return checkOutPath(join(dir, name), "linkOut");
}

/** Write `contents` to a new file with mode 0600. Fails if the path exists. */
export function writeSecretFile(path, contents, { label = "output file" } = {}) {
  if (constants.O_NOFOLLOW === undefined) throw fileError("this platform has no O_NOFOLLOW support");
  const full = checkOutPath(path, label);
  const tmp = join(dirname(full), `.${basename(full)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw fileError(`${label} must be a regular file`);
    writeFileSync(fd, contents);
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
  closeSync(fd);
  try {
    linkSync(tmp, full); // atomic, fails with EEXIST rather than overwriting
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    if (err.code === "EEXIST") throw fileError(`${label} already exists; choose a path that does not exist.`);
    throw err;
  }
  unlinkSync(tmp);
  return full;
}

/** Read a secret from a file. Refuses files readable by group/other unless allowLoose. */
export function readSecretFile(path, { label = "secret file", allowLoose = false } = {}) {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) {
    throw fileError(`${label} is required: a file path.`, "FILE_IN_INVALID");
  }
  const full = resolve(path);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    throw fileError(`${label} could not be read`, "FILE_IN_INVALID");
  }
  if (st.isSymbolicLink()) throw fileError(`${label} is a symlink`, "FILE_IN_INVALID");
  if (!st.isFile()) throw fileError(`${label} is not a regular file`, "FILE_IN_INVALID");
  if (!allowLoose && (st.mode & 0o077) !== 0) {
    throw fileError(
      `${label} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it first`,
      "FILE_IN_INSECURE",
    );
  }
  return readFileSync(full, "utf8");
}

/** Unlink a regular (non-symlink) file after a successful delivery. Missing files are fine. */
export function removeSecretFile(path, { label = "link file" } = {}) {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) {
    throw fileError(`${label} is required: a file path.`, "FILE_IN_INVALID");
  }
  const full = resolve(path);
  let st;
  try {
    st = lstatSync(full);
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw fileError(`${label} could not be removed (${err.code ?? "error"})`, "FILE_OUT_INVALID");
  }
  if (st.isSymbolicLink()) throw fileError(`${label} is a symlink; refusing to remove it`, "FILE_OUT_INVALID");
  if (!st.isFile()) throw fileError(`${label} is not a regular file`, "FILE_OUT_INVALID");
  unlinkSync(full);
  return true;
}
