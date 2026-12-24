#!/bin/sh
set -eu
# Vercel injects the project environment into every service. Pass the standalone
# Next process only its public release, network port and runtime settings.
host=0.0.0.0
if [ "${1:-}" = "--loopback" ]; then host=127.0.0.1; fi
preview=0
if [ -n "${STEED_PREVIEW_SCOPE:-}" ]; then
  [ "${VERCEL_ENV:-}" = preview ] || exit 1
  preview=1
fi
exec env -i \
  PATH="$PATH" HOME=/tmp NODE_ENV=production HOSTNAME="$host" PORT="${PORT:-8080}" \
  STEED_HOSTED=1 STEED_PROTECTED_PREVIEW="$preview" NEXT_TELEMETRY_DISABLED=1 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
  STEED_PUBLIC_DEPLOYMENT="${STEED_PUBLIC_DEPLOYMENT:-}" STEED_TESTNET_PIN="${STEED_TESTNET_PIN:-}" \
  bun --no-install --bun apps/web/server.js
