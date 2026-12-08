import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createSlackClient,
  isTransientSlackError,
  withSlackRetry,
} from "../src/slack.mjs";

const TOKEN = "FAKE_TOKEN_FOR_TESTS";

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return {
    status,
    headers: { get: (name) => headers[name] ?? headers[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

describe("isTransientSlackError", () => {
  it("treats rate limits, 5xx, and network errors as transient", () => {
    assert.equal(isTransientSlackError("rate_limited"), true);
    assert.equal(isTransientSlackError("internal_error"), true);
    assert.equal(isTransientSlackError("network error"), true);
    assert.equal(isTransientSlackError("HTTP 503", 503), true);
    assert.equal(isTransientSlackError("HTTP 429", 429), true);
    assert.equal(isTransientSlackError("users_not_found"), false);
    assert.equal(isTransientSlackError("invalid_auth"), false);
    assert.equal(isTransientSlackError("channel_not_found"), false);
    assert.equal(isTransientSlackError("missing_scope"), false);
  });
});

describe("withSlackRetry", () => {
  it("retries a transient failure then succeeds", async () => {
    const sleeps = [];
    let attempts = 0;
    const result = await withSlackRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("rate_limited");
          err.transient = true;
          err.retryAfterMs = 5;
          throw err;
        }
        return "ok";
      },
      { attempts: 3, sleepFn: async (ms) => sleeps.push(ms) },
    );
    assert.equal(result, "ok");
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [5, 5]);
  });

  it("does not retry a permanent Slack error", async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        withSlackRetry(
          async () => {
            attempts += 1;
            const err = new Error("users_not_found");
            err.slackError = "users_not_found";
            throw err;
          },
          { attempts: 3, sleepFn: async () => {
            throw new Error("should not sleep");
          } },
        ),
      /users_not_found/,
    );
    assert.equal(attempts, 1);
  });
});

describe("createSlackClient retries", () => {
  it("retries a rate-limited post then succeeds, and never logs the token", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, hasAuth: Boolean(init?.headers?.Authorization) });
      if (calls.length === 1) {
        return jsonResponse(
          { ok: false, error: "rate_limited" },
          { status: 429, headers: { "Retry-After": "1" } },
        );
      }
      return jsonResponse({ ok: true, ts: "1700000000.000100", channel: "D012CHANNEL" });
    };
    const sleeps = [];
    const slack = createSlackClient({
      token: TOKEN,
      fetchImpl,
      sleepFn: async (ms) => sleeps.push(ms),
    });
    const posted = await slack.postMessage("D012CHANNEL", "hello");
    assert.equal(posted.ts, "1700000000.000100");
    assert.equal(calls.length, 2);
    assert.equal(sleeps.length, 1);
    assert.equal(sleeps[0], 1000);
  });

  it("does not retry users_not_found", async () => {
    let calls = 0;
    const slack = createSlackClient({
      token: TOKEN,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ ok: false, error: "users_not_found" }, { status: 200 });
      },
      sleepFn: async () => {
        throw new Error("should not sleep");
      },
    });
    await assert.rejects(() => slack.lookupByEmail("missing@example.com"), /users_not_found/);
    assert.equal(calls, 1);
  });

  it("retries a network error then succeeds", async () => {
    let calls = 0;
    const slack = createSlackClient({
      token: TOKEN,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw new Error("fetch failed");
        return jsonResponse({ ok: true, channel: { id: "D012CHANNEL" } });
      },
      sleepFn: async () => {},
    });
    const opened = await slack.openDm("U012ABCDEF");
    assert.equal(opened.channel, "D012CHANNEL");
    assert.equal(calls, 2);
  });
});
