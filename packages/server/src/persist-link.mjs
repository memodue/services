/**
 * Write a sealed note link to MEMODUE_LINK_DIR (mode 600, dir 700).
 * Used when Slack sealing is on, so a failed DM still leaves a file on the disk.
 * Never logs the link or #k= fragment.
 */
import { resolveLinkOut, writeSecretFile } from "../../slack-dm-sender/src/files.mjs";

export function persistLink(link, { linkDir, env = process.env, account = null } = {}) {
  if (typeof link !== "string" || !link.includes("#")) {
    const err = new Error("persistLink: missing note link");
    err.code = "LINK_MISSING";
    throw err;
  }
  const path = resolveLinkOut({ linkDir, env });
  writeSecretFile(path, link, { label: "link file" });
  return { path, account: account || null };
}
