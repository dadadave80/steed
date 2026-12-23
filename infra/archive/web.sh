#!/bin/sh
set -eu
host=0.0.0.0
if [ "${1:-}" = "--loopback" ]; then host=127.0.0.1; fi
exec env -i \
  PATH="$PATH" HOME=/tmp NODE_ENV=production HOSTNAME="$host" PORT="${PORT:-80}" \
  STEED_ARCHIVE_ONLY=1 STEED_HOSTED=1 NEXT_TELEMETRY_DISABLED=1 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
  bun --no-install --bun apps/web/server.js
