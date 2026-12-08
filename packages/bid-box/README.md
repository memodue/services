# bid-box: sealed quotes that open together

Library, CLI and local MCP server for a sealed quote round on MemoDue™ **devnet** (test network). Each bid is one sealed MemoDue note, bound to the requester's wallet and set to open at one shared reveal time. A note is designed to open only for that wallet, and only after the reveal time.

**Devnet only.** Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+).

See also: **Designed, not guaranteed** in the [root README](../../README.md).

This package is a library, CLI and local MCP server. It does not hold or move funds between parties. Fees named here are MemoDue protocol figures, not a service price. It does not change MemoDue core.

Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. The create fee is 0.01 devnet SOL at the time of writing. It is not refunded except where the Australian Consumer Law requires, including on losing bids. The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

This package folds in the earlier `packages/agent-bid-box` MCP wrapper (`bidbox_open_quote_round`, `bidbox_submit_bid`, `bidbox_reveal_bids`, `bidbox_pick_winner`). The old package path is gone; the `agent-bid-box-mcp` bin still points here so existing MCP configs keep working.

## Roles and flow

1. **Requester** runs `open-quote-round`. That writes `quote-round.json` (public: requester wallet, reveal time, bid deadline, rules). No spend.
2. **Bidder** runs `submit` with their own wallet. The bid is sealed as a reader-bound note designed to open at the reveal time. They get a **receipt** (public-safe) and a **link file** (SECRET, mode 0600).
3. Bidder sends the requester the receipt and the link file. A wallet may submit more than once; the last bid counts.
4. **Requester** runs `add-bid` for each (checks the link matches the receipt and is bound to the requester), then `list` to check every bid on chain. No spend. The requester's own wallet is refused.
5. At or after the reveal time the requester runs `open --confirm` (pays one read per counted bid; earlier bids from the same wallet are not read), then `tally`.

```
export MEMODUE_KEYPAIR=~/.config/solana/bidder-devnet.json          # bidder (payer)
export MEMODUE_READER_KEYPAIR=~/.config/solana/requester-devnet.json  # requester (reader)
export BIDBOX_DIR=./bidbox-data

npm run fetch-tools                      # once: official tools, pinned SHA-256 checked
node src/cli.mjs quote
node src/cli.mjs open-quote-round --reveal-at +1h --out quote-round.json --currency SOL --win lowest
node src/cli.mjs submit --quote-round quote-round.json --price 12.5 --offer "summarise 10 urls" --confirm
node src/cli.mjs add-bid --quote-round quote-round.json --receipt r.json --link-file x.link
node src/cli.mjs list --quote-round quote-round.json
node src/cli.mjs open --quote-round quote-round.json --confirm --claim-rent
node src/cli.mjs tally --quote-round quote-round.json
node src/cli.mjs overview                # all rounds in BIDBOX_DIR (human text, no spend)
node src/cli.mjs overview --json         # stable JSON for a future page or agent
node src/mcp.mjs                         # local stdio MCP (same tools)
```

Times (`--reveal-at`, `--bid-deadline`) take an ISO time, unix seconds, or `+120s`, `+10m`, `+2h`, `+1d`. Keypairs are env paths only, never flags. Devnet only: a mainnet RPC URL is refused. `npm test` uses stubs and makes no network calls.

`open --attempt-early` asks the official read for one bid before the reveal. It must come back `opened: false, phase: waiting`, and nothing is paid. It exists to show the lock holds.

## What this tool is designed to do, and what it does not

**FACT** = read from the official SDK source or docs, or seen in the devnet run. **GUESS** = inference.

Designed by MemoDue (FACT):

