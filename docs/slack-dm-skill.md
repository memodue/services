# Slack DM delivery skill (MemoDue™)

**Devnet only.** Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+).

A portable agent skill that seals a MemoDue™ note on Solana devnet with the official CLI, then DMs the secret link to one person on Slack.

See also: **Designed, not guaranteed** in the [root README](../README.md).

Skill path: [`skills/memodue-slack-dm/`](../skills/memodue-slack-dm/). Copy `SKILL.md` into an agent's skill folder, or point the agent at that path. It is not tied to any one agent product.

This repository does not change MemoDue core. Nothing here creates a Slack app, calls live Slack, or spends SOL.

Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The create fee is 0.01 devnet SOL at the time of writing. These are MemoDue™ protocol costs, not a service price. Run `quote` for live numbers. The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

## What it does

1. The agent runs official `quote`, tells the user the cost, and waits for an explicit go-ahead.
2. It creates the note with `node agent/cli.mjs create … --reader <wallet> --link-out <file>` so the link is written to a mode-0600 file and is not printed.
3. After a second go-ahead, it pipes that file into `send-dm.mjs`, which opens a Slack DM (`conversations.open`, or `users.lookupByEmail` first) and posts the link with `chat.postMessage`. The message says it was sent by an automated tool.

`send-dm.mjs` reads the link from stdin only, never from argv, and never logs it. If the DM fails, it reports that the link was not delivered.

## Why not only a scheduled Slack message?

Slack can delay when a message is sent, but Slack and workspace admins can still read it, and it can be edited or cancelled. A MemoDue™ note is designed to open only after its unlock time, and can be bound to one wallet. Slack is only how the link is delivered.

## Setup

The person who deploys this skill, not this repo, must:

- Fetch official tools (SHA-256-checked, not committed): `cd skills/memodue-slack-dm && npm run fetch-tools`
- Set `MEMODUE_KEYPAIR` to a funded devnet keypair path
- Create their own Slack app and put the bot token in `SLACK_BOT_TOKEN` (never in git). Bot scopes: `chat:write`, `im:write`, and for email lookup `users:read` and `users:read.email`
- Strongly prefer `--reader` for the recipient's wallet. Slack DMs are not end-to-end encrypted.

Optional: `MEMODUE_RPC_URL` must be a devnet HTTPS RPC. Mainnet URLs are refused.

## Tests

Mocked Slack `fetch` only. No network, no MemoDue transactions, no SOL:

```
cd skills/memodue-slack-dm
npm test
```
