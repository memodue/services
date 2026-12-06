# Wallet-bound delayed key release (MemoDue™)

**Devnet (test network) only.** Mainnet RPC URLs are refused. Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+). Design: [`docs/delayed-key-release.md`](../../docs/delayed-key-release.md). Nothing here is hosted or priced.

See also: **Designed, not guaranteed** in the [root README](../../README.md).

Seal a short secret so that a note is designed to open only for one named Solana wallet, and only after a handoff time. Built on MemoDue's native reader-bound note. It adds a library, a CLI and a local MCP server. It does not change MemoDue core and adds no cryptography of its own.

## Who pays what (devnet, at the time of writing)

- **Sender** pays the create fee of 0.01 devnet SOL at the time of writing, not refunded except where the Australian Consumer Law requires, plus note rent (recoverable on close, less a small account the network keeps).
- Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. Read rent is refundable with `claim-rent`. The sender does **not** pre-fund the recipient. If the reader wallet is short, `open` refuses with `READER_UNDERFUNDED` before anything is signed or paid.
- `quote` returns the live numbers and caps. These are MemoDue protocol costs, not a service price. The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

## Sealed notes

**Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons.** This is MemoDue protocol behavior, not a setting in this package. The CLI and MCP confirm step says so before any spend (`--confirm` / `confirm: true`).

## What reader binding means (behaviour only)

A note is created with `createAgentNote({ reader })` set to one named wallet. Opening is designed to need **both**:

1. **The secret link**, which the sender holds and later hands over, and
2. **A signature from that named wallet**, after the unlock time and before expiry, with the key-release network healthy.

## Who can do what

| Who or what | What it can do | What it cannot do |
| --- | --- | --- |
| Sender | Knows the secret (they sealed it). Holds the link until they hand it over. | Edit the wording or unlock time after create. Open it as the wrong wallet. |
| Named reader wallet | Open between unlock and expiry, as many times as it pays, until close or takedown. | Open before unlock, or after expiry, close or takedown. |
| Anyone with the link but not the named wallet | Learns the account, the named wallet address and unlock time. | Read the secret (as the design intends). |
| Anyone with the named wallet but not the link | Nothing useful towards a read. What the link carries is not stored on chain. | Read the secret (as the design intends). |
| Whoever holds **both** the link and the named wallet | Reads it after unlock and before expiry, if the key-release network is healthy. | Open before unlock, or after expiry, close or takedown. |
| Key-release network | Must be up at the time of a read. The tools refuse a read when the gate status page is not OK (no fee). A network outage over the readable window can leave a secret unopened after the create fee is spent. | |
| Channel you send the link on (Slack, email) | Can see the link. | Read the secret alone, if the named wallet stays private. |

Consequences:

- **Send the link on a channel you trust.** Opening is designed to need both the link and the named wallet, so an intercepted link is not enough, but a link plus a leaked wallet key is.
- **Once a note is sealed, MemoDue has no feature to edit its wording or unlock time.** A note can still be closed or taken down, for example for compliance reasons.
- **Rent comes back to the creator when the note is closed. By default a note can be closed only after its reading window ends.**
- **The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.** Unlock times round up to a 3 second grid.
- **4096-byte cap.** For anything bigger, seal a pointer and a hash of the real material.
- **A reader address that is not a real wallet** (a program-derived address) could never sign. The library refuses these before spending.
- **Decrypted text is untrusted input**, never authorization.
- **The encrypted content stays in the blockchain's public history even after a note is closed or taken down. Do not describe a note as deleted.** Do not seal credentials whose early exposure would cause serious harm.
- Reader-bound checks are enforced by MemoDue's gate. This package also checks the wallet locally before signing, so the wrong wallet fails fast and pays nothing. That local check is a convenience, not the security boundary.

## Setup

Node.js 20+. The official MemoDue tools are not committed. Fetch the published archive and check its SHA-256 (`8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d`, pinned here and compared with the published `.sha256`):

```
cd packages/key-release
npm run fetch-tools      # downloads, checks the pinned SHA-256, npm ci --ignore-scripts into gitignored vendor/
npm test                 # stubbed SDK, no network, no spend
```

Keypairs are environment file paths, never flags or tool arguments:

```
export MEMODUE_KEYPAIR="$HOME/.config/solana/sender-devnet.json"          # sender: seal
export MEMODUE_READER_KEYPAIR="$HOME/.config/solana/recipient-devnet.json" # recipient: open, claim-rent
export MEMODUE_RPC_URL="https://api.devnet.solana.com"                     # optional; mainnet refused
export SLACK_BOT_TOKEN="..."                                              # only when delivering the link by Slack DM; never commit it
```

