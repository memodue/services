# Slack `/memodue` slash command

**Devnet only.** Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+).

Draft HTTP service in `packages/slack-slash-command`. It does not change MemoDue core. It is not turned on in the default host config.

See also: **Designed, not guaranteed** in the [root README](../README.md).

The command lets an allowlisted Slack user seal a MemoDue™ note and have the service DM the secret link to a chosen teammate. The sender sees the note account and unlock time only. Full setup notes, the Slack app manifest example, and local run steps live in the [package README](../packages/slack-slash-command/README.md).

Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The create fee is 0.01 devnet SOL at the time of writing. These are MemoDue™ protocol costs, not a service price. The confirm step only repeats the live MemoDue `quote`, labelled as devnet SOL. The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

## Why a service

Each seal spends from a shared service wallet, so use is allowlisted (`MEMODUE_SLASH_ALLOWED_USERS`) and rate-limited per Slack user. Mainnet RPC URLs are refused. `GET /health` reports that the process is up and that the official devnet genesis is required. It does not return secrets.

## Flow

Slack `POST /slack/commands` (signature verified) → ack and `views.open` compose modal → `POST /slack/interactions` (verified) → validate, `quote` (no spend), confirm modal → on confirm, `createAgentNote` (with `reader` when a wallet is given) → `conversations.open` + `chat.postMessage` to the recipient → ephemeral ack to the sender. If the DM fails after a seal, the sender is told the link was not delivered and was not stored. The message says it was sent by an automated tool.

## Privacy and fees

The secret text is typed in a Slack modal, so it passes through Slack and then through the MemoDue Services process before the note is sealed. It is not encrypted in the sender's browser first. Slack and workspace admins may be able to see that text, and the person who runs the service can see it until it is sealed. After sealing, Slack DMs that carry the link can also be read by Slack and by workspace admins. Binding the note to the recipient's Solana wallet is designed so that anyone else cannot open the note with that link. If you omit the wallet, anyone who has the full link can open the note after it unlocks, until it expires, is closed, or is taken down, and can forward the link on. Do not use this command for real secrets. This is a devnet test service.

The same warning appears in the compose modal (above the secret field and in the field hint) and again on the confirm step.

## Deploy

This command is not turned on in the default host config. Do not create a host service, connect a GitHub app, add secrets, or promote a live branch from this document. Follow [render-deploy.md](render-deploy.md) only when a deploy has been approved.
