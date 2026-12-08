#!/usr/bin/env node
/**
 * Deliver a MemoDue note link to one Slack user as a DM.
 * The secret link is read from stdin only — never from argv — and is never logged.
 * Devnet notes only. This script does not call MemoDue or spend SOL.
 */
import { pathToFileURL } from "node:url";

export const USAGE = `usage: node send-dm.mjs (--user <Slack user id> | --email <workspace email>)

Reads the MemoDue note link from stdin (never from flags or positional arguments).
Posts it to that person as a Slack DM using SLACK_BOT_TOKEN from the environment.
Never logs the link. If the DM fails, the process exits non-zero and reports that
the link was not delivered.

valid flags: --user --email --help`;

const SLACK_API = "https://slack.com/api";

export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/#[^\s"'<>]*/g, "#<redacted>")
    .replace(/([?&]k=)[^&\s"'<>]*/gi, "$1<redacted>")
    .replace(/xox[abprs]-\w+(-\w+)*/gi, "<redacted-token>")
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>");
}

export function parseArgs(argv) {
  const opts = { user: null, email: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      opts.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      const err = new Error(
        "unexpected argument: the MemoDue link must be passed on stdin, never as a command-line argument",
      );
      err.code = "bad-argv";
      throw err;
    }
    let name = token.slice(2);
    let value;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        const err = new Error(`--${name} needs a value\n${USAGE}`);
        err.code = "bad-flag";
        throw err;
      }
      value = next;
      i += 1;
    }
    if (name === "user") opts.user = value;
    else if (name === "email") opts.email = value;
    else if (name === "help") opts.help = true;
    else {
      const err = new Error(`unknown flag --${name}\n${USAGE}`);
      err.code = "bad-flag";
      throw err;
    }
  }
  return opts;
}

export async function readStdin(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function extractLink(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    const err = new Error("stdin was empty: pass the MemoDue link on stdin, never as a flag");
    err.code = "empty-stdin";
    throw err;
  }
  if (text.startsWith("{")) {
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return firstLine(text);
    }
    if (body && typeof body.link === "string") {
      const link = body.link.trim();
      if (!link) {
        const err = new Error("create JSON had an empty link field");
        err.code = "empty-link";
        throw err;
      }
      if (/^\(written to /.test(link)) {
        const err = new Error(
          "create JSON does not contain the link (it was written with --link-out). Pipe the --link-out file into this script instead.",
        );
        err.code = "link-out-placeholder";
        throw err;
      }
      return link;
    }
  }
  return firstLine(text);
}

function firstLine(text) {
  const line = text.split(/\r?\n/, 1)[0].trim();
  if (!line) {
    const err = new Error("stdin was empty: pass the MemoDue link on stdin, never as a flag");
    err.code = "empty-stdin";
    throw err;
  }
  return line;
}

export async function slackRequest(method, { token, httpMethod = "POST", body, query, fetchImpl = globalThis.fetch } = {}) {
  const url = new URL(`${SLACK_API}/${method}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  }
  const headers = { Authorization: `Bearer ${token}` };
  const init = { method: httpMethod, headers };
  if (httpMethod !== "GET") {
    headers["Content-Type"] = "application/json; charset=utf-8";
    init.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetchImpl(url, init);
  } catch {
    const err = new Error(`The link was not delivered. Slack request failed (${method}).`);
    err.code = "slack-network";
    throw err;
  }
  let json;
  try {
    json = await res.json();
  } catch {
    const err = new Error(
      `The link was not delivered. Slack returned a non-JSON response (${method}, HTTP ${res.status}).`,
    );
    err.code = "slack-http";
    throw err;
  }
  if (!res.ok || json?.ok !== true) {
    const slackErr = redactSecrets(json?.error ? String(json.error) : `HTTP ${res.status}`);
    const err = new Error(`The link was not delivered. Slack error from ${method}: ${slackErr}`);
    err.code = "slack-error";
    throw err;
  }
  return json;
}

export async function sendDm({ token, user = null, email = null, link, fetchImpl = globalThis.fetch } = {}) {
  if (!token) {
    const err = new Error("SLACK_BOT_TOKEN is not set. Nothing was sent.");
    err.code = "missing-token";
    throw err;
  }
  if (Boolean(user) === Boolean(email)) {
    const err = new Error("provide exactly one of --user or --email");
    err.code = "bad-flag";
    throw err;
  }
  if (!link) {
    const err = new Error("stdin was empty: pass the MemoDue link on stdin, never as a flag");
    err.code = "empty-stdin";
    throw err;
  }

  let userId = user;
  if (email) {
    const looked = await slackRequest("users.lookupByEmail", {
      token,
      httpMethod: "GET",
      query: { email },
      fetchImpl,
    });
    userId = looked?.user?.id;
    if (!userId) {
      const err = new Error("The link was not delivered. Slack email lookup did not return a user id.");
      err.code = "slack-error";
      throw err;
    }
  }

  const opened = await slackRequest("conversations.open", {
    token,
    body: { users: userId },
    fetchImpl,
  });
  const channel = opened?.channel?.id;
  if (!channel) {
    const err = new Error("The link was not delivered. Slack did not return a DM channel.");
    err.code = "slack-error";
    throw err;
  }

  await slackRequest("chat.postMessage", {
    token,
    body: { channel, text: link, unfurl_links: false, unfurl_media: false },
    fetchImpl,
  });

  return { ok: true, delivered: true, userId, channel };
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = globalThis.fetch,
} = {}) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (Boolean(opts.user) === Boolean(opts.email)) {
      const err = new Error(`provide exactly one of --user or --email\n${USAGE}`);
      err.code = "bad-flag";
      throw err;
    }
    const token = env.SLACK_BOT_TOKEN;
    if (!token) {
      const err = new Error("SLACK_BOT_TOKEN is not set. Nothing was sent.");
      err.code = "missing-token";
      throw err;
    }
    const link = extractLink(await readStdin(stdin));
    const result = await sendDm({
      token,
      user: opts.user,
      email: opts.email,
      link,
      fetchImpl,
    });
    stdout.write(`Delivered as a Slack DM to ${result.userId}.\n`);
    return 0;
  } catch (error) {
    stderr.write(`${redactSecrets(error?.message ?? error)}\n`);
    return error?.code === "missing-token" || error?.code === "bad-flag" || error?.code === "bad-argv" || error?.code === "help"
      ? 2
      : 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().then((code) => {
    process.exitCode = code;
  });
}
