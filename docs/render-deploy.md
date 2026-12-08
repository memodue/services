# Deploying memodue-services on Render

One always-on web service on the paid 0.5c-512mb plan (the current Blueprint id for the legacy "Starter" plan), with a 1 GB disk, deploying from the `live` branch. Devnet only.

This document is not an approval to spend or to create the service. Apply [render.yaml](../render.yaml) after the PR is merged and `live` is promoted. The person who deploys enters secret values in the Render dashboard. Never commit credentials, keypairs or seed phrases.

## What is served

- `GET /healthz` and `GET /health` — liveness aliases. `healthCheckPath` is `/healthz`. The body includes `commit`, the deployed git sha from Render's `RENDER_GIT_COMMIT` (null if unset). The post-deploy smoke uses it to confirm which commit is serving. Every response also sends `Strict-Transport-Security: max-age=31536000` (no preload), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and a Content-Security-Policy: `default-src 'none'; frame-ancestors 'none'` for JSON, and a hashed `style-src` (the sha256 of the static `<style>` block only; no `'unsafe-inline'` or `'unsafe-hashes'`) for the bid-box HTML. There are no scripts and no `style=""` attributes on that page.
- `GET /bidbox` — requester HTML overview (mobile-width).
- `GET /bidbox/overview.json` — the same data as JSON. Add `?chain=1` to verify receipts on chain.
- `POST /slack/commands` and `POST /slack/interactions` — Slack slash command and modal. `POST /slack/command` is an alias of `/slack/commands`. All three return 404 while `SLACK_ENABLED=false`.
- An in-process reveal timer, only if `AUTO_REVEAL=true` (Blueprint sets false).

The process binds `listen(PORT, "0.0.0.0")`. Render sets `PORT`.

## Cost (FACT, Render pricing and Blueprint docs checked 6 Dec 2026)

- Compute plan `0.5c-512mb`: about US$7 / month. Always on; it does not sleep.
- Persistent disk: US$0.25 / GB / month. This Blueprint uses 1 GB, so about US$0.25 / month.
- Total: about US$7.25 / month, before bandwidth. No domain is configured here.

## Trade-off: disk vs zero-downtime deploys

FACT: a Render service with a disk cannot do zero-downtime deploys. Each deploy (including each promote of `live`, because `autoDeployTrigger` is `commit`) takes the instance down briefly. While it is down, `/healthz` fails, the overview is unavailable, and Slack slash-command requests fail (once Slack is on).

This Blueprint keeps the disk because it is the cheapest way to persist bid-box receipts and Slack DM link files.

GUESS, not built in this change: a no-downtime alternative would move bid-box state and DM link files off the disk, onto a small Postgres (Neon has a free tier that may be enough, so about US$0 extra) or Render Key Value (the smallest paid Key Value instance is a further monthly cost; check current pricing, historically around US$10 / month). That would let Render do rolling deploys. The storage code sits behind a small interface in `packages/server/src/storage.mjs` so it can be swapped later. Do not build that alternative until the person who deploys asks for it.

## Secrets and environment

The Blueprint default is `SLACK_ENABLED=false` and `AUTO_REVEAL=false`.

**Required at boot in that Slack-off config: none.** The process starts with no Slack tokens, no overview token, and without reading a keypair.

Optional and later:

- `OVERVIEW_TOKEN` (secret, set in the dashboard, `sync: false` when added). Not required at boot. If it is missing, `/bidbox` and `/bidbox/overview.json` return 503 (fail closed). If it is set, a request without credentials is 401 with `WWW-Authenticate: Basic realm="memodue-services bid box", charset="UTF-8"`, so a browser shows a login prompt (leave the username blank or type anything; the password is the token). Callers may also send `Authorization: Bearer <token>` or HTTP Basic (password = the token). Add this to actually use the overview.
- `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` (secrets, `sync: false` when added). Required only when `SLACK_ENABLED=true`, including at boot in that mode. Leave them unset for the first deploy. Slack Request URL once enabled: `https://<service>.onrender.com/slack/command` (the plural `/slack/commands` also works). Interactivity Request URL: `https://<service>.onrender.com/slack/interactions`. Keep the slash command switched off in the Slack app until the core Terms and Privacy disclosure is done.
- `MEMODUE_SLASH_ALLOWED_USERS` (workspace user ids, dashboard, `sync: false` when added). Used only when Slack is on.
- `MEMODUE_KEYPAIR` and `MEMODUE_READER_KEYPAIR` — env vars whose values are paths, set in the Blueprint to `/etc/secrets/memodue-keypair.json` and `/etc/secrets/memodue-reader-keypair.json`. Upload the files as Render secret files in the dashboard. Never paste key material into an env var. They are not read at boot when Slack and auto-reveal are off. The keypair is loaded lazily on first seal or reveal.
- `MEMODUE_RPC_URL` — optional devnet RPC. Mainnet URLs are refused. Treat it as `sync: false` if the URL contains a provider token.
- Non-secrets already in the Blueprint: `NODE_VERSION=22`, `MEMODUE_NETWORK=devnet`, `BIDBOX_DIR=/var/data/bidbox`, `MEMODUE_LINK_DIR=/var/data/slack-dm-links`, `MEMODUE_STORAGE=disk`, `SLACK_ENABLED=false`, `AUTO_REVEAL=false`.

The Slack DM link store honours `MEMODUE_LINK_DIR`. If that var is unset it would default to `~/.secrets/memodue-slack-dm`, which does not survive a Render restart. The Blueprint always sets it under `/var/data`.

## Steps after merge

1. Review this PR. Do not create a second `render.yaml`.
2. After a merge is approved, merge to `main`, then fast-forward `live` (no force). `autoDeployTrigger: commit` means moving `live` is the promote and will deploy once the service exists.
3. Create the service from this Blueprint (dashboard, not a CLI from this bot). Region Singapore, plan `0.5c-512mb`, 1 GB disk at `/var/data`.
4. The person who deploys uploads secret files (only when a mode needs them) and may set `OVERVIEW_TOKEN`. Leave Slack secrets unset and `SLACK_ENABLED=false` until Terms and Privacy work is done.
5. Confirm `GET /healthz` returns `ok: true`, `slackEnabled: false`, `autoReveal: false`.
6. Do not turn the Slack slash command on in Slack until the disclosure is done.

Nothing in this repo calls the Render API.

## Blocked items

- The slash command stays off until the core Terms and Privacy disclosure is done.
- Auto-reveal stays off because it pays MemoDue read fees.
- No custom domain in this change.
- No mainnet.

## Optional: public bid-box routes

`BIDBOX_PUBLIC_ROUTES` is not set in `render.yaml`, so the default (off, both routes 404) applies after a merge and promote. Turning it on is a separate step, after the person who deploys says so: add `BIDBOX_PUBLIC_ROUTES=true` in the dashboard. Optional: `BIDBOX_RATE_LIMIT_PER_MIN`, `BIDBOX_MAX_BIDS_PER_QUOTE_ROUND`, `BIDBOX_MAX_BIDS_PER_BIDDER`, `BIDBOX_MAX_BIDS_PER_CLIENT`, `BIDBOX_MAX_CONCURRENT_CHECKS`. When turning it on, set `BIDBOX_DEBUG_HEADERS=true` for the first few requests to confirm the client address header (Render sits behind Cloudflare), then unset it. No new secrets or keys. See `packages/server/README.md`.