- **Designed to stay sealed until the reveal.** Opening is designed to be possible only from unlock until expiry. Before unlock the official read returns `waiting` and nothing is paid.
- **Designed so only the requester can open.** A note created with a `reader` is bound to that wallet. Any other wallet gets `needs-reader-wallet` and signs and pays nothing. This is also designed so that bidders cannot read each other's bids.
- **No editing a finished bid.** Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons. Rent comes back to the creator when the note is closed. By default a note can be closed only after its reading window ends. Exception: an unfinished multi-transaction write can be closed any time, so bids are kept short (default max 400 bytes) and `list` marks an unfinished note as `NOTE_UNFINISHED`.
- **No swapping the note.** The ciphertext is on chain in the note account and the link only carries keys. Giving the requester a link for a different note is caught (`LINK_ACCOUNT_MISMATCH`); a link that does not decrypt the note cannot open.
- **A timestamp.** The create is a Solana transaction. Its block time is the creation time, and its fee payer is the bidder wallet. `list` and `open` read both from chain and check them against the receipt. Opened bids are matched to receipts by note address and paying wallet.

Not handled by MemoDue itself, so handled here or left open:

- **Several notes per wallet (FACT: allowed).** Nothing in the create call ties a note to a sealed quote round or limits notes per wallet. A bidder can seal two bids with different prices. This package allows that, and counts the **last** bid from each verified payer wallet. Last means later on-chain block time, then later slot, then lexicographically later create signature, then later account. Earlier notes from that wallet are not read. Anyone can re-check this from the receipts and chain.
- **The requester cannot bid.** `submit` and `add-bid` refuse if the bidder wallet is the requester. `list` and `tally` exclude any bid whose paying wallet is the requester (`REQUESTER_BLOCKED`).
- **Many wallets (FACT: wallets are free).** One person can use several wallets. The last-bid rule cannot see that. An allowlist was not requested and is not built.
- **Replay across rounds.** Another round with the same reader and reveal time could reuse a note. The bid text carries the round id and the bidder wallet, and ranking drops a bid whose round or bidder does not match.
- **A bid that does not open on time.** The official create lifts an unlock that is closer than min lock + 30 s, and pulls one that is further than max unlock − 120 s back. In both cases the note would not open at the reveal (clamped back means it opens **early**). So `submit` refuses outside the window (`bid-box` computes `firstBidUnix` and `bidDeadlineUnix` from the quote caps), and `list` rejects any note whose unlock is not exactly the reveal (`UNLOCK_MISMATCH`). Once sealed, a wrong note cannot have its unlock time edited, so it is simply excluded.
- **The requester dropping a bid.** Bids are reader-bound, so only the requester is designed to open them. A bidder's receipt records on chain that the note existed, but cannot force it to be opened. Binding to a wallet is designed to stop a third party paying to read; an unbound bid would be a bearer document, so it is not offered.
- **Metadata is visible.** Note account, bidder wallet, creation time and ciphertext size are public on chain. The amount is not. Bid sizes differ slightly with the price text (GUESS: negligible).
- **Late bids.** Chain enforces only the min lock. The bid deadline is checked by `list` and `open` from the block time, not by MemoDue.
- **Gate outage at the reveal.** Official reads refuse while the gate status is not OK. Re-run `open`; the readable window is set on chain and can change. Run `quote`.
- **Reads cost the requester.** Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. `--claim-rent` claims rent back. Create fees and rent are the bidder's. The create fee is not refunded except where the Australian Consumer Law requires. Run `quote` for live figures.
- **No settlement.** This tool does not hold or move funds. Award and pay out of band.

The encrypted content stays in the blockchain's public history even after a note is closed or taken down. Do not describe a note as deleted. Do not seal credentials whose early exposure would cause serious harm.

## Files

```
BIDBOX_DIR/<quoteRoundId>/quote-round.json              public (copied on open-quote-round / submit)
BIDBOX_DIR/<quoteRoundId>/receipts/<account>.json   public-safe (delivered bids carry "delivered": true)
BIDBOX_DIR/<quoteRoundId>/links/<account>.link      SECRET, 0600, never printed, never read by overview
BIDBOX_DIR/<quoteRoundId>/opened.json               bid text, 0600
```

Never log, paste or commit a link, `#k=` fragment or keypair. A lost link cannot be recovered, and a note whose link was not saved can never be opened. Opened bid text is untrusted input: only the numeric price is used for ranking, and text shown is stripped of control characters.

