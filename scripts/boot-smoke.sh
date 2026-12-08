#!/usr/bin/env bash
# Boot packages/server the way render.yaml does (Slack off, auto-reveal off,
# no secrets, temp data dirs), then run scripts/smoke.mjs against it.
# Local use: bash scripts/boot-smoke.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PORT="${SMOKE_PORT:-3917}"
TMP="$(mktemp -d)"
LOG="$TMP/server.log"
SHA="${GITHUB_SHA:-0123456789abcdef0123456789abcdef01234567}"
SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

# env -i: the server sees only these variables, so it proves no secret is needed.
env -i PATH="$PATH" HOME="$TMP" \
  NODE_ENV=production PORT="$PORT" HOST=127.0.0.1 \
  MEMODUE_NETWORK=devnet MEMODUE_STORAGE=disk \
  SLACK_ENABLED=false AUTO_REVEAL=false \
  BIDBOX_DIR="$TMP/bidbox" MEMODUE_LINK_DIR="$TMP/links" \
  RENDER_GIT_COMMIT="$SHA" \
  node packages/server/src/server.mjs >"$LOG" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 50); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "server exited early:"; cat "$LOG"; exit 1
  fi
  sleep 0.2
done

if EXPECT_COMMIT="$SHA" EXPECT_BIDBOX_STATUS=503 node scripts/smoke.mjs "http://127.0.0.1:$PORT"; then
  echo "boot smoke passed"
else
  echo "--- server log ---"; cat "$LOG"; exit 1
fi
