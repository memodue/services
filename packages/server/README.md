# Combined Memodue server

One Node process that can host the bid-box overview, the Slack slash command, and an optional auto-reveal timer. Devnet only. Not mainnet. This package does not create a Render service; see [docs/render-deploy.md](../../docs/render-deploy.md).

## Run locally

```bash
cd packages/server
node --test test/*.test.mjs
PORT=3000 BIDBOX_DIR=./bidbox-data MEMODUE_LINK_DIR=./slack-dm-links node src/server.mjs
```

The default is `SLACK_ENABLED=false` and `AUTO_REVEAL=false`. In that mode the process starts with **no secrets**.

- `GET /healthz` and `GET /health` — liveness. No secrets in the body.
- `GET /bidbox` and `GET /bidbox/overview.json` — requester overview. If `OVERVIEW_TOKEN` is unset, these return 503 (fail closed). If it is set, send `Authorization: Bearer <token>` or HTTP Basic (password = token).
- `POST /slack/commands`, `POST /slack/interactions`, and the alias `POST /slack/command` — 404 until `SLACK_ENABLED=true`.

The process binds `listen(PORT, "0.0.0.0")`.

## Secrets by mode

Secret values are never logged or committed. Keypairs are file paths, usually `/etc/secrets/<name>` on Render.

- **Slack off, auto-reveal off (Blueprint default). Required at boot: none.** Missing `OVERVIEW_TOKEN` does not block boot; overview routes return 503. `MEMODUE_KEYPAIR` is not read at boot.
- **Overview.** Set `OVERVIEW_TOKEN` to use the page. Not required at boot.
- **Slack on (`SLACK_ENABLED=true`).** Required to start: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`. `MEMODUE_KEYPAIR` is loaded lazily on first seal (a path to a secret file). Optional: `MEMODUE_SLASH_ALLOWED_USERS`, `MEMODUE_RPC_URL`, `MEMODUE_LINK_DIR`.
- **Auto-reveal on (`AUTO_REVEAL=true`).** Loaded lazily on the first reveal tick: `MEMODUE_READER_KEYPAIR` or `MEMODUE_KEYPAIR`. Reveal pays MemoDue read fees, so it stays off in the Blueprint.

## Storage

Bid-box files and Slack DM link files go through a small disk interface (`packages/server/src/storage.mjs`) rooted at `BIDBOX_DIR` and `MEMODUE_LINK_DIR`. That is so a later Postgres or Key Value adapter can be swapped in. The alternative is not built here.

`MEMODUE_LINK_DIR` is passed through to the Slack DM link store, which already honours that env var (it would otherwise default to `~/.secrets/memodue-slack-dm`, which does not survive a Render restart).

## Public bid-box routes (off by default)

Set `BIDBOX_PUBLIC_ROUTES=true` to turn these on. When it is unset or false, both paths return 404 and nothing is exposed. Private mode only; no amounts are ever served.

| Route | What it does |
| --- | --- |
| `GET /bidbox/:id/quote-round.json` | Public terms of one sealed quote round (`bidbox-quote-round.v1`). No token. No amounts, bids, bidders, links, file paths or secrets. |
| `POST /bidbox/:id/bids` | A bidder hands in `{ receipt, link, signature }`. Files it only if the bidder's signature matches and the free chain check passes. Answers `delivery.state: "filed"` for that account only. Idempotent for the same link. |

`:id` must match `[A-Za-z0-9_-]{8,64}`. The round must already be in `BIDBOX_DIR` (this package adds no route that creates one).

Guards:
- JSON only, body at most 16 KiB.
- Rate limit per client (`BIDBOX_RATE_LIMIT_PER_MIN`, default 30 for POST and 120 for GET; 0 turns it off). Sliding window, so no boundary burst. IPv6 is counted per /64 and `::ffff:` is stripped. The table evicts the least recently used keys when full. It is per process and resets on restart.
- Client key order: `CF-Connecting-IP`, then the second-to-last `X-Forwarded-For` hop, then the socket address (GUESS: right for Render behind Cloudflare). To confirm after deploy, set `BIDBOX_DEBUG_HEADERS=true` briefly: it logs the address headers of the first 5 requests only, never bodies, URLs, cookies or links.
- Caps: `BIDBOX_MAX_BIDS_PER_QUOTE_ROUND` (default 200), `BIDBOX_MAX_BIDS_PER_BIDDER` (default 5 per wallet per round; a replay does not count), `BIDBOX_MAX_BIDS_PER_CLIENT` (default 10 per client per round, memory only, no address is written to disk).
- `BIDBOX_MAX_CONCURRENT_CHECKS` (default 4) limits chain checks that run at once. A few more wait; beyond that the answer is 503 `BUSY`.
- A per-round in-process lock makes "check the cap, write, recount" one step. It is not designed for more than one server instance, and it assumes one disk.
- No new bid is filed at or after the reveal time (409 `DELIVERY_CLOSED`) or once `opened.json` exists. A bid that is already stored still gets its ack before the reveal.
- The requester wallet cannot bid.
- Files are written atomically (temp file, fsync, then `link()` for an exclusive create). If `link()` fails with `EPERM`, `ENOTSUP` or `EXDEV`, the write reserves the final path with `open(path, 'wx')` and `rename()`s the already-synced temp over it. If that write path fails, the dest is unlinked (ENOENT ignored) so a retry can succeed and a reader is not left with a partial file. An unreadable receipt is renamed to `*.corrupt-<unix>` and skipped (both `listReceipts` and `listReceiptsById`, so a truncated file cannot 500 the overview).

The chain check requires a real MemoDue create: the note account is owned by the MemoDue program, the receipt names that program, the transaction has the System `createAccount` that funds the note (owner = the MemoDue program) and the MemoDue `begin` instruction with the note and the bidder as its first two accounts, the payer is the bidder, and the chain returned a block time. If `noteStatus` ever shows a creator, it must be the bidder. A tx that merely lists someone's note account is refused. FACT from the vendored SDK: those two instructions are what `writeGatedAccount` sends; GUESS: the instruction tag byte is not checked.

A chain-check failure answers a fixed message (503 `VERIFY_UNAVAILABLE`); the detail is only in the server log.

The chain check is read-only and does nothing else: it loads the official SDK on the first POST (it needs `fetch-tools`, which the Render build already runs for bid-box), reads the note account and the create transaction, and closes the RPC connection. It loads no keypair and spends nothing. If it cannot run, the answer is 503 `VERIFY_UNAVAILABLE` and nothing is filed.

Request bodies and links are never logged. A log line holds only the round id, whether it was a replay, and a refusal code. `AUTO_REVEAL` stays off; this feature does not change it.

### Auto-reveal (still off)

`AUTO_REVEAL` stays false. The hook it uses (`open-and-tally.mjs`) now passes `noteStatus` as the SDK expects, reads the create transaction through `connectAgentRpc` and `makeGetTransaction`, closes the RPC connection in a `finally`, and does not write `opened.json` when every bid failed to be checked (`CHECK_FAILED`, nothing paid, retried next tick).
