/**
 * Example, not a service.
 *
 * Send a MemoDue devnet link by email over SMTP with Nodemailer.
 * Secrets from the environment only. Require confirm: true. Devnet only.
 * This file does not create a mail account or send anything by itself.
 *
 * Official docs (checked Wed 2 Dec 2026, Australia/Sydney):
 *   https://nodemailer.com/usage/
 *
 * Needs: npm install nodemailer
 * Env: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM
 *
 * Companion doc: docs/delivery-guidance-agents.md
 */
import nodemailer from "nodemailer";

export async function send({ recipient, link, unlockAt, note, confirm }) {
  if (confirm !== true) {
    throw new Error("Refusing to send: pass confirm: true after reviewing the recipient and unlock time.");
  }
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;
  if (!SMTP_HOST || !SMTP_FROM) {
    throw new Error("Set SMTP_HOST and SMTP_FROM in the environment. Never pass secrets as arguments.");
  }
  if (typeof link !== "string" || !link.includes("#k=")) {
    throw new Error("Expected a MemoDue link with a #k= fragment.");
  }

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT || 587),
    secure: Number(SMTP_PORT) === 465,
    auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  });

  // Prefer plain text so the #k= fragment is not altered by HTML sanitizers.
  const text = coverMessage({ unlockAt, note, link });
  const info = await transporter.sendMail({
    from: SMTP_FROM,
    to: recipient,
    subject: "A MemoDue note link",
    text,
  });
  return { id: info.messageId };
  // Never return the link. Never console.log the mail body.
}

function coverMessage({ unlockAt, note, link }) {
  const lines = ["A MemoDue note will be readable after " + unlockAt + "."];
  if (note) lines.push(note);
  lines.push("", link);
  return lines.join("\n");
}
