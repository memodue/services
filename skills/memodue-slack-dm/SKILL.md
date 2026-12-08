---
name: memodue-slack-dm
description: >-
  Seal a MemoDue note, designed to open at a chosen time, on Solana devnet with the official CLI and
  send its secret link to one person by Slack DM. Use when the user asks to
  create a MemoDue note and deliver the link over Slack.
---

# Seal a MemoDue devnet note and Slack-DM the link

Portable skill. It is not tied to any one agent product. Devnet (test network) only. This does not change MemoDue core.

The official CLI writes the secret link to a mode-0600 file (`--link-out`). Pipe that file into `send-dm.mjs` so the link never appears in the terminal, chat, or logs.

## Hard rules

- **Devnet only.** Never set `MEMODUE_RPC_URL` to a mainnet URL (any URL whose host contains `mainnet`, including `https://api.mainnet-beta.solana.com`). If the user supplies one, refuse and stop. Do not work around the official CLI's own mainnet refusal (it also checks the RPC genesis hash).
- **Quote first.** Run `quote`, then tell the user the live create cost and caps. Do not create a note until they give an **explicit go-ahead**. Create spends devnet SOL (the create fee is not refunded except where the Australian Consumer Law requires).
- **Do not send the DM until a second explicit go-ahead.** The message goes out in their Slack workspace from the bot they connected.
- **Strongly recommend `--reader <recipient wallet>`.** An unbound link is a bearer secret: anyone who has it can open the note after unlock. Binding it to the recipient's wallet is designed to keep a leaked or forwarded link useless to anyone else, including Slack and workspace admins.
- **Caps.** Plaintext is at most 4096 UTF-8 bytes. The longest lock and the reading window are set on chain and can change. Run `quote` for the current values. Honour the live caps. Prefer `--text-file` over `--text` so the plaintext is not on the command line.
- **Never log, print, commit, or paste the note link**, its `#k=` fragment, keypairs, or `SLACK_BOT_TOKEN`. A lost link cannot be recovered.
- **Privacy.** Slack and workspace admins can read DMs. The protection is the wallet binding and the unlock time, not Slack encryption.
- **If the DM fails,** tell the user the link was **not delivered**. Do not print the link. Leave the `--link-out` file in place so they can retry, or delete it if they ask.
- Keypairs come only from the environment: `MEMODUE_KEYPAIR` (path to a devnet keypair file). Never pass a keypair as a flag or argument.
- Do not create a Slack app, spend SOL, or call live Slack or MemoDue APIs unless the user has approved that exact step.

## Setup (once)

Needs Node.js 20+. Official MemoDue tools are **not** committed. Fetch them with the script in this folder, which downloads `https://devnet.memodue.com/downloads/memodue-agent-tools.tar.gz`, checks the pinned SHA-256 (`8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d`) and the published `.sha256`, unpacks into gitignored `vendor/`, and runs `npm ci --ignore-scripts`:

```
cd skills/memodue-slack-dm
bash scripts/fetch-memodue-tools.sh
```

The user must already have:

- A funded Solana devnet keypair, path in `MEMODUE_KEYPAIR`
- A Slack app **they** created, with a bot token in `SLACK_BOT_TOKEN`. Required bot scopes: `chat:write`, `im:write`, and (for `--email`) `users:read` plus `users:read.email`. Invite the bot to the workspace. Do not create this app for them, and do not put the token in chat, files in git, or command lines.

Optional: `MEMODUE_RPC_URL` — HTTPS Solana **devnet** RPC only.

## Procedure

1. Collect the plaintext (a file, ≤ 4096 UTF-8 bytes), unlock time (`--in` duration or `--at` ISO time), optional readable window (`--readable`, default 24h), the recipient's Solana wallet, and their Slack user id or workspace email.
2. If `MEMODUE_RPC_URL` is set and looks like mainnet, refuse.
3. From the unpacked official tools, quote and show the user the cost:

```
export MEMODUE_KEYPAIR="/absolute/path/to/devnet-keypair.json"
node vendor/memodue-agent-tools/agent/cli.mjs quote
```

`quote` prints JSON on stdout (no link). Tell the user the live `feeLamports` / `feeSol` create fee, `quickStartLamports` (one create plus one read), and `caps` (`minLockAfterCreateSecs`, `maxUnlockAfterCreateSecs`). Stop and ask for an explicit go-ahead to create. Name the recipient wallet you will pass to `--reader`.

4. After they agree, create the note. Use `--link-out` so the CLI does not print the secret link (stdout will say `link: "(written to …)"` and will still include the public `account`). Prefer a 0600 temp file:

```
umask 077
LINK_FILE="$(mktemp)"
printf '%s' 'plaintext goes in a file, not the shell history' > note.txt
node vendor/memodue-agent-tools/agent/cli.mjs create \
  --in 2h \
  --readable 1h \
  --text-file note.txt \
  --reader "<recipient-wallet>" \
  --link-out "$LINK_FILE"
```

Official `create` flags (from the bundled CLI): `--tier tier1`, `--in <duration>` or `--at <ISO time>`, `--readable <duration>`, `--text <text>` or `--text-file <file>`, `--reader <wallet>`, `--max-fee <lamports>`, `--link-out <file>`. `--in` default is 5m; `--readable` default is 24h.

5. Optional: `node vendor/memodue-agent-tools/agent/cli.mjs status <account>` — pass the **account** from the create JSON, never the link. Status needs no key and charges no fee.

6. Ask for an explicit go-ahead to send the Slack DM. Say clearly that Slack and workspace admins can read the DM, and that `--reader` is what keeps the link useless to them.

7. After they agree, pipe the link file into the helper. Do not `cat`, `tee`, or `echo` the file. Do not pass the link as a flag or positional argument:

```
node send-dm.mjs --user <SLACK_USER_ID> < "$LINK_FILE"
# or:
node send-dm.mjs --email reader@example.com < "$LINK_FILE"
```

8. On success, tell the user the DM was delivered. Do not repeat the link. Delete `$LINK_FILE` and `note.txt` when they want them gone.
9. On failure, say **the link was not delivered**. The note may already exist on devnet (create already spent). Keep `$LINK_FILE` for a retry; never print it.

## Helper: `send-dm.mjs`

Node, no dependencies beyond `fetch`. Reads the link from stdin (a raw link, or official create JSON that still contains a `link` field). If create was run with `--link-out`, pipe the file, not the redacted JSON.

- `--user <Slack user id>` — `conversations.open` then `chat.postMessage`
- `--email <workspace email>` — `users.lookupByEmail` first, then the same
- `SLACK_BOT_TOKEN` from the environment
- Errors are redacted (note fragments, `#k=`, tokens). A failed send always reports that the link was not delivered.

Tests (mocked Slack only; no network, no SOL):

```
cd skills/memodue-slack-dm
npm test
```

## Why MemoDue, if Slack can schedule a message?

A scheduled Slack message only delays when the text is sent. Until then, Slack can read it, and it can be edited or cancelled. A MemoDue™ note is designed to stay sealed until its unlock time, can be bound to one wallet, and leaves an on-chain record. Slack is only the delivery channel for the secret link.
