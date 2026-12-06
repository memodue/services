/**
 * In-memory sliding-window rate limiter, keyed by Slack user id.
 */
export function createRateLimiter({ windowMs = 10 * 60 * 1000, max = 5, now = () => Date.now() } = {}) {
  const hits = new Map();

  function prune(id, t) {
    const list = (hits.get(id) || []).filter((ts) => t - ts < windowMs);
    if (list.length) hits.set(id, list);
    else hits.delete(id);
    return list;
  }

  return {
    check(userId) {
      const t = now();
      const list = prune(String(userId), t);
      if (list.length >= max) {
        const retryAfterMs = windowMs - (t - list[0]);
        return { ok: false, retryAfterSecs: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
      }
      return { ok: true, remaining: max - list.length };
    },
    hit(userId) {
      const t = now();
      const list = prune(String(userId), t);
      if (list.length >= max) {
        const retryAfterMs = windowMs - (t - list[0]);
        return { ok: false, retryAfterSecs: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
      }
      list.push(t);
      hits.set(String(userId), list);
      return { ok: true, remaining: max - list.length };
    },
    reset() {
      hits.clear();
    },
  };
}

export const DEFAULT_COMMAND_LIMIT = { windowMs: 10 * 60 * 1000, max: 10 };
export const DEFAULT_SEAL_LIMIT = { windowMs: 10 * 60 * 1000, max: 3 };
