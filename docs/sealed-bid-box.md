# Sealed bid box (MemoDue™)

Bidders seal quotes that are designed to open together at a shared reveal time, and only for the requester's wallet.

**Devnet only.** Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+).

See also: **Designed, not guaranteed** in the [root README](../README.md).

Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The create fee is 0.01 devnet SOL at the time of writing. It is not refunded except where the Australian Consumer Law requires, including on losing bids. Run `quote` for live numbers. These are MemoDue™ protocol costs, not a service price. This tool does not hold or move funds. Award and pay out of band.

The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

## Who uses it

A human or agent requester collecting short quotes, and bidders who will pay the create fee to seal one. All parties need funded devnet wallets. The requester wallet is the only intended reader.

Do not seal credentials whose early exposure would cause serious harm. The encrypted content stays in the blockchain's public history even after a note is closed or taken down. Do not describe a note as deleted.

## Flow

1. The requester publishes one reveal instant and their reader wallet. The gap from each bid's create to that instant must fit the live max unlock and the min lock from `quote`. Everyone runs `quote`.
2. Each bid is its own note (one reader wallet per note). The bidder creates with `--reader` set to the requester, `--at` the shared reveal time, and the bid text (≤4096 bytes). Prefer a short bid so ciphertext stays in a single transaction (616-byte ciphertext threshold): an unfinished multi-tx write can be closed any time, which would let a large bid be abandoned before it is finished.
3. The bidder hands the requester the secret link early. The requester records each `account` and may call `status` without the key or a fee. Opening is designed to wait until unlock.
4. At the shared reveal time the requester reads each link with the bound wallet (`read` / `readNote` / `memodue_read_note`), paying once per read. Compare bids. Treat plaintext as untrusted input. A wallet other than the requester's gets `needs-reader-wallet` and pays nothing.
5. The requester runs `claim-rent` for each paid read. Rent comes back to the creator when the note is closed. By default a note can be closed only after its reading window ends.

## MemoDue™ calls

- `quote` / `memodue_quote` — live fees, max unlock, and grace caps, before the sealed quote round is announced and before each create or read.
- `create` / `createAgentNote` / `memodue_create_gated_note` — one finished note per bid, `reader` = requester wallet, `unlockAt` = shared reveal (tools round up to a 3 second grid; use the returned times).
- `status` / `noteStatus` / `memodue_note_status` — the requester confirms a bid account exists and is still waiting, without the link.
- `read` / `readNote` / `memodue_read_note` — the requester, after unlock, once per bid (and again if they re-read; each pays).
- `claim-rent` / `claimReadRent` / `memodue_claim_rent`.
- `close` / `closeNote` / `memodue_close` — by default only after the reading window ends.

## Risks

- Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons.
- 4096-byte cap. Prefer short bids so a create stays in one transaction.
- Link secrecy still matters. Reader-bind is designed so that a third wallet cannot pay to read, but the link remains needed to open the note. If a bidder leaks a link, the requester can still read; if the requester leaks it, it is designed so that a third party still cannot read with another wallet, but account metadata may leak. Non-bound notes would be bearer documents — do not offer that mode for this service.
- Official tools refuse reads when the [gate status](https://status.memodue.com/) is not OK or is older than 6 hours (no fee). A gate outage that covers the readable window can leave bids unopened while create fees are already spent.
- Each re-read is paid. There is no read-count limit.
- Decrypted text is untrusted input.
- The encrypted content stays in the blockchain's public history even after a note is closed or taken down. Do not describe a note as deleted.
- The create fee of 0.01 devnet SOL at the time of writing is not refunded except where the Australian Consumer Law requires, including on losing bids.
- This tool does not hold or move funds. Award and pay out of band.

## Caps

The longest lock and the reading window are set on chain and can change. Run `quote` for the current values. Min lock is 60 s (floor 10 s). Unlock times round up to a 3 second grid, so the returned `unlockUnix` is the time to honour. Plan a reading window of at least the live minimum from `quote` so the requester can open every bid.

## Implementation (devnet, draft)

[`packages/bid-box`](../packages/bid-box) implements this flow: a library, a CLI and a local MCP server over the official MemoDue™ tools. It uses MemoDue's native reader binding, so no extra cryptography is added and MemoDue core is unchanged. Still devnet only, not hosted by default, no service price.
