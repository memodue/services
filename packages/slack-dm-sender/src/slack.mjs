/**
 * Thin Slack Web API client (users.lookupByEmail, conversations.open, chat.postMessage).
 * Injectable fetch for tests. Never logs request bodies (they may contain a note link).
 */
import { redactText } from "./redact.mjs";

const SLACK_API = "https://slack.com/api";

function slackError(method, detail) {
  const err = new Error(`SLACK_API_ERROR: ${method} failed: ${redactText(detail || "unknown")}`);
  err.code = "SLACK_API_ERROR";
  return err;
}

export const SLACK_RETRY_ATTEMPTS = 3;
export const SLACK_RETRY_BASE_MS = 200;

const TRANSIENT_SLACK_ERRORS = new Set([
  "rate_limited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);

export function isTransientSlackError(detail, httpStatus = null) {
  if (httpStatus === 429 || (httpStatus != null && httpStatus >= 500)) return true;
  const d = String(detail || "").toLowerCase();
  if (!d) return false;
  if ([...TRANSIENT_SLACK_ERRORS].some((code) => d === code || d.includes(code))) return true;
  return /network error|fetch failed|econnreset|etimedout|econnrefused|socket hang up/.test(d);
}

function wait(ms, sleepFn) {
  const fn = sleepFn || ((t) => new Promise((resolve) => setTimeout(resolve, t)));
  return fn(ms);
}

export async function withSlackRetry(run, { attempts = SLACK_RETRY_ATTEMPTS, sleepFn = null, retryDelayMs = SLACK_RETRY_BASE_MS } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await run(i);
    } catch (err) {
      lastErr = err;
      const transient = err?.transient === true || isTransientSlackError(err?.slackError || err?.message, err?.httpStatus);
      if (!transient || i === attempts) throw err;
      const waitMs = Number(err.retryAfterMs) > 0 ? Number(err.retryAfterMs) : retryDelayMs * 2 ** (i - 1);
      await wait(waitMs, sleepFn);
    }
  }
  throw lastErr;
}

export function createSlackClient({
  token,
  fetchImpl = globalThis.fetch,
  sleepFn = null,
  retryAttempts = SLACK_RETRY_ATTEMPTS,
} = {}) {
  if (!token) {
    const err = new Error("Set SLACK_BOT_TOKEN in the environment. Never pass a token as a tool argument.");
    err.code = "needs-slack-token";
    throw err;
  }
  if (typeof fetchImpl !== "function") {
    const err = new Error("fetch is not available");
    err.code = "NO_FETCH";
    throw err;
  }

  async function api(method, { json, form } = {}) {
    const headers = { Authorization: `Bearer ${token}` };
    let body;
    if (form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form).toString();
    } else {
      headers["Content-Type"] = "application/json; charset=utf-8";
      body = JSON.stringify(json ?? {});
    }
    return withSlackRetry(
      async () => {
        let res;
        try {
          res = await fetchImpl(`${SLACK_API}/${method}`, { method: "POST", headers, body });
        } catch (cause) {
          const err = slackError(method, cause?.message || "network error");
          err.transient = true;
          throw err;
        }
        let data = null;
        try {
          data = await res.json();
        } catch {
          const err = slackError(method, `HTTP ${res.status}`);
          err.httpStatus = res.status;
          err.transient = isTransientSlackError(`HTTP ${res.status}`, res.status);
          throw err;
        }
        if (!data?.ok) {
          const err = slackError(method, data?.error || `HTTP ${res.status}`);
          err.slackError = data?.error || null;
          err.httpStatus = res.status;
          err.transient = isTransientSlackError(data?.error, res.status);
          if (err.transient) {
            const retryAfter = res.headers?.get?.("Retry-After");
            if (retryAfter && Number(retryAfter) > 0) err.retryAfterMs = Number(retryAfter) * 1000;
          }
          throw err;
        }
        return data;
      },
      { attempts: retryAttempts, sleepFn },
    );
  }

  return {
    async lookupByEmail(email) {
      const data = await api("users.lookupByEmail", { form: { email } });
      const id = data?.user?.id;
      if (!id) throw slackError("users.lookupByEmail", "no user id in response");
      return { id, name: data.user.name || null };
    },
    async openDm(userId) {
      const data = await api("conversations.open", { json: { users: userId } });
      const channel = data?.channel?.id;
      if (!channel) throw slackError("conversations.open", "no channel id in response");
      return { channel };
    },
    async postMessage(channel, text, { blocks } = {}) {
      const json = { channel, text, unfurl_links: false, unfurl_media: false };
      if (blocks) json.blocks = blocks;
      const data = await api("chat.postMessage", { json });
      if (!data?.ts) throw slackError("chat.postMessage", "no message ts in response");
      return { channel: data.channel || channel, ts: data.ts };
    },
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USER_ID_RE = /^[UW][A-Z0-9]{8,}$/i;

export function looksLikeEmail(value) {
  return typeof value === "string" && EMAIL_RE.test(value.trim());
}

export function looksLikeSlackUserId(value) {
  return typeof value === "string" && USER_ID_RE.test(value.trim());
}

export async function resolveSlackUser(slack, recipient) {
  const raw = typeof recipient === "string" ? recipient.trim() : "";
  if (!raw) {
    const err = new Error("INVALID_ARGUMENT: Slack recipient is required (user id or email)");
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
  if (looksLikeEmail(raw)) {
    return slack.lookupByEmail(raw);
  }
  if (looksLikeSlackUserId(raw)) {
    return { id: raw, name: null };
  }
  const err = new Error("INVALID_ARGUMENT: Slack recipient must be a user id (U… / W…) or an email");
  err.code = "INVALID_ARGUMENT";
  throw err;
}

export { formatDmText, formatDmPayload, toHumanReadLink, slackReadLink } from "./dm-text.mjs";
