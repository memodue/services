#!/usr/bin/env bash
# Render build: fetch official MemoDue devnet tools into each package the
# server imports, so AUTO_REVEAL or Slack can load the SDK later without a
# rebuild of this step. Do not commit vendor/.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"
for pkg in bid-box slack-slash-command slack-dm-sender; do
  echo "fetch-tools: packages/$pkg"
  (cd "packages/$pkg" && npm run fetch-tools)
done
echo "render build ready"
