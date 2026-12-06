/**
 * Example, not a service.
 *
 * Send a MemoDue devnet link by email using the official Resend Node SDK.
 * Secrets from the environment only. Require confirm: true. Devnet only.
 * This file does not create a Resend account or send anything by itself.
 *
 * Official docs (checked Wed 2 Dec 2026, Australia/Sydney):
 *   https://resend.com/docs/send-with-nodejs
 *
 * Needs: npm install resend
 * Env: RESEND_API_KEY, RESEND_FROM (an address on a verified domain)
 *
 * Companion doc: docs/delivery-guidance-agents.md
 */
import { Resend } from "resend";

export async function send({ recipient, link, unlockAt, note, confirm }) {
  if (confirm !== true) {
    throw new Error("Refusing to send: pass confirm: true after reviewing the recipient and unlock time.");
  }
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  if (!apiKey || !from) {
    throw new Error("Set RESEND_API_KEY and RESEND_FROM in the environment. Never pass secrets as arguments.");
  }
  if (typeof link !== "string" || !link.includes("#k=")) {
    throw new Error("Expected a MemoDue link with a #k= fragment.");
  }

  // Prefer plain text so the #k= fragment is not altered by HTML sanitizers.
  const text = coverMessage({ unlockAt, note, link });
  const resend = new Resend(apiKey);
  const { data, error } = await resend.emails.send({
    from,
    to: [recipient],
    subject: "A MemoDue note link",
    text,
    // Official idempotency key: unique per intended send, expires after 24 hours.
    idempotencyKey: `memodue-link/${unlockAt}/${recipient}`,
  });
  if (error) throw new Error(error.message || "Resend send failed");
  return { id: data?.id };
  // Never return the link. Never console.log the request body.
}

function coverMessage({ unlockAt, note, link }) {
  const lines = ["A MemoDue note will be readable after " + unlockAt + "."];
  if (note) lines.push(note);
  lines.push("", link);
  return lines.join("\n");
}
