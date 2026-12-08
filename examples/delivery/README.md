# Example snippets: delivering a MemoDue link

**Example code only. Not a service, package, or deploy.** Nothing here creates an account, sends a message, or spends money. Devnet only.

These files go with:

- [docs/delivery-guidance-web.md](../../docs/delivery-guidance-web.md) — website developers, user-initiated sharing
- [docs/delivery-guidance-agents.md](../../docs/delivery-guidance-agents.md) — agents and tool authors
- [docs/delivery-routes.md](../../docs/delivery-routes.md) — route comparison

| File | For |
| --- | --- |
| [share-link.html](share-link.html) | Copy button, `mailto:`, Web Share, Telegram and WhatsApp share URLs, Slack/Discord paste |
| [slack-dm.mjs](slack-dm.mjs) | Slack `conversations.open` + `chat.postMessage` |
| [email-resend.mjs](email-resend.mjs) | Email via the Resend Node SDK |
| [email-smtp.mjs](email-smtp.mjs) | Email via SMTP and Nodemailer |
| [telegram-send.mjs](telegram-send.mjs) | Telegram Bot API `sendMessage` |
| [discord-dm.mjs](discord-dm.mjs) | Discord create-DM + create-message |
| [adapter-shape.mjs](adapter-shape.mjs) | Shared `send({ recipient, link, unlockAt, note, confirm })` shape (example only) |

Prefer the existing Slack tools in this repo over copying `slack-dm.mjs`: [`packages/slack-dm-sender`](../../packages/slack-dm-sender), [`skills/memodue-slack-dm`](../../skills/memodue-slack-dm), [`packages/slack-slash-command`](../../packages/slack-slash-command).

Rules for every snippet: secrets only from the environment, require `confirm: true` before a send, never log the MemoDue link or `#k=`, and do not automatically retry a send that might already have gone out. Cover wording is an example only.
