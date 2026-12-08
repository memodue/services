# Slack DM sender (MemoDue™)

**Devnet only.** Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+).

A local stdio MCP tool that seals a MemoDue™ note on solana-devnet and delivers the secret link to one person by Slack DM. Delivery is left to a channel the person who deploys already uses. A note is designed to open only after its unlock time and, when `readerWallet` is set, only for that wallet.

See also: **Designed, not guaranteed** in the [root README](../README.md).

Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The create fee is 0.01 devnet SOL at the time of writing. These are MemoDue™ protocol costs, not a service price. Run `memodue_slack_quote` for live numbers. The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

This package does not change MemoDue core and does not create a Slack app.

## Why

MemoDue does not send the link. The person sending the note pastes it into email, Slack, or another channel. This tool is an optional helper for agents that already work in Slack: seal and DM in one confirmed step, without logging the link.

Slack (and workspace admins) can read DMs. Binding the note to the recipient's wallet is designed so that a visible link is not enough for anyone else to open the note. Opening is still designed to wait until the unlock time even if the DM is read early.

## Tools

| Tool | Spends / sends | Confirm |
| --- | --- | --- |
| `memodue_slack_quote` | No. Live caps and a create-fee note. | No |
| `memodue_seal_and_dm` | Yes: create a note, then DM the link. | `confirm: true` required |
| `memodue_slack_resend` | Sends only. Retries a DM. | `confirm: true` required |
| `memodue_slack_dm_status` | No. `noteStatus` by account. | No |

`memodue_seal_and_dm` inputs: plaintext (≤4096 bytes), `unlockAt` or `lockSeconds` (the allowed range is set on chain and can change; run `quote`; **120 s or more recommended**, because 60 s locks can fail with `UNLOCK_TOO_SOON` after Slack lookup or clock skew), optional `readerWallet` (strongly recommended; warn if absent; official SDK `reader` binds the note to that wallet), Slack recipient as user id or email (`users.lookupByEmail`), optional short cover `note`, optional `link_out` (mode-600 file; default a new file under `MEMODUE_LINK_DIR` or `~/.secrets/memodue-slack-dm`, dir 700), optional `cleanup`. Flow: validate (including email lookup) → re-check the unlock time → reserve the link file path → seal (`createAgentNote`) → write the link to that file as soon as the create is sent → `conversations.open` → `chat.postMessage` (link plus unlock time). Transient Slack errors are retried a few times. The Slack DM uses a labeled Read this note link to `https://devnet.memodue.com/read.html` (the official human read page), not the SDK's `index.html` agent homepage link, and shows unlock time in Australia/Sydney plus UTC. The message says it was sent by an automated tool. The result is the note account, transaction signatures, unlock time, Slack channel/ts, and the link file path. The link and plaintext are never returned. A package README quickstart, `src/cli.mjs` (`memodue-slack-dm`), and `scripts/e2e-devnet-dm.mjs` cover a one-shot devnet run.

## Failed delivery

If Slack fails after a finished create, the note already exists. Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. The link was already written to a mode-600 file (dir 700) at create time. The result is `ok: false`, `sealed: true`, `code: SLACK_DELIVERY_FAILED`, with that file path, never the link. `memodue_slack_resend` / `resend-dm` retries from `--link-file` / `link_file`, including after a process restart. In the same process, the account alone still works. Optional `--cleanup` / `cleanup: true` deletes the file after a successful delivery. If that file is lost and there is no other copy, the link cannot be recovered.

## Config

Environment only: `SLACK_BOT_TOKEN`, `MEMODUE_KEYPAIR` (path), optional `MEMODUE_RPC_URL`, optional `MEMODUE_LINK_DIR` (default `~/.secrets/memodue-slack-dm`, created mode 700). Mainnet RPC URLs are refused. Official tools are fetched with a SHA-256 check into gitignored `vendor/`, not committed.

## Setup

The person who deploys creates the Slack app (bot scopes `im:write`, `chat:write`, and `users:read.email` if email lookup is used) and stores the bot token as a secret. This repository never receives the token.

## Out of scope

Hosted MCP, mainnet, group or channel posts, creating the Slack app, writing to MemoDue core, publishing a service price, and any delivery channel other than a Slack DM.
