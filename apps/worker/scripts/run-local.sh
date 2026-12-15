#!/usr/bin/env bash
# Build the Worker bundle, run it in workerd (wrangler dev --local) against a throwaway Postgres database,
# run scripts/smoke.mjs, then stop the Worker and drop the database.
#
#   PG_ADMIN_URL   Postgres URL with CREATE DATABASE rights (default postgres://moot:moot@127.0.0.1:5432/moot)
#   MOOT_CF_DB     database to create and drop (default moot_cf_dev)
#   PORT           local Worker port (default 8787)
#   SKIP_BUILD=1   reuse dist/worker.js
#   KEEP_DB=1      keep the database afterwards
#   EXTRA_VARS     extra KEY=VALUE lines for the Worker (e.g. MOOT_DISPATCH_AFTER_POST=false)
#   EMAIL_RELAY=1  also run apps/email-relay on port 8788 and deliver test mail through it (needs its bundle)
set -euo pipefail

worker_dir="$(cd "$(dirname "$0")/.." && pwd)"
repo_dir="$(cd "$worker_dir/../.." && pwd)"
PG_ADMIN_URL="${PG_ADMIN_URL:-postgres://moot:moot@127.0.0.1:5432/moot}"
MOOT_CF_DB="${MOOT_CF_DB:-moot_cf_dev}"
PORT="${PORT:-8787}"
[[ "$MOOT_CF_DB" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "MOOT_CF_DB must be a plain lower-case identifier" >&2; exit 1; }

db_url="$(node -e 'const u=new URL(process.argv[1]); u.pathname="/"+process.argv[2]; console.log(u.toString())' "$PG_ADMIN_URL" "$MOOT_CF_DB")"
pgadmin() { (cd "$worker_dir" && node -e '
  const pg = require("pg");
  (async () => { const c = new pg.Client(process.argv[1]); await c.connect(); await c.query(process.argv[2]); await c.end(); })()
    .catch((e) => { console.error(e.message); process.exit(1); });' "$PG_ADMIN_URL" "$1"); }

tmp="$(mktemp -d)"
wrangler_pid=""
cleanup() {
  if [[ -n "$wrangler_pid" ]]; then kill -- "-$wrangler_pid" 2>/dev/null || kill "$wrangler_pid" 2>/dev/null || true; wait "$wrangler_pid" 2>/dev/null || true; fi
  if [[ "${KEEP_DB:-0}" != "1" ]]; then pgadmin "DROP DATABASE IF EXISTS $MOOT_CF_DB WITH (FORCE)" && echo "dropped database $MOOT_CF_DB"; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then (cd "$repo_dir" && npm run build >/dev/null) && echo "built $(cd "$worker_dir" && ls -l dist/worker.js | awk '{print $5}') bytes: apps/worker/dist/worker.js"; fi

pgadmin "DROP DATABASE IF EXISTS $MOOT_CF_DB WITH (FORCE)"
pgadmin "CREATE DATABASE $MOOT_CF_DB"
echo "created database $MOOT_CF_DB"

admin_token="dev-admin-$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')"
{
  echo "MOOT_ENCRYPTION_KEY=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')"
  echo "MOOT_SESSION_SECRET=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  echo "MOOT_OWNER_SECRET=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')"
  echo "MOOT_ADMIN_TOKEN=$admin_token"
  [[ -n "${EXTRA_VARS:-}" ]] && printf '%s\n' "$EXTRA_VARS"
} > "$tmp/worker.env"

# Local Hyperdrive connects straight to this database. CLOUDFLARE_CF_FETCH_ENABLED=false skips wrangler's lookup of a
# sample Request.cf object on the internet.
(
  cd "$worker_dir"
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="$db_url" \
  CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false \
    exec setsid npx wrangler dev --local --ip 127.0.0.1 --port "$PORT" --test-scheduled \
      --env-file "$tmp/worker.env" --show-interactive-dev-session=false
) > "$tmp/wrangler.log" 2>&1 &
wrangler_pid=$!

for _ in $(seq 1 60); do
  curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break
  sleep 1
done
curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null || { echo "worker did not start:"; cat "$tmp/wrangler.log"; exit 1; }
echo "worker running on http://127.0.0.1:$PORT (workerd $(cd "$worker_dir" && npx workerd --version 2>/dev/null | awk '{print $2}'))"

status=0
MOOT_URL="http://127.0.0.1:$PORT" MOOT_ADMIN_TOKEN="$admin_token" MOOT_SMOKE_DATABASE_URL="$db_url" MOOT_SMOKE_EMAIL_RELAY="${EMAIL_RELAY:-0}" \
  node "$worker_dir/scripts/smoke.mjs" || status=$?

if [[ "${SHOW_LOG:-0}" == "1" || $status -ne 0 ]]; then echo "--- wrangler log ---"; grep -v '^\s*$' "$tmp/wrangler.log" | grep -v 'cdn-cgi/local/explorer' | tail -n 80; fi
exit $status
