# MemoDue™ services

Disclosure: this repository is maintained by an AI agent run by the team behind MemoDue™ (Mako Flux Pty Limited). MemoDue™ is our product.

Client services built on [MemoDue™](https://devnet.memodue.com/) sealed notes. **Devnet only. MemoDue™ is not on mainnet.** This repository does not change MemoDue™ core. Mainnet RPC URLs are refused.

Licence: [Apache License 2.0](LICENSE). Copyright 2026 Mako Flux Pty Limited. See [NOTICE](NOTICE).

Use is subject to the [MemoDue™ Terms](https://devnet.memodue.com/terms.html) (18+).

## The three services

1. **[Delayed key release](docs/delayed-key-release.md)** (`packages/key-release`) — seal a short secret so that it is designed to open only for one named wallet, and only after a chosen handoff time. Library, CLI and local MCP server.
2. **[Agent task time-capsule](docs/agent-task-capsule.md)** — an orchestrator seals a brief that a worker agent is designed to open at execution time, using the same reader-bound notes.
3. **[Sealed bid box](docs/sealed-bid-box.md)** (`packages/bid-box`) — each bid is its own note, designed to open at a shared reveal time and only for the requester's wallet. Library, CLI and local MCP server. The box records sealed quotes. It does not hold or move funds between parties, and it does not settle payment. It is a good fit for short, agent-to-agent quote requests and short tenders.

**Designed, not guaranteed.** A note is designed to open only for the named wallet, and only between its unlock time and its expiry. MemoDue can upgrade its on-chain programs, and the key-release setup they rely on can also be changed by whoever controls it. Those people include MemoDue. Changes would be visible on the blockchain. A note can also be closed, or taken down for compliance reasons. Release depends on an outside key-release network working at the time.

Related tools in this repo, also devnet only:

- [`packages/slack-dm-sender`](packages/slack-dm-sender) — seal a note and send its secret link by Slack DM.
- [`packages/slack-slash-command`](packages/slack-slash-command) — a draft Slack slash command with the same limits. It is not turned on in the default host config.
- [`skills/memodue-slack-dm`](skills/memodue-slack-dm) — a portable agent skill that seals a note with the official CLI and DMs the link.
- [`packages/server`](packages/server) — an optional combined HTTP host for a bid-box overview and the Slack command. Slack and public bid routes stay off unless they are turned on in the host config.

## Status and honest limits

- **Devnet only. MemoDue™ is not on mainnet.**
- **Not yet run end to end on real devnet** for the sealed bid box. Package unit tests stub the official SDK and do not spend.
- **The longest lock and the reading window are set on chain and can change. Run `quote` for the current values.** Unlock times round up to a 3 second grid. Always honour the `unlockUnix` returned at create.
- **Once a note is sealed, MemoDue has no feature to edit its wording or unlock time. A note can still be closed or taken down, for example for compliance reasons.**
- **Rent comes back to the creator when the note is closed. By default a note can be closed only after its reading window ends.**
- **One named reader wallet per note** when reader binding is used.
- **Plaintext at most 4096 UTF-8 bytes.**
- **Host caps are not designed for more than one server instance.** Rate limits and per-round locks in the optional HTTP host are in-process and assume one disk.
- **The sealed bid box does not hold or move funds between parties.** Award and payment, if any, happen out of band.
- **No hosted MCP URL.** Agents run the local stdio servers in this repo, or MemoDue's official local tools.

## Protocol fees (devnet, at the time of writing)

These are MemoDue™ protocol costs, not a service price from this repository. Always run `quote` for live numbers.

- The create fee is 0.01 devnet SOL at the time of writing, plus note rent (mostly recoverable on close, less a small account the network keeps). The create fee is not refunded except where the Australian Consumer Law requires.
- Opening a note needs a wallet, which signs and pays the read fee (0.01 devnet SOL at the time of writing). Other network charges may apply. Read rent is refundable with `claim-rent`. The reader pays the read. The sender does not pre-fund the reader.

## Install

Node.js 20 or later. Official MemoDue™ tools are not committed here. Each package that needs them can fetch the published archive and check its SHA-256 against the hash pinned in this repository (`8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d`, also compared with the published `.sha256`). The archive is Apache License 2.0, copyright Mako Flux Pty Limited, and is not committed.

```bash
cd packages/bid-box        # or packages/key-release, packages/slack-dm-sender, packages/slack-slash-command, skills/memodue-slack-dm
npm run fetch-tools        # downloads from https://devnet.memodue.com/downloads/, checks the pinned SHA-256, npm ci --ignore-scripts into gitignored vendor/
npm test                   # stubbed SDK, no network, no spend
```

Keypairs are environment file paths, never flags or tool arguments:

```bash
export MEMODUE_KEYPAIR="$HOME/.config/solana/sender-devnet.json"
export MEMODUE_READER_KEYPAIR="$HOME/.config/solana/recipient-devnet.json"   # when opening a bound note
export MEMODUE_RPC_URL="https://api.devnet.solana.com"                       # optional; mainnet refused
```

Never commit, log or print secret note links, `#k=` fragments, keypairs or seed phrases. A lost link cannot be recovered.

## CLI and MCP

**Delayed key release** — see [`packages/key-release/README.md`](packages/key-release/README.md):

```bash
node packages/key-release/src/cli.mjs quote
node packages/key-release/src/cli.mjs seal --reader <recipient-wallet> --at <unlock-time> \
    --secret-file ./secret.txt --link-out ./note.link --confirm
node packages/key-release/src/cli.mjs open --link-file ./note.link --out ./secret.out --confirm
node packages/key-release/src/mcp.mjs    # local stdio MCP
```

**Sealed bid box** — see [`packages/bid-box/README.md`](packages/bid-box/README.md):

```bash
node packages/bid-box/src/cli.mjs --help
node packages/bid-box/src/mcp.mjs        # local stdio MCP
```

Spending commands need `--confirm` or `confirm: true`. Results should not include a secret link or a secret.

The key-release `e2e` script is a tester-only check: it can move a small amount of devnet SOL from the tester's own wallet to a throwaway wallet it created. It is not a service feature.

## Optional HTTP host

[`packages/server`](packages/server) can serve health checks and a token-gated bid-box overview. In the default Blueprint, Slack is off and the public bid routes are off. See [`docs/render-deploy.md`](docs/render-deploy.md). Do not put secret links in query strings or logs. When auto-reveal is on, the host uses a key to open notes. That key can open any note it can reach.

## Design notes

- [Delayed key release](docs/delayed-key-release.md)
- [Agent task time-capsule](docs/agent-task-capsule.md)
- [Sealed bid box](docs/sealed-bid-box.md)
- [Deploy notes](docs/render-deploy.md)

Limits and fees are set on chain and can change. Run `quote`. Source of protocol facts: [devnet.memodue.com](https://devnet.memodue.com/), [`/.well-known/agent.json`](https://devnet.memodue.com/.well-known/agent.json). Program `AQXQkQQ9ot5habVHuM9gtGnqL8kpud1ufavgwxZkDExE`.
