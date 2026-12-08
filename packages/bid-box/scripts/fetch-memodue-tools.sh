#!/usr/bin/env bash
# Fetch the official MemoDue devnet agent tools. Do not commit the archive or vendor/.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENDOR="$ROOT/vendor"
BASE="https://devnet.memodue.com/downloads"
ARCHIVE="memodue-agent-tools.tar.gz"
# Pinned SHA-256 of the published archive (Apache-2.0, NOTICE: Copyright 2026 Mako Flux Pty Limited).
EXPECTED_SHA256="8faf688aa5f8724b817ae957f283a3363b86538d3b3bebad58a58edac8552d3d"

mkdir -p "$VENDOR"
cd "$VENDOR"
curl -fsSLO "$BASE/$ARCHIVE"
curl -fsSLO "$BASE/$ARCHIVE.sha256"
got="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
published="$(awk '{print $1}' "$ARCHIVE.sha256")"
if [ "$got" != "$EXPECTED_SHA256" ] || [ "$published" != "$EXPECTED_SHA256" ]; then
  echo "SHA-256 mismatch for $ARCHIVE" >&2
  echo "  expected:  $EXPECTED_SHA256" >&2
  echo "  computed:  $got" >&2
  echo "  published: $published" >&2
  exit 1
fi
sha256sum -c "$ARCHIVE.sha256"
rm -rf memodue-agent-tools
tar -xzf "$ARCHIVE"
cd memodue-agent-tools
npm ci --ignore-scripts
echo "Official tools ready at $VENDOR/memodue-agent-tools"
