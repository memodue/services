/**
 * Secret-safe file helpers: mode 0600, never overwrite, never follow symlinks.
 * Used for the note link, the opened secret, and generated keypairs.
 */
import { randomBytes } from "node:crypto";
import { constants, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function fileError(message, code = "FILE_OUT_INVALID") {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

/**
 * Check an output path before anything is signed or paid.
 * The file must not exist (no overwrite), its folder must exist, and it must not be a symlink.
 */
export function checkOutPath(path, label = "output file") {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) {
    throw fileError(`${label} is required: a file path. Nothing was signed or paid.`);
  }
  const full = resolve(path);
  let parent;
  try {
    parent = statSync(dirname(full));
  } catch {
    throw fileError(`${label}: the folder ${dirname(full)} does not exist. Nothing was signed or paid.`);
  }
  if (!parent.isDirectory()) throw fileError(`${label}: ${dirname(full)} is not a folder. Nothing was signed or paid.`);
  try {
    lstatSync(full);
    throw fileError(`${label} already exists; choose a path that does not exist. Nothing was signed or paid.`);
  } catch (err) {
    if (err.code === "FILE_OUT_INVALID") throw err;
    if (err.code !== "ENOENT") throw fileError(`${label} cannot be used (${err.code ?? "error"}). Nothing was signed or paid.`);
  }
  return full;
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

/** Read a secret from a file. Refuses files readable by group/other. */
export function readSecretFile(path, { label = "secret file", allowLoose = false } = {}) {
  let st;
  try {
    st = statSync(path);
  } catch {
    throw fileError(`${label} could not be read`, "FILE_IN_INVALID");
  }
  if (!st.isFile()) throw fileError(`${label} is not a regular file`, "FILE_IN_INVALID");
  if (!allowLoose && (st.mode & 0o077) !== 0) {
    throw fileError(
      `${label} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it first`,
      "FILE_IN_INSECURE",
    );
  }
  return readFileSync(path, "utf8");
}
