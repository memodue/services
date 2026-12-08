/**
 * Example, not a service.
 *
 * Send a MemoDue devnet link with the Telegram Bot API method sendMessage.
 * Secrets from the environment only. Require confirm: true. Devnet only.
 * The recipient must already have started the bot (or the bot must be in the chat).
 *
 * Official docs (checked Wed 2 Dec 2026, Australia/Sydney):
 *   https://core.telegram.org/bots/api#sendmessage
 *
 * Env: TELEGRAM_BOT_TOKEN
 *
 * Companion doc: docs/delivery-guidance-agents.md
 */
export async function send({ recipient, link, unlockAt, note, confirm }) {
  if (confirm !== true) {
    throw new Error("Refusing to send: pass confirm: true after reviewing the recipient and unlock time.");
  }
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("Set TELEGRAM_BOT_TOKEN in the environment. Never pass a token as an argument.");
  }
  if (typeof link !== "string" || !link.includes("#k=")) {
    throw new Error("Expected a MemoDue link with a #k= fragment.");
  }

  // The bot token is part of the URL. Never log this URL or a failed request's href.
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const text = coverMessage({ unlockAt, note, link });
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: recipient,
      text,
      // Leave parse_mode unset so characters in the link are not treated as markup.
    }),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `sendMessage failed: ${res.status}`);
  }
  return { messageId: data.result?.message_id, chatId: data.result?.chat?.id };
  // Never return the link.
}

function coverMessage({ unlockAt, note, link }) {
  const lines = ["A MemoDue note will be readable after " + unlockAt + "."];
  if (note) lines.push(note);
  lines.push("", link);
  return lines.join("\n");
}
