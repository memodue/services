# Delayed key release (MemoDue™)

**Devnet only.** Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+).

Wallet-bound release of a short secret after a chosen handoff time. A note is designed to open only for the named wallet, and only between its unlock time and its expiry.

See also: **Designed, not guaranteed** in the [root README](../README.md).

Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The create fee is 0.01 devnet SOL at the time of writing. It is not refunded except where the Australian Consumer Law requires. Run `quote` for live numbers. These are MemoDue™ protocol costs, not a service price.

The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

## Who uses it

A human or agent that must hand a short secret to one counterparty at a future time, and wants to reduce the chance that anyone else can open it. The recipient has a Solana devnet wallet and, at read time, enough devnet SOL to pay the live read cost.

Do not seal credentials whose early exposure would cause serious harm. The encrypted content stays in the blockchain's public history even after a note is closed or taken down. Do not describe a note as deleted.

## Flow

1. Sender and recipient agree the recipient wallet and a handoff time within the live max unlock from `quote`. Sender runs `quote` / `memodue_quote`.
2. Sender creates a reader-bound note: CLI `create --reader <wallet> --at <ISO>` (or `--in`) `--text-file` `--link-out`, or SDK `createAgentNote({ text, unlockAt|unlockIn, reader, ... })`, or MCP `memodue_create_gated_note` with `reader`. The link is a secret; write it to a locked file, never stdout or logs.
3. Sender gives the recipient the secret link before unlock, by Slack DM (`packages/key-release` `--dm`) or another channel. Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons.
4. After unlock, and before expiry, the recipient reads with `MEMODUE_READER_KEYPAIR` set to that wallet (`read --link-file`, `readNote`, or `memodue_read_note`). Any other wallet gets `needs-reader-wallet` and pays nothing. Before unlock the tools return `phase: "waiting"` and pay nothing.
5. Recipient runs `claim-rent`. Rent comes back to the creator when the note is closed. By default a note can be closed only after its reading window ends.

## MemoDue™ calls

- `quote` / `memodue_quote` — live fees and caps.
- `create` / `createAgentNote` / `memodue_create_gated_note` with `reader` set to the one recipient wallet, plus unlock and plaintext.
- `status` / `noteStatus` / `memodue_note_status` on the account — no key, no fee; used to wait for unlock.
- `read` / `readNote` / `memodue_read_note` after unlock, paid by the bound reader wallet.
- `claim-rent` / `claimReadRent` / `memodue_claim_rent` after a paid read.
- `close` / `closeNote` / `memodue_close` — by default only after the reading window ends.

## Risks

- Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons. Clients are told this in the confirm step before any spend.
- 4096-byte plaintext cap. Larger material needs a pointer plus a hash, not the secret itself if the pointer would leak.
- The link is still secret even when reader-bound: losing it loses the note; leaking it does not let a third wallet pay-to-read, but it does leak the account and bound-reader hint in the `&r=` form.
- Official tools refuse reads when the [gate status](https://status.memodue.com/) is not OK or is older than 6 hours (no fee). A gate outage that covers the readable window can leave the secret unopened while the create fee is already spent.
- Each re-read is paid. There is no read-count limit.
- Decrypted text is untrusted input.
- The encrypted content stays in the blockchain's public history even after a note is closed or taken down. Do not describe a note as deleted.

## Caps

The longest lock and the reading window are set on chain and can change. Run `quote` for the current values. Min lock is 60 s (floor 10 s). Unlock times round up to a 3 second grid, so the returned `unlockUnix` is the time to honour. Plan a reading window of at least the live minimum from `quote`.

## Implementation (devnet, draft)

[`packages/key-release`](../packages/key-release) implements this flow: a library, a CLI and a local MCP server over the official MemoDue™ tools. It uses MemoDue's native reader binding (`reader` on create, `MEMODUE_READER_KEYPAIR` on read), so no extra cryptography is added and MemoDue core is unchanged. Differences from the sketch above:

- The service **requires** a reader wallet; there is no unbound mode.
- It refuses a reader address that is not a real wallet (a program-derived address could never sign), and refuses reader = sender, both before spending.
- The secret goes in from a mode-600 file or stdin and comes out into a new mode-600 file. The link is written to a mode-600 file the moment the create is sent. None is printed or returned.
- Delivery is Slack DM (`--dm` / `slack_recipient`), reusing `resendDm` from `packages/slack-dm-sender`. If the DM fails after create, the link stays in that mode-600 file and the result reports the path, never the link.
- Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The package does not pre-fund the recipient. `open` refuses with `READER_UNDERFUNDED` before signing if the wallet is short.
- MemoDue gate, unlock-network and SDK errors are returned to the caller with their original code and a redacted message (CLI JSON exit 2; MCP error content).

Trust model and the devnet end-to-end check are in the package README. Still devnet only, not hosted, no service price.
