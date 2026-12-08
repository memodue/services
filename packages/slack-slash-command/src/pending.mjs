/**
 * In-memory pending compose submissions. The secret lives here until confirm or expiry,
 * never in logs, and is deleted after use (including after a failed DM).
 */
import { randomBytes } from "node:crypto";

export function createPendingStore({ ttlMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
  const items = new Map();

  function gc() {
    const t = now();
    for (const [id, item] of items) {
      if (t - item.createdAt > ttlMs) items.delete(id);
    }
  }

  return {
    put(record) {
      gc();
      const id = `p_${randomBytes(12).toString("hex")}`;
      items.set(id, { ...record, id, createdAt: now() });
      return id;
    },
    get(id) {
      gc();
      return items.get(id) || null;
    },
    take(id) {
      gc();
      const item = items.get(id) || null;
      if (item) items.delete(id);
      return item;
    },
    delete(id) {
      items.delete(id);
    },
    size() {
      gc();
      return items.size;
    },
    clear() {
      items.clear();
    },
  };
}
