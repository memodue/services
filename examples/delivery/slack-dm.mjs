/**
 * Example, not a service.
 *
 * Minimal Slack DM of a MemoDue devnet link: conversations.open, then
 * chat.postMessage. Secrets from the environment only. Require confirm: true.
 *
 * Prefer the existing tools in this repo over copying this file:
 *   packages/slack-dm-sender (MCP)
 *   skills/memodue-slack-dm (CLI skill)
 *   packages/slack-slash-command
 *
 * Official docs (checked Wed 2 Dec 2026, Australia/Sydney):
 *   https://docs.slack.dev/reference/methods/conversations.open
 *   https://docs.slack.dev/reference/methods/chat.postMessage
 *
 * Companion doc: docs/delivery-guidance-agents.md
 */
const SLACK_API = "https://slack.com/api";

export async function send({ recipient, link, unlockAt, note, confirm }) {
  if (confirm !== true) {
    throw new Error("Refusing to send: pass confirm: true after reviewing the recipient and unlock time.");
  }
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) {
    throw new Error("Set SLACK_BOT_TOKEN in the environment. Never pass a token as an argument.");
  }
  if (typeof link !== "string" || !link.includes("#k=")) {
    throw new Error("Expected a MemoDue link with a #k= fragment.");
  }

  // Do not console.log link, note text that might include the link, or the token.
  const opened = await slack(token, "conversations.open", { users: recipient });
  const channel = opened.channel?.id;
  if (!channel) throw new Error("conversations.open did not return a channel id.");

  const text = coverMessage({ unlockAt, note, link });
  const posted = await slack(token, "chat.postMessage", { channel, text });
  return { channel: posted.channel || channel, ts: posted.ts };
  // Never return the link.
}

function coverMessage({ unlockAt, note, link }) {
  const lines = ["A MemoDue note will be readable after " + unlockAt + "."];
  if (note) lines.push(note);
  lines.push("", link);
  return lines.join("\n");
}

async function slack(token, method, json) {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(json),
  });
  const data = await res.json();
  if (!data.ok) {
    // Slack error strings should not contain the link; still avoid logging the body.
    throw new Error(`${method} failed: ${data.error || res.status}`);
  }
  return data;
}