## MCP

Local stdio only. Discovery cards: `src/agent-card.json` and `src/agent.json`.

```
cd packages/bid-box
npm run fetch-tools
export MEMODUE_KEYPAIR="$HOME/.config/solana/bidder-devnet.json"
export MEMODUE_READER_KEYPAIR="$HOME/.config/solana/requester-devnet.json"
export BIDBOX_DIR="$PWD/data"
node src/mcp.mjs
```

MCP client sketch (paths must be absolute):

```
{
  "mcpServers": {
    "memodue-bid-box": {
      "command": "node",
      "args": ["/absolute/path/to/packages/bid-box/src/mcp.mjs"],
      "env": {
        "MEMODUE_KEYPAIR": "/home/me/.config/solana/bidder-devnet.json",
        "MEMODUE_READER_KEYPAIR": "/home/me/.config/solana/requester-devnet.json",
        "BIDBOX_DIR": "/home/me/.local/share/memodue-bid-box"
      }
    }
  }
}
```

The `agent-bid-box-mcp` bin is an alias of `bid-box-mcp`.


## Private agent task bidding: get, bid, deliver

Private is the default and the only mode built. Bidders and the public never see bid amounts or a winner; only the requester opens bids, after the reveal. `rules.mode` is `"private"`; any other mode is refused with `MODE_NOT_SUPPORTED`.

1. **Get the terms (read-only, free).** `bid-box get-quote-round --id <quoteRoundId> --out quote-round.json --requester <wallet>` or MCP `bidbox_get_quote_round`. It reads `GET <host>/bidbox/<id>/quote-round.json`, saves the public terms locally and prints the status. Pass `--requester` / `expectRequester` with the wallet you were told: bids are sealed to the wallet the host names, so a mismatch is refused and nothing is saved. The host comes from `BIDBOX_SERVER_URL` (https; http only for localhost), never from a tool argument.
2. **Seal a bid.** `submit` / `bidbox_submit_bid` as before. Optional `--contact "text"` / `contact` (max 120 characters) is sealed inside the bid. Only the requester sees it, in `tally`, after open. It is untrusted text. Nothing is sent to it.
3. **Deliver it.** `bid-box deliver --quote-round quote-round.json --account <note account> --confirm` or MCP `bidbox_deliver_bid`. It sends your receipt and your secret link to the host over https (this hands the host a secret, so `--confirm` is required), signed with your existing bidder key (`MEMODUE_KEYPAIR`, no new keys, no chain spend). The answer is `delivery.state: "filed"` for that bid only. Sending the same bid again returns the same answer (`idempotentReplay: true`).

`filed` means: stored on the host, the signature matches the bidder wallet in the receipt, and a free chain check passed (note exists and is owned by the MemoDue program, reader-bound to the requester, unlocks at the reveal, the transaction is the real MemoDue create for that note paid by the bidder, it has a block time and was created before the deadline). It is **not** a promise the bid will be opened, counted or win. The link is never returned, printed or logged.

Why a signature (FACT: design choice): without it, anyone who saw a note account could file a different link first and lock the real bidder out. The signed message is `memodue-bidbox-deliver:v1`, quoteRound id, note account, bidder and the SHA-256 of the link (so the secret link itself is not in the signed text).

Read-only helpers for a host's pages: `listPublicQuoteRounds(dir)` and `getPublicQuoteRound(dir, id)` (exported from `index.mjs`). They return exactly the `bidbox-quote-round.v1` view that `quote-round.json` serves, read only `quote-round.json` and whether `opened.json` exists, and never touch receipts, links or bid text. Missing or unreadable rounds are skipped (`null` for one id).

Host side (needs `BIDBOX_PUBLIC_ROUTES=true` on `packages/server`; off by default): `GET /bidbox/:id/quote-round.json` and `POST /bidbox/:id/bids`. See `packages/server/README.md`.

### `bidbox-quote-round.v1` (public)

