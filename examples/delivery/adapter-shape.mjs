/**
 * Example, not a service.
 *
 * Shared adapter shape only. This is not a package and it does not send
 * anything. Seal the MemoDue note first with the official devnet SDK or CLI,
 * then hand the secret link to one adapter.
 *
 * Companion docs:
 *   docs/delivery-routes.md  (interface sketch)
 *   docs/delivery-guidance-agents.md
 */

/**
 * @param {object} args
 * @param {string} args.recipient  Channel-specific: email, Slack user id, Telegram chat id, Discord user id, …
 * @param {string} args.link       Secret MemoDue URL; never logged, never written to disk, never returned
 * @param {string} args.unlockAt   ISO time or unix seconds, shown in the cover message
 * @param {string} [args.note]     Optional short cover text, not the sealed plaintext
 * @param {true} args.confirm      Must be true or the send is refused
 * @returns {Promise<{ id?: string }>} Delivery ids only — never the link or plaintext
 */
export async function send({ recipient, link, unlockAt, note, confirm }) {
  if (confirm !== true) {
    throw new Error("Refusing to send: pass confirm: true after reviewing the recipient and unlock time.");
  }
  void recipient;
  void link;
  void unlockAt;
  void note;
  throw new Error("Example only: pick slack-dm.mjs, email-resend.mjs, email-smtp.mjs, telegram-send.mjs, or discord-dm.mjs — or the existing Slack packages in this repo.");
}