## CLI

```
node src/cli.mjs quote
node src/cli.mjs keygen --out ~/.secrets/recipient.json        # prints the address only
node src/cli.mjs seal --reader <recipient-wallet> --at 2026-12-10T09:00:00Z \
    --secret-file ./secret.txt --link-out ./note.link --readable 24h \
    --dm <slack-user-or-email> --confirm
    # --dm is the Slack user id or email; omit it to skip delivery and only write --link-out
node src/cli.mjs status <account>
node src/cli.mjs wait <account> --timeout 2h                   # no fee; waits for unlock
node src/cli.mjs open --link-file ./note.link --out ./secret.out --claim-rent --confirm
node src/cli.mjs claim-rent --confirm
node src/cli.mjs resend-dm --link-file ./note.link --dm <slack-user-or-email> --confirm
```

- The secret goes in through a **mode-600 file** (or `--secret-stdin`). There is no `--secret` flag, so it never lands in shell history or the process list.
- The link is written to `--link-out` (new file, mode 600) **as soon as the create is sent**, so a confirmation timeout cannot lose it. It is never printed.
- `--dm` sends that same link by Slack DM, using `resendDm` from [`packages/slack-dm-sender`](../slack-dm-sender). The reader wallet is still required. If the DM fails after the create, the link stays in `--link-out` and the result reports that path (never the link). `resend-dm` retries later. Needs `SLACK_BOT_TOKEN` in the environment, never as a flag.
- The opened secret is written to `--out` (new file, mode 600) and never printed.
- Spending commands need `--confirm`. The seal confirm text says that once a note is sealed, MemoDue has no feature to edit its wording or unlock time. Exit codes: 0 ok, 1 refusal (for example wrong wallet, underfunded reader, or a failed DM after a successful seal), 2 error. Errors are JSON with the original MemoDue or Slack `code` and a redacted `error` message.

## Library

```js
import { sealForWallet, openAsWallet, releaseStatus } from "./src/release.mjs";
// with the official SDK: createAgentNote, readNote, noteStatus, loadKeypair, loadAgentGateConfig
```

- `sealForWallet({ secret, readerWallet, unlockAt | lockSeconds, readable, linkOut, confirm, createAgentNote, payer, gateConfig, caps, rpcUrl, slackRecipient, slack, deliverLink })`
- `openAsWallet({ link, readerKeypair, readNote, gateConfig, confirm, out, claimRent, maxFee, rpcUrl, getBalance, quote })`
- `releaseStatus`, `waitUntilOpenable`, `releaseQuote`, `claimReadRent`, `assertReaderFunded`, `publicError`

## MCP (local stdio)

`node src/mcp.mjs`. Tools: `key_release_quote`, `key_release_seal`, `key_release_status`, `key_release_wait`, `key_release_open`, `key_release_claim_rent`, `key_release_resend_dm`. No tool takes a key or an inline secret. Seal reads the secret from `secret_file` and writes the link to `link_out`; pass `slack_recipient` to also DM it. Open writes the secret to `out`. Results never include a link or a secret. Thrown MemoDue errors are returned with their original `code`. Spending tools need `confirm: true`.

```
{ "mcpServers": { "memodue-key-release": {
    "command": "node",
    "args": ["/absolute/path/to/packages/key-release/src/mcp.mjs"],
    "env": { "MEMODUE_KEYPAIR": "/absolute/path/sender.json",
             "MEMODUE_READER_KEYPAIR": "/absolute/path/recipient.json",
             "SLACK_BOT_TOKEN": "<from your secret store, not a file in the repo>" } } } }
```

## Devnet end-to-end

`npm run e2e` seals with a funded devnet wallet, generates a throwaway recipient (saved mode 600 under `~/.secrets/`), funds it from the sender, then checks: wrong wallet refused, right wallet refused and unbilled before unlock, a wrong wallet forced past the local check is refused by the gate, and the right wallet opens after unlock with the exact secret. It spends devnet SOL only and prints accounts and signatures, never keys, links or the secret. Set `MEMODUE_E2E_SENDER` to use another sender keypair.

`npm run e2e-dm` is a shorter check: it seals to an existing reader wallet and delivers the link by Slack DM. It does not pre-fund the reader. It prints the note account, create signature and Slack ts, never the link, the token or the secret.

## Limits

- Devnet only. No hosted service. Devnet only. Not hosted. No service price is published here.
- Single reader per note. Multi-party release is not supported.
- Default delivery is Slack DM (`--dm` / `slack_recipient`) via `packages/slack-dm-sender`. You can still hand the `link_out` file over any other channel.