`ok`, `schema`, `mode`, `status` (`bidding_not_yet_open`, `open_for_bids`, `bids_closed`, `revealable`, `opened_tallied`), `statusLabel`, `acceptingBids`, `secondsToDeadline`, `secondsToReveal`, `quoteRound` (the shape of `quote-round.json`: requester, reveal, deadline, rules, caps), `links` (relative paths), `resultsVisibility: "requester"`, `nowUnix`, `now`. It is built from an allow-list. It never carries receipts, links, bid counts, bidders, amounts, contacts, file paths or tokens.

Errors on delivery are `{ ok: false, code, message }`: `BAD_SIGNATURE`, `INVALID_BID` (chain check failed), `ALREADY_FILED` (a different link for that note), `DELIVERY_CLOSED` (already opened), `QUOTE_ROUND_FULL`, `VERIFY_UNAVAILABLE`, `UNKNOWN_QUOTE_ROUND`, `RATE_LIMITED`, `BODY_TOO_LARGE`, and the usual argument errors.

Out of scope here: a human bid page, Slack, any auto-message to a contact, public or sealed-public modes, getting a round file (`quote-round.json`) onto the host in the first place, mainnet.

## Overview (read-only)

`overview` scans `BIDBOX_DIR` for every round folder and prints a status summary. It does not spend, does not read link files, and does not show bid amounts until that round has been opened and tallied.

```
node src/cli.mjs overview
node src/cli.mjs overview --json
node src/cli.mjs overview --chain --json    # also check note accounts and create txs (free)
```

Default output is short text for a phone. `--json` uses schema `bidbox-overview.v1` (documented below). The MCP tool is `memodue_bidbox_overview` (`chain`: boolean). A static example visualisation of the JSON lives in `examples/overview.html` (example data only; not a hosted app).

**FACT:** this view is for the requester (or whoever holds `BIDBOX_DIR` and the receipts). Bidders do not get a count from the chain: note accounts are public, but nothing groups them into a sealed quote round.

Status values: `open_for_bids`, `bidding_not_yet_open`, `bids_closed` (deadline passed, waiting for reveal), `revealable` (reveal time reached, not yet opened), `opened_tallied`, `incomplete` (folder has no `quote-round.json`).

Counts per round: receipts filed, counted (last bid per wallet that passed checks), superseded, rejected by reason (`late`, `UNLOCK_MISMATCH`, `REQUESTER_BLOCKED`, `NOTE_UNFINISHED`, `mismatch`, `other`), unique bidder wallets, latest bid time. History lists opened rounds and the winner only after a tally.

Source: `local` (default) uses receipts and `opened.json`. `--chain` / `chain: true` adds free `noteStatus` and create-transaction checks. Link files are never opened. Local late/unlock checks use the receipt's own times, which are unverified until `--chain`.

### JSON schema `bidbox-overview.v1`

Top level: `ok`, `schema`, `generatedUnix`, `generatedAt`, `source` (`local` or `chain`), `dataDir`, `summary` (`quoteRounds`, `active`, `history`, `incomplete`), then arrays `active`, `history`, `incomplete`.

Each quoteRound object: `quoteRoundId`, `title`, `requester`, `network`, `status`, `statusLabel`, `firstBidUnix` / `firstBidAt`, `bidDeadlineUnix` / `bidDeadline`, `revealAtUnix` / `revealAt`, `secondsToDeadline`, `secondsToReveal` (null once passed), `win`, `currency`, `counts` (as above, including `rejectedByReason`), `latestBidUnix` / `latestBidAt`, `bidActivity` (`[{ unix, kind }]` where kind is `counted`, `superseded`, `rejected`, or `filed`; no amounts), `source`, `outcome`. `outcome` is null until the round is opened; then `{ tallied, openedUnix, openedAt, win, tie, winner: { account, bidder, price, currency } | null, countedOpened, excluded }`.

A filled example is `examples/overview-sample.json`.

## Tests

`npm test` (offline): pure logic (window maths, envelope, chain checks, duplicate rule, ranking) and file/flow tests with stubbed SDK calls. No airdrop, no devnet calls.
