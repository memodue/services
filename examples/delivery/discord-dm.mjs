/**
 * Example, not a service.
 *
 * Send a MemoDue devnet link as a Discord bot DM: create a DM channel, then
 * post a message. Secrets from the environment only. Require confirm: true.
 * Devnet only. A bot can usually only DM a user who shares a server with it
 * and has DMs open.
 *
 * Official docs (checked Wed 2 Dec 2026, Australia/Sydney):
 *   https://docs.discord.com/developers/resources/user#create-dm
 *   https://docs.discord.com/developers/resources/message#create-message
 *
 * Env: DISCORD_BOT_TOKEN
 *
 * Companion doc: docs/delivery-guidance-agents.md
 */
const API = "https://discord.com/api/v10";

export async function send({ recipient, link, unlockAt, note, confirm }) {
  if (confirm !== true) {
    throw new Error("Refusing to send: pass confirm: true after reviewing the recipient and unlock time.");
  }
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    throw new Error("Set DISCORD_BOT_TOKEN in the environment. Never pass a token as an argument.");
  }
  if (typeof link !== "string" || !link.includes("#k=")) {
    throw new Error("Expected a MemoDue link with a #k= fragment.");
  }

  // Official warning: do not use Create DM to message everyone in a server.
  // DMs should follow a user action; mass opens may be rate limited or blocked.
  const dm = await discord(token, "POST", "/users/@me/channels", { recipient_id: recipient });
  const channelId = dm.id;
  if (!channelId) throw new Error("Create DM did not return a channel id.");

  const content = coverMessage({ unlockAt, note, link });
  const message = await discord(token, "POST", `/channels/${channelId}/messages`, { content });
  return { channelId, messageId: message.id };
  // Never return the link. Never log Authorization headers or the body.
}

function coverMessage({ unlockAt, note, link }) {
  const lines = ["A MemoDue note will be readable after " + unlockAt + "."];
  if (note) lines.push(note);
  lines.push("", link);
  return lines.join("\n");
}

async function discord(token, method, path, json) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bot ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(json),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `Discord ${path} failed: ${res.status}`);
  }
  return data;
}
