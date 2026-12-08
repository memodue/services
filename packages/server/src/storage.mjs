/**
 * Storage for bid-box files and Slack DM link files.
 * Today this is a disk layout (BIDBOX_DIR, MEMODUE_LINK_DIR) so a 1 GB Render
 * disk can persist them. The surface is small so a later Postgres or Key Value
 * adapter can be swapped in without changing HTTP routes. That alternative is
 * not built here.
 */
import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";

export const STORAGE_KIND_DISK = "disk";

export function createDiskStorage({ bidboxDir, linkDir } = {}) {
  const bidbox = resolve(bidboxDir || "./bidbox-data");
  const links = resolve(linkDir || "./slack-dm-links");
  return {
    kind: STORAGE_KIND_DISK,
    /** Paths existing packages already use via env. */
    paths: { bidboxDir: bidbox, linkDir: links },
    async ensure() {
      await mkdir(bidbox, { recursive: true, mode: 0o700 });
      await mkdir(links, { recursive: true, mode: 0o700 });
      return { bidboxDir: bidbox, linkDir: links };
    },
    async health() {
      const check = async (dir) => {
        try {
          await access(dir, constants.R_OK | constants.W_OK);
          return "ok";
        } catch (err) {
          return err.code === "ENOENT" ? "missing" : "error";
        }
      };
      return { kind: STORAGE_KIND_DISK, bidbox: await check(bidbox), links: await check(links) };
    },
  };
}

/** Factory used by the server. kind=disk is the only implementation today. */
export function createStorage(config = {}) {
  const kind = config.storageKind || STORAGE_KIND_DISK;
  if (kind !== STORAGE_KIND_DISK) {
    const err = new Error(`storage kind ${kind} is not implemented`);
    err.code = "STORAGE_UNSUPPORTED";
    throw err;
  }
  return createDiskStorage({ bidboxDir: config.bidboxDir, linkDir: config.linkDir });
}
