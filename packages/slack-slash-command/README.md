# Slack `/memodue` slash command

A small Node (ESM) HTTP service: a Slack slash command `/memodue` seals a MemoDue note on **Solana devnet** and sends the secret link to the recipient by Slack DM. The sender is told the note account and unlock time only — never the link.

This package wraps the official MemoDue SDK. It does not change MemoDue core. It is not mainnet. It is not deployed by this change.

The confirm step shows the live MemoDue `quote` (protocol fees). These are MemoDue™ protocol costs, not a service price. The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.

See also: **Designed, not guaranteed** in the [root README](../../README.md).

## Privacy

The secret text is typed in a Slack modal, so it passes through Slack and then through the MemoDue Services process before the note is sealed. It is not encrypted in the sender's browser first. Slack and workspace admins may be able to see that text, and the person who runs the service can see it until it is sealed. After sealing, Slack DMs that carry the link can also be read by Slack and by workspace admins. Binding the note to the recipient's Solana wallet stops anyone else from reading the note with that link. If you omit the wallet, anyone who has the full link can read the note after it unlocks, until it expires, is closed, or is taken down, and can forward the link on. Do not use this command for real secrets. This is a devnet test service.

## What it does

1. `/memodue` opens a modal: recipient (user picker), optional recipient wallet, unlock time (the live range from `quote`), and the secret text (MemoDue cap 4096 UTF-8 bytes; Slack's field may cap characters below that).
2. On submit, the service fetches a devnet `quote` (no spend) and shows a confirm step with that quote.
3. On confirm, it seals with official `createAgentNote` (with `reader` when a wallet was given). Each seal spends from the **service wallet**.
4. It opens a DM (`conversations.open` + `chat.postMessage`) and sends the recipient the link and unlock time.
5. It replies ephemerally to the sender with the note account and unlock time only.
6. If the DM fails after a successful seal, the sender is told the link was not delivered and was not stored. The link cannot be recovered from this service.

Only Slack user IDs in `MEMODUE_SLASH_ALLOWED_USERS` may use the command. Requests are rate-limited per user. Mainnet RPC URLs are refused.

## Local run

Needs Node.js 20+ (Render plans in this repo pin `NODE_VERSION=22`). Official tools are not committed:

```
cd packages/slack-slash-command
npm run fetch-tools
```

That downloads `https://devnet.memodue.com/downloads/memodue-agent-tools.tar.gz`, checks the pinned SHA-256 (`8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d`) and the published `.sha256`, unpacks into gitignored `vendor/`, and runs `npm ci --ignore-scripts`. The archive is Apache License 2.0, copyright Mako Flux Pty Limited, and is not committed.

Copy `.env.example` and set values in your shell (never commit them):

```
export SLACK_BOT_TOKEN="<bot-token>"
export SLACK_SIGNING_SECRET="<signing-secret>"
export MEMODUE_KEYPAIR="$HOME/.config/solana/devnet-keypair.json"
export MEMODUE_RPC_URL="https://api.devnet.solana.com"
export MEMODUE_SLASH_ALLOWED_USERS="U0123456789"
export PORT=3000
npm test          # mocked Slack and SDK; no Slack calls, no devnet spend
node src/server.mjs
```

`MEMODUE_KEYPAIR` is a filesystem path, not the key material. The process also honours Render's `PORT`. For a tunnel in development, point the Slack app request URLs at this process.

`GET /health` returns 200 if the process is up. It reports that the official devnet genesis is required (`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`). It does not call `quote`, and it never returns tokens, keypairs, note links, or plaintext.

Never log or print a note link, `#k=`, a Slack token, the signing secret, or a keypair. A lost link cannot be recovered.

## Slack app manifest (example)

Create the Slack app yourself (this repository does not create one). Request URLs are placeholders until a host exists after a later, approved deploy.

```yaml
display_information:
  name: MemoDue (devnet)
  description: Seal a devnet MemoDue note and send the link by Slack DM
features:
  bot_user:
    display_name: MemoDue
    always_online: false
  slash_commands:
    - command: /memodue
      url: https://example.invalid/slack/commands
      description: Seal a MemoDue note and DM the link
      usage_hint: ""
      should_escape: false
oauth_config:
  scopes:
    bot:
      - commands
      - chat:write
      - im:write
settings:
  interactivity:
    is_enabled: true
    request_url: https://example.invalid/slack/interactions
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

Bot token scopes: `commands`, `chat:write`, `im:write`. Signing secret verification uses Slack signature v0 (HMAC-SHA256, 5-minute timestamp window) on both `/slack/commands` and `/slack/interactions`.

## Deploy

Not in this change. This command is not turned on in the default host config, and this package has no `render.yaml` of its own. Promotion is from reviewed `main` onto `live`, as in [docs/render-deploy.md](../../docs/render-deploy.md), only when a deploy has been approved. Env vars and the keypair secret file are set only in the host dashboard, never in git.

Env names: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `MEMODUE_KEYPAIR` (secret file path), `MEMODUE_RPC_URL` (https devnet only), `MEMODUE_SLASH_ALLOWED_USERS`, plus `PORT` and optionally `NODE_VERSION`.
