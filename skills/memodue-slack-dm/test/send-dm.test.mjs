import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import {
  extractLink,
  main,
  parseArgs,
  redactSecrets,
  sendDm,
} from "../send-dm.mjs";

const SECRET = "SUPERSECRETFRAGMENT";
const LINK = `https://devnet.memodue.com/index.html?account=ExampleNote111111111111111111111111#k=${SECRET}`;
const TOKEN = "FAKE_TOKEN_FOR_TESTS";
const USER = "U01234567";
const CHANNEL = "D0TESTCHAN";

function stdinFrom(text) {
  return Readable.from([text]);
}

function capture() {
  let data = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      data += String(chunk);
      cb();
    },
  });
  return { stream, text: () => data };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function mockSlack({ postError = null, lookupError = null, openError = null, includeSecretInError = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({
      href,
      method: init.method ?? "GET",
      body: init.body ? JSON.parse(init.body) : null,
      hasAuth: Boolean(init.headers?.Authorization),
    });
    if (href.includes("users.lookupByEmail")) {
      if (lookupError) {
        return jsonResponse({
          ok: false,
          error: includeSecretInError ? `${lookupError} ${LINK}` : lookupError,
        });
      }
      return jsonResponse({ ok: true, user: { id: USER } });
    }
    if (href.includes("conversations.open")) {
      if (openError) return jsonResponse({ ok: false, error: openError });
      return jsonResponse({ ok: true, channel: { id: CHANNEL } });
    }
    if (href.includes("chat.postMessage")) {
      if (postError) {
        return jsonResponse({
          ok: false,
          error: includeSecretInError ? `${postError} ${LINK}` : postError,
        });
      }
      return jsonResponse({ ok: true, ts: "123.456" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function noFetch() {
  const fetchImpl = async (url) => {
    throw new Error(`fetch should not have been called: ${url}`);
  };
  fetchImpl.called = false;
  return fetchImpl;
}

describe("parseArgs", () => {
  it("accepts --user or --email, not a positional link", () => {
    assert.deepEqual(parseArgs(["--user", USER]), { user: USER, email: null, help: false });
    assert.deepEqual(parseArgs([`--email=reader@example.com`]), {
      user: null,
      email: "reader@example.com",
      help: false,
    });
    assert.throws(() => parseArgs(["--user", USER, LINK]), /stdin/);
    assert.throws(() => parseArgs(["--unknown", "x"]), /unknown flag/);
  });
});

describe("extractLink", () => {
  it("reads a raw link or official create JSON from stdin text", () => {
    assert.equal(extractLink(`\n${LINK}\n`), LINK);
    assert.equal(extractLink(JSON.stringify({ account: "ExampleNote111111111111111111111111", link: LINK }, null, 2)), LINK);
    assert.throws(() => extractLink(""), /empty/);
    assert.throws(
      () => extractLink(JSON.stringify({ link: "(written to /tmp/note.link)" })),
      /link-out/,
    );
  });
});

describe("redactSecrets", () => {
  it("redacts note fragments, k= values and Slack tokens", () => {
    // Slack-shaped example used only as redactor input, not as a bot-token fixture.
    const slackShapedExample = "xoxb-EXAMPLE-NOT-A-REAL-TOKEN";
    const withFragment = redactSecrets(`see ${LINK} with Bearer ${slackShapedExample} and ${slackShapedExample}`);
    assert.equal(withFragment.includes(SECRET), false);
    assert.equal(withFragment.includes("#k="), false);
    assert.equal(withFragment.includes(slackShapedExample), false);
    assert.match(withFragment, /#<redacted>/);
    assert.match(withFragment, /Bearer <redacted>/);

    const queryOnly = redactSecrets("https://devnet.memodue.com/index.html?account=Example&k=" + SECRET);
    assert.equal(queryOnly.includes(SECRET), false);
    assert.match(queryOnly, /k=<redacted>/);
  });
});

describe("stdin input", () => {
  it("posts the link from stdin to a Slack DM and never writes the link to stdout or stderr", async () => {
    const fetchImpl = mockSlack();
    const out = capture();
    const err = capture();
    const code = await main({
      argv: ["--user", USER],
      env: { SLACK_BOT_TOKEN: TOKEN },
      stdin: stdinFrom(`${LINK}\n`),
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(fetchImpl.calls.length, 2);
    assert.match(fetchImpl.calls[0].href, /conversations\.open$/);
    assert.equal(fetchImpl.calls[0].body.users, USER);
    assert.match(fetchImpl.calls[1].href, /chat\.postMessage$/);
    assert.equal(fetchImpl.calls[1].body.channel, CHANNEL);
    assert.equal(fetchImpl.calls[1].body.text, LINK);
    assert.equal(fetchImpl.calls[1].body.unfurl_links, false);
    assert.match(out.text(), /Delivered as a Slack DM/);
    assert.equal(out.text().includes(SECRET), false);
    assert.equal(out.text().includes(LINK), false);
    assert.equal(err.text(), "");
    const result = await sendDm({ token: TOKEN, user: USER, link: LINK, fetchImpl: mockSlack() });
    assert.equal(result.delivered, true);
    assert.equal("link" in result, false);
    assert.equal(JSON.stringify(result).includes(SECRET), false);
  });
});

describe("email lookup", () => {
  it("looks up the workspace email, then opens a DM and posts the link", async () => {
    const fetchImpl = mockSlack();
    const out = capture();
    const err = capture();
    const code = await main({
      argv: ["--email", "reader@example.com"],
      env: { SLACK_BOT_TOKEN: TOKEN },
      stdin: stdinFrom(LINK),
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(fetchImpl.calls.length, 3);
    assert.match(fetchImpl.calls[0].href, /users\.lookupByEmail/);
    assert.match(fetchImpl.calls[0].href, /email=reader%40example.com/);
    assert.equal(fetchImpl.calls[0].method, "GET");
    assert.match(fetchImpl.calls[1].href, /conversations\.open$/);
    assert.equal(fetchImpl.calls[1].body.users, USER);
    assert.match(fetchImpl.calls[2].href, /chat\.postMessage$/);
    assert.equal(fetchImpl.calls[2].body.text, LINK);
    assert.match(out.text(), new RegExp(`Delivered as a Slack DM to ${USER}`));
    assert.equal(out.text().includes(SECRET), false);
    assert.equal(err.text().includes(SECRET), false);
  });
});

describe("Slack error", () => {
  it("exits non-zero and reports that the link was not delivered", async () => {
    const fetchImpl = mockSlack({ postError: "channel_not_found" });
    const out = capture();
    const err = capture();
    const code = await main({
      argv: ["--user", USER],
      env: { SLACK_BOT_TOKEN: TOKEN },
      stdin: stdinFrom(LINK),
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl,
    });
    assert.equal(code, 1);
    assert.equal(out.text(), "");
    assert.match(err.text(), /The link was not delivered/);
    assert.match(err.text(), /channel_not_found/);
    assert.equal(err.text().includes(SECRET), false);
    assert.equal(err.text().includes(LINK), false);
  });
});

describe("redaction", () => {
  it("redacts a note link if Slack's error text includes it", async () => {
    const fetchImpl = mockSlack({ postError: "invalid_blocks", includeSecretInError: true });
    const out = capture();
    const err = capture();
    const code = await main({
      argv: ["--user", USER],
      env: { SLACK_BOT_TOKEN: TOKEN },
      stdin: stdinFrom(LINK),
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl,
    });
    assert.equal(code, 1);
    assert.match(err.text(), /The link was not delivered/);
    assert.equal(err.text().includes(SECRET), false);
    assert.equal(err.text().includes("#k="), false);
    assert.equal(err.text().includes(TOKEN), false);
    assert.match(err.text(), /#<redacted>|k=<redacted>/);
  });
});

describe("missing token", () => {
  it("refuses to fetch Slack when SLACK_BOT_TOKEN is missing", async () => {
    const fetchImpl = noFetch();
    const out = capture();
    const err = capture();
    const code = await main({
      argv: ["--user", USER],
      env: {},
      stdin: stdinFrom(LINK),
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl,
    });
    assert.equal(code, 2);
    assert.equal(out.text(), "");
    assert.match(err.text(), /SLACK_BOT_TOKEN is not set/);
    assert.match(err.text(), /Nothing was sent/);
    assert.equal(err.text().includes(SECRET), false);
    await assert.rejects(() => sendDm({ token: "", user: USER, link: LINK, fetchImpl }), /SLACK_BOT_TOKEN/);
  });
});
