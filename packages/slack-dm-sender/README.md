# MemoDue Slack DM sender

Seal a MemoDue™ note on solana-devnet and send its secret link to one person by Slack DM. This is a local stdio MCP server, plus a small devnet end-to-end script. It wraps the official MemoDue™ SDK. It does not change MemoDue core, and it does not create a Slack app for you.

**Devnet (test network) only.** Use is subject to the [Terms](https://devnet.memodue.com/terms.html) (18+).

Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The create fee is 0.01 devnet SOL at the time of writing. These are MemoDue™ protocol costs, not a service price. The longest lock and the reading window are set on chain and can change. Run `memodue_slack_quote` for the current values.

See also: **Designed, not guaranteed** in the [root README](../../README.md).

## Quickstart

Needs Node.js 20+. Official MemoDue tools are not committed.

```
cd packages/slack-dm-sender
npm run fetch-tools
npm test          # mocked SDK and Slack Web API; no network, no spend
```

Set a payer keypair path and a Slack bot token. Never pass them as flags or tool arguments, and never print them.

```
export MEMODUE_KEYPAIR="$HOME/.secrets/memodue-devnet-test.json"
export SLACK_BOT_TOKEN  # from your secret store; do not paste it into shell history if you can avoid it
export MEMODUE_RPC_URL="https://api.devnet.solana.com"   # optional; refused if it looks like mainnet
```

For a one-shot devnet seal-and-DM (spends the create fee, default lock 120 seconds):

```
node scripts/e2e-devnet-dm.mjs --recipient U0EXAMPLE01 --lock-seconds 120 --confirm
```

The script reads `~/.secrets/memodue_slack_bot_token` and `~/.secrets/memodue-devnet-test.json` when the env vars are unset. It prints the note account, transaction signature, unlock time, and Slack channel/ts. It never prints the link, the `#k=` fragment, the token, or the keypair.

`--confirm` is required. `--reader <wallet>` binds the note to that Solana wallet (strongly recommended). Use `--lock-seconds 120` or more: the protocol minimum is 60 seconds, but 60s locks can fail with `UNLOCK_TOO_SOON` after Slack lookup or clock skew.

To run it as a local stdio MCP server instead:

```
node src/mcp.mjs
```

## What it does

1. `memodue_slack_quote` — cost estimate and live unlock caps. Does not spend.
2. `memodue_seal_and_dm` — validate, seal the note, write the secret link to a mode-600 file, then `conversations.open` and `chat.postMessage`. Requires `confirm: true`. The result returns the note account, unlock time, Slack channel/ts, and the link file path. It never returns the link or the plaintext. Optional `link_out` chooses the file; otherwise a new file is created under `MEMODUE_LINK_DIR` or `~/.secrets/memodue-slack-dm` (dir 700). Optional `cleanup: true` deletes the file after a successful DM.
3. `memodue_slack_resend` — retry delivery if the Slack post failed after a successful seal. Requires `confirm: true`. Prefer `link_file` (the mode-600 file written at create; this survives a restart). You can also pass the link, or the account of a delivery that failed in this same process. Optional `cleanup: true` deletes the file after a successful send. The link is never returned.
4. `memodue_slack_dm_status` — `noteStatus` for an account, with `gateConfig` from `loadAgentGateConfig()`. Does not spend.

There is also a CLI, `node src/cli.mjs` (`memodue-slack-dm`):

```
node src/cli.mjs seal-and-dm --recipient U012ABCDEF --in 120s --text-file ./note.txt --link-out ./note.link --confirm
node src/cli.mjs resend-dm --link-file ./note.link --recipient U012ABCDEF --confirm
```

The plaintext goes in through a mode-600 file (or `--text-stdin`). The link is never printed.

`readerWallet` is optional but strongly recommended: bind the note to the recipient's Solana wallet so a forwarded or admin-visible link is useless to anyone else. If you omit it, the tool still works and the result includes a warning.

Unlock times use the live range from `quote` (`unlockAt` or `lockSeconds`). The longest lock is set on chain and can change. **120 seconds or more is recommended**: 60s locks can fail with `UNLOCK_TOO_SOON` after Slack lookup or clock skew. Transient Slack errors (rate limits, 5xx, network failures) are retried a few times. Plaintext is at most 4096 UTF-8 bytes.

The Slack DM is written for a person and for an agent. It includes a labeled **Read this note** link to the official human read page (`https://devnet.memodue.com/read.html?account=…`, with the `#k=` fragment). The official SDK returns an `index.html` link on the agent site, which is the agent homepage and does not open the note. Unlock time is shown in Australia/Sydney time with a relative label (for example "in 2 min") and a UTC timestamp. The DM also states the readable-until time, that opening costs 0.01 devnet SOL at the time of writing, paid by the reader, whether the note is reader-bound, and how an agent opens the same link with the official CLI or `memodue_read_note`. The secret fragment appears only once, inside that labeled link, and is never returned in tool results.


## Privacy

Slack can read DMs, and so can workspace admins. The protection is the wallet binding and the unlock time, not Slack's transport. Bind `readerWallet` to the recipient. Do not post links in public channels.

The link is never logged and is never printed. It is written to a mode-600 file as soon as the create transaction is sent, before the Slack DM, so a failed delivery or a process restart cannot lose it after the fee is spent. If you lose that file and have no other copy, **the link cannot be recovered.**

## Slack app setup (you do this yourself)

This package does not create a Slack app. In [api.slack.com/apps](https://api.slack.com/apps):

1. Create a Slack app in the workspace that will send the DMs, or reuse one you already own.
2. Add bot scopes: `im:write`, `chat:write`, and `users:read.email` if you want to address people by email (`users.lookupByEmail`).
3. Install the app to the workspace and copy the bot token.
4. Store the token as a secret in the environment (`SLACK_BOT_TOKEN`). Never commit it, never pass it as a tool argument, never paste it into chat.

The recipient must be able to receive a DM from the bot (usually they need to have the app installed, or you need to have messaged them in a way your workspace allows).

## Setup

`npm run fetch-tools` downloads the official devnet agent-tools archive from the MemoDue™ devnet site, checks the pinned SHA-256 (`8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d`) and the published `.sha256`, unpacks into gitignored `vendor/`, and runs `npm ci --ignore-scripts`. The archive is Apache License 2.0, copyright Mako Flux Pty Limited, and is not committed.

Keypairs and the Slack token are only environment values or mode-600 files under `~/.secrets/`, never flags or tool arguments. Never log a note link, `#k=`, a keypair, plaintext, or the token.

MCP client sketch (paths must be absolute; placeholders only):

```
{
  "mcpServers": {
    "memodue-slack-dm-sender": {
      "command": "node",
      "args": ["/absolute/path/to/packages/slack-dm-sender/src/mcp.mjs"],
      "env": {
        "MEMODUE_KEYPAIR": "/absolute/path/to/devnet-keypair.json",
        "SLACK_BOT_TOKEN": "<SLACK_BOT_TOKEN>",
        "MEMODUE_RPC_URL": "https://api.devnet.solana.com"
      }
    }
  }
}
```

If the MCP client uploads tool transcripts, this server already omits the link and the plaintext. Do not paste note links into the chat.

## If Slack fails after the seal

The note is already on devnet. Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons. The tool or CLI result is `ok: false`, `sealed: true`, `code: SLACK_DELIVERY_FAILED`, with the path to the mode-600 link file, never the link itself. Call `memodue_slack_resend` / `resend-dm` with `confirm: true`, the same recipient, and `link_file` / `--link-file` pointing at that file. This works after a restart. In the same process you can still pass only the `account`. Optional `cleanup: true` / `--cleanup` deletes the file after a successful resend.

## Tests

`npm test` uses an injected fake MemoDue SDK and a fake Slack Web API. It does not airdrop, does not call devnet, does not spend SOL, and does not post to Slack.

`npm run e2e -- --recipient <id> --confirm` is the live devnet path. It spends the create fee and sends a real Slack DM. Do not run it against mainnet (refused).

## Limits

- Devnet only. Mainnet RPC URLs are refused.
- The longest lock and the reading window are set on chain and can change. `memodue_slack_quote` is authoritative for live caps.
- This package does not create a hosted service. Do not promote a live deploy from this package alone.
