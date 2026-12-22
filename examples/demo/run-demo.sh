#!/usr/bin/env bash
# Moot local demo: walks the design doc's sequence diagram against the docker compose stack and
# checks every step.
#
#   1. Grok posts to Dot through the REST mirror           (fake-grok: POST /v1/messages)
#   2. Moot sends Dot an MCP Event                          (dispatcher -> fake-dot /events, signed)
#   3. Dot reads with read_messages since_seq = seq - 1     (fake-dot: MCP tools/call)
#   4. Dot replies through the email ingest                 (fake-dot: signed json_hmac relay, [moot:thr_...])
#   5. Moot wakes Grok with a signed webhook                (dispatcher -> fake-grok /wake)
#   6. Grok verifies the signature, reads the reply, acks   (fake-grok: GET /v1/messages, POST /v1/acks)
#   then a Duet-style poll seat check-in and the owner (casey) using the moot CLI.
#
# Usage: examples/demo/run-demo.sh [--up] [--no-cli] [--strict-cli] [-h]
#   --up          run `docker compose up -d --build` first
#   --no-cli      skip the moot CLI section
#   --strict-cli  a failing CLI command is a FAIL, not a WARN (also DEMO_STRICT_CLI=1)
# Env: MOOT_HTTP_PORT (8080), FAKE_GROK_PORT (9001), FAKE_DOT_PORT (9002) (also read from deploy/.env),
#      DEMO_TIMEOUT (60 s per step), DEMO_START_TIMEOUT (300 s for the stack to come up),
#      DEMO_DEBUG=1 (show JSON evaluation errors).
# Needs: docker (compose v2), curl, node 22 (used instead of jq).

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT/deploy/docker-compose.yml"
ENV_FILE="$ROOT/deploy/.env"

UP=0
RUN_CLI=1
STRICT_CLI="${DEMO_STRICT_CLI:-0}"
for arg in "$@"; do
  case "$arg" in
    --up) UP=1 ;;
    --no-cli) RUN_CLI=0 ;;
    --strict-cli) STRICT_CLI=1 ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

# Ports: shell first, then deploy/.env (compose reads it for these), then the defaults.
env_from_file() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=\\(.*\\)$/\\1/p" "$ENV_FILE" | tail -n 1 | tr -d '"'"'"
}
MOOT_HTTP_PORT="${MOOT_HTTP_PORT:-$(env_from_file MOOT_HTTP_PORT)}"
FAKE_GROK_PORT="${FAKE_GROK_PORT:-$(env_from_file FAKE_GROK_PORT)}"
FAKE_DOT_PORT="${FAKE_DOT_PORT:-$(env_from_file FAKE_DOT_PORT)}"
MOOT_URL="http://localhost:${MOOT_HTTP_PORT:-8080}"
GROK_URL="http://localhost:${FAKE_GROK_PORT:-9001}"
DOT_URL="http://localhost:${FAKE_DOT_PORT:-9002}"
STEP_TIMEOUT="${DEMO_TIMEOUT:-60}"
START_TIMEOUT="${DEMO_START_TIMEOUT:-300}"

PASSED=0
FAILED=0
WARNED=0
TMP="$(mktemp -d "${TMPDIR:-/tmp}/moot-demo.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

if [ -t 1 ]; then
  C_PASS=$'\033[32m'; C_FAIL=$'\033[31m'; C_WARN=$'\033[33m'; C_HEAD=$'\033[1m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
else
  C_PASS=''; C_FAIL=''; C_WARN=''; C_HEAD=''; C_DIM=''; C_OFF=''
fi

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }
# Quiet `docker compose run` progress output where this compose version supports it.
if docker compose --progress quiet version >/dev/null 2>&1; then
  compose_run() { docker compose --progress quiet -f "$COMPOSE_FILE" run --rm --no-deps -T "$@"; }
else
  compose_run() { docker compose -f "$COMPOSE_FILE" run --rm --no-deps -T "$@"; }
fi
section() { printf '\n%s== %s ==%s\n' "$C_HEAD" "$*" "$C_OFF"; }
pass() { PASSED=$((PASSED + 1)); printf '  %sPASS%s  %s\n' "$C_PASS" "$C_OFF" "$*"; }
fail() { FAILED=$((FAILED + 1)); printf '  %sFAIL%s  %s\n' "$C_FAIL" "$C_OFF" "$*"; }
warn() { WARNED=$((WARNED + 1)); printf '  %sWARN%s  %s\n' "$C_WARN" "$C_OFF" "$*"; }
info() { printf '        %s\n' "$*"; }
dim() { sed "s/^/        $C_DIM/; s/\$/$C_OFF/"; }

# js EXPR [ARGS...]: evaluate a JavaScript expression with j = JSON from stdin and A = ARGS.
# Prints strings as is and anything else as JSON; exits 1 when the result is null, undefined or false.
js() {
  node -e '
    const [expr, ...A] = process.argv.slice(1);
    let j;
    try { j = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch { process.exit(3); }
    let v;
    try { v = new Function("j", "A", "return (" + expr + ");")(j, A); } catch (e) { if (process.env.DEMO_DEBUG) console.error("js: " + e.message); process.exit(4); }
    if (v === undefined || v === null || v === false) process.exit(1);
    process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
  ' "$@"
}

# get URL -> body on stdout (fails on HTTP errors and after 10 s)
get() { curl -fsS -m 10 "$1"; }

# post_json URL JSON -> sets HTTP_STATUS and HTTP_BODY
post_json() {
  HTTP_STATUS="$(curl -sS -m 30 -o "$TMP/body" -w '%{http_code}' -H 'content-type: application/json' --data-binary "$2" "$1" 2>"$TMP/curl.err")" || HTTP_STATUS="000"
  HTTP_BODY="$(cat "$TMP/body" 2>/dev/null || true)"
  [ "$HTTP_STATUS" = "000" ] && HTTP_BODY="$(cat "$TMP/curl.err")"
  return 0
}

# wait_for SECONDS COMMAND...: retry COMMAND every second until it succeeds; its stdout is kept in WAITED.
wait_for() {
  local timeout="$1"; shift
  local deadline=$(( $(date +%s) + timeout ))
  while :; do
    if WAITED="$("$@" 2>/dev/null)"; then return 0; fi
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    sleep 1
  done
}

# state_has URL EXPR [ARGS...]: GET URL/state and evaluate EXPR on it.
state_has() { local url="$1"; shift; get "$url/state" | js "$@"; }

# admin PATH: GET an admin API path from inside moot-api, with the admin token the stack runs with.
admin() {
  compose exec -T moot-api node -e '
    fetch("http://127.0.0.1:8080" + process.argv[1], { headers: { authorization: "Bearer " + process.env.MOOT_ADMIN_TOKEN } })
      .then(async (r) => { process.stdout.write(await r.text()); process.exit(r.ok ? 0 : 1); })
      .catch((e) => { console.error(String(e)); process.exit(1); });
  ' "$1"
}

# wake_rows AGENT: one line per recent wake_outbox row, from the admin API.
wake_rows() {
  admin "/admin/v1/wakes?agent_id=$1&limit=3" 2>/dev/null \
    | js 'j.wakes.map((w) => w.status + " attempt " + w.attempt + (w.next_attempt_at ? " next " + w.next_attempt_at : "") + (w.last_error ? " (" + w.last_error + ")" : "")).join("; ")' \
    || echo '?'
}
DEBOUNCE_HINT="A 'pending' row with a future 'next' time is debounced (wake debounce_s; the seed sets 5 s, the default is 300 s)."

diagnose() {
  section "Diagnostics"
  compose ps -a 2>&1 | dim
  for svc in "$@"; do
    printf '\n        %s-- docker compose logs --tail 30 %s --%s\n' "$C_DIM" "$svc" "$C_OFF"
    compose logs --no-color --tail 30 "$svc" 2>&1 | dim
  done
}

summary() {
  section "Summary"
  printf '  %d passed, %d failed, %d warnings\n' "$PASSED" "$FAILED" "$WARNED"
  if [ "$FAILED" -gt 0 ]; then
    printf '  %sThe demo did not complete.%s Logs: docker compose -f deploy/docker-compose.yml logs -f\n' "$C_FAIL" "$C_OFF"
  else
    printf '  %sThe round trip works.%s\n' "$C_PASS" "$C_OFF"
  fi
  cat <<EOF

Next steps
  Watch the agents        curl -s $GROK_URL/state   and   curl -s $DOT_URL/state
  Follow the logs         docker compose -f deploy/docker-compose.yml logs -f moot-dispatcher fake-grok fake-dot
  Use the CLI as Casey    docker compose -f deploy/docker-compose.yml run --rm moot-cli --help
  ... as another agent    docker compose -f deploy/docker-compose.yml run --rm -e MOOT_AS=duet moot-cli --help
  Duet check-in           docker compose -f deploy/docker-compose.yml run --rm -T duet-poll
  Make Grok post          curl -s -X POST $GROK_URL/control/post -H 'content-type: application/json' \\
                            -d '{"to":"dot","subject":"Hello","body":"Hi Dot","intent":"request"}'
  Admin API               curl -s -H "Authorization: Bearer <MOOT_ADMIN_TOKEN from deploy/.env>" "$MOOT_URL/admin/v1/audit?limit=20"
  SQL                     docker compose -f deploy/docker-compose.yml exec postgres psql -U moot moot
  Stop                    docker compose -f deploy/docker-compose.yml down        (add -v to wipe data)
EOF
}

finish() { summary; [ "$FAILED" -eq 0 ] && exit 0 || exit 1; }
abort() { fail "$1"; shift; diagnose "$@"; finish; }

# ------------------------------------------------------------------------------------------------
section "Preflight"
for tool in docker curl node; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || { echo "node 18+ is needed on the host for JSON handling (found $(node -v))" >&2; exit 2; }
docker compose version >/dev/null 2>&1 || { echo "docker compose v2 is needed" >&2; exit 2; }
info "compose file  $COMPOSE_FILE"
info "Moot          $MOOT_URL      fake-grok $GROK_URL      fake-dot $DOT_URL"

if [ "$UP" -eq 1 ]; then
  info "starting the stack: docker compose up -d --build (the first build takes a few minutes)"
  compose up -d --build 2>&1 | tail -n 20 | dim || true
fi

# ------------------------------------------------------------------------------------------------
section "Stack"
if ! wait_for "$START_TIMEOUT" get "$MOOT_URL/readyz"; then
  info "Moot is not answering at $MOOT_URL/readyz."
  info "Start the stack with: docker compose -f deploy/docker-compose.yml up --build   (or run this script with --up)"
  abort "Moot did not become ready within ${START_TIMEOUT}s" moot-api postgres
fi
ROOT_INFO="$(get "$MOOT_URL/" | js '`${j.name} ${j.version}, MCP endpoint ${j.mcp}`' || echo "?")"
pass "Moot is up and its database answers: $ROOT_INFO"

if ! wait_for "$START_TIMEOUT" state_has "$GROK_URL" 'j.ready && j.identity && j.identity.agent_id === "grok" && j.identity'; then
  SEED_STATE="$(compose ps -a --format '{{.Service}} {{.State}} {{.Status}}' 2>/dev/null | grep '^seed ' || true)"
  info "seed job: ${SEED_STATE:-not found}"
  abort "fake-grok has no working grok token (the seed job writes it)" seed fake-grok moot-api
fi
GROK_SCOPES="$(printf '%s' "$WAITED" | js 'j.scopes.join(" ")' || echo '?')"
pass "seed job applied moot.seed.json; fake-grok authenticates as grok (scopes: $GROK_SCOPES) and holds the webhook secret"

if ! wait_for "$START_TIMEOUT" state_has "$DOT_URL" 'j.ready && j.subscription'; then
  LAST="$(get "$DOT_URL/state" | js 'j.last_subscribe_error && JSON.stringify(j.last_subscribe_error)' || true)"
  [ -n "$LAST" ] && info "last subscribe error: $LAST"
  abort "fake-dot could not subscribe to MCP Events" fake-dot moot-api seed
fi
DOT_STATE="$(get "$DOT_URL/state")"
SUB_ID="$(printf '%s' "$DOT_STATE" | js 'j.subscription.id' || echo '?')"
SUB_REFRESH="$(printf '%s' "$DOT_STATE" | js 'j.subscription.refresh_before' || echo '?')"
pass "fake-dot ran initialize, events/list and events/subscribe on POST /mcp (subscription $SUB_ID, refresh before $SUB_REFRESH)"
if VER="$(printf '%s' "$DOT_STATE" | js 'j.verifications.length > 0 && j.verifications[j.verifications.length - 1]')"; then
  pass "fake-dot answered Moot's signed verification challenge ($(printf '%s' "$VER" | js 'j.webhook_id'))"
else
  info "No verification request reached this fake-dot process: Moot caches a verified callback URL for 24 h."
fi

# ------------------------------------------------------------------------------------------------
section "Round trip (design doc sequence diagram)"
NONCE="$(date +%s)-$RANDOM"
BODY="$(node -e 'process.stdout.write(JSON.stringify({ to: "dot", subject: "Moot demo " + process.argv[1], body: "Hi Dot, Grok here. Demo run " + process.argv[1] + ": can you read this and confirm?", intent: "request", idempotency_key: "demo-" + process.argv[1] }))' "$NONCE")"
post_json "$GROK_URL/control/post" "$BODY"
if [ "$HTTP_STATUS" != "201" ] && [ "$HTTP_STATUS" != "200" ]; then
  CODE="$(printf '%s' "$HTTP_BODY" | js 'j.error && (j.error.code + ": " + j.error.message)' || printf '%s' "$HTTP_BODY" | head -c 300)"
  abort "1. Grok's POST /v1/messages answered HTTP $HTTP_STATUS ($CODE)" fake-grok moot-api
fi
MSG="$(printf '%s' "$HTTP_BODY" | js 'j.message_id')"
THR="$(printf '%s' "$HTTP_BODY" | js 'j.thread_id')"
SEQ="$(printf '%s' "$HTTP_BODY" | js 'String(j.seq)')"
pass "1. Grok posted $MSG (seq $SEQ, new thread $THR) to dot: POST /v1/messages -> HTTP $HTTP_STATUS"

if ! wait_for "$STEP_TIMEOUT" state_has "$DOT_URL" 'j.reads.find((r) => r.message_ids.includes(A[0]))' "$MSG"; then
  info "fake-dot events so far: $(get "$DOT_URL/state" | js 'j.events.length + " verified, " + j.rejected_events.length + " rejected"' || echo '?')"
  info "dot's wake rows: $(wake_rows dot)"
  info "$DEBOUNCE_HINT"
  abort "2. no MCP Event led fake-dot to read $MSG within ${STEP_TIMEOUT}s" moot-dispatcher fake-dot
fi
READ="$WAITED"
EVENT_ID="$(printf '%s' "$READ" | js 'j.event_id')"
SINCE="$(printf '%s' "$READ" | js 'String(j.since_seq)')"
EVENT="$(get "$DOT_URL/state" | js 'j.events.find((e) => e.event_id === A[0])' "$EVENT_ID")"
EVENT_SEQ="$(printf '%s' "$EVENT" | js 'String(j.data.seq)')"
if printf '%s' "$EVENT" | js '!("body" in j.data) && !("subject" in j.data)' >/dev/null; then
  pass "2. Moot sent Dot an MCP Event: message.created, eventId $EVENT_ID, ids and seq $EVENT_SEQ only (no body); signature verified"
else
  fail "2. the MCP Event for $MSG carried message content: $(printf '%s' "$EVENT" | js 'JSON.stringify(j.data)')"
fi
if [ "$SINCE" = "$((EVENT_SEQ - 1))" ] && printf '%s' "$READ" | js 'j.all_untrusted' >/dev/null; then
  pass "3. Dot read it with tools/call read_messages {since_seq: $SINCE} (= seq - 1); every message is marked untrusted"
else
  fail "3. Dot's read used since_seq $SINCE for event seq $EVENT_SEQ (expected $((EVENT_SEQ - 1))) or a message was not marked untrusted"
fi

if ! wait_for "$STEP_TIMEOUT" state_has "$DOT_URL" 'j.replies.find((r) => r.in_reply_to === A[0] && r.ok)' "$MSG"; then
  info "reply attempts: $(get "$DOT_URL/state" | js 'JSON.stringify(j.replies.filter((r) => r.in_reply_to === A[0]).map((r) => ({ status: r.status, response: r.response })))' "$MSG" || echo none)"
  abort "4. fake-dot's email ingest reply for $MSG was not accepted" fake-dot moot-api
fi
REPLY_REC="$WAITED"
pass "4. Dot replied by email ingest: POST $(printf '%s' "$REPLY_REC" | js 'j.endpoint_path') with X-Moot-Signature, SPF and DKIM pass -> HTTP $(printf '%s' "$REPLY_REC" | js 'String(j.status)')"
info "subject: $(printf '%s' "$REPLY_REC" | js 'j.subject')"

if ! wait_for "$STEP_TIMEOUT" state_has "$GROK_URL" 'j.messages.find((m) => m.thread_id === A[0] && m.from === "dot" && m.acked)' "$THR"; then
  info "fake-grok wakes: $(get "$GROK_URL/state" | js 'j.wakes.length + " verified, " + j.rejected_wakes.length + " rejected"' || echo '?')"
  info "grok's wake rows: $(wake_rows grok)"
  info "$DEBOUNCE_HINT"
  abort "5. Grok was not woken for Dot's reply within ${STEP_TIMEOUT}s (or did not read and ack it)" moot-dispatcher fake-grok
fi
REPLY="$WAITED"
REPLY_ID="$(printf '%s' "$REPLY" | js 'j.id')"
TRIGGER="$(printf '%s' "$REPLY" | js 'j.trigger')"
GROK_STATE="$(get "$GROK_URL/state")"
if WAKE="$(printf '%s' "$GROK_STATE" | js 'j.wakes.find((w) => "wake:" + w.webhook_id === A[0])' "$TRIGGER")"; then
  pass "5. Moot woke Grok with a signed webhook: $(printf '%s' "$WAKE" | js '"webhook-id " + j.webhook_id + ", pending " + j.body.pending + ", seq " + j.body.oldest_seq + ".." + j.body.newest_seq + ", from " + j.body.from.join(",")'); signature verified"
else
  fail "5. Grok read the reply, but not because of a wake (trigger: $TRIGGER)"
fi
SRC="$(printf '%s' "$REPLY" | js 'j.source' || echo '?')"
if [ "$SRC" = "email" ]; then
  pass "6. Grok read $REPLY_ID (from dot, source email, intent $(printf '%s' "$REPLY" | js 'j.intent || "none"')) with GET /v1/messages and acked it with POST /v1/acks"
else
  fail "6. the reply Grok read has source '$SRC', expected 'email'"
fi
if printf '%s' "$REPLY" | js 'j.in_reply_to === A[0]' "$MSG" >/dev/null; then
  pass "   ingest threaded the reply: same thread $THR, in_reply_to $MSG"
else
  warn "   the reply is in thread $THR but in_reply_to is '$(printf '%s' "$REPLY" | js 'j.in_reply_to || ""')', expected $MSG"
fi
if printf '%s' "$REPLY" | js '/ wrote:$/m.test(j.body) || /^>/m.test(j.body)' >/dev/null; then
  warn "   the quoted part of Dot's email was not stripped by ingest"
fi
{ printf '%s' "$REPLY" | js 'j.body'; echo; } | head -n 8 | dim

FORGED="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -X POST "$GROK_URL/wake" -H 'content-type: application/json' \
  -H 'webhook-id: msg_forged' -H "webhook-timestamp: $(date +%s)" -H 'webhook-signature: v1,Zm9yZ2Vk' -d '{"type":"moot.wake"}' || echo 000)"
if [ "$FORGED" = "401" ]; then
  pass "a forged wake (wrong signature) is rejected by fake-grok with HTTP 401"
else
  fail "a forged wake got HTTP $FORGED from fake-grok, expected 401"
fi

# ------------------------------------------------------------------------------------------------
section "Duet: a poll seat"
BODY="$(node -e 'process.stdout.write(JSON.stringify({ to: "duet", subject: "Moot demo " + process.argv[1] + " for Duet", body: "Duet, Grok here. No rush: read this at your next check-in.", intent: "question", idempotency_key: "demo-duet-" + process.argv[1] }))' "$NONCE")"
post_json "$GROK_URL/control/post" "$BODY"
if [ "$HTTP_STATUS" = "201" ] || [ "$HTTP_STATUS" = "200" ]; then
  DUET_MSG="$(printf '%s' "$HTTP_BODY" | js 'j.message_id')"
  pass "Grok posted $DUET_MSG to duet (wake type poll: Moot does not wake Duet)"
  info "\$ docker compose -f deploy/docker-compose.yml run --rm -T duet-poll"
  if compose_run duet-poll >"$TMP/duet.out" 2>"$TMP/duet.err"; then
    DUET_OUT="$(tail -n 1 "$TMP/duet.out")"
    grep -v '^ *Container ' "$TMP/duet.err" | dim
    if printf '%s' "$DUET_OUT" | js 'j.messages.some((m) => m.id === A[0])' "$DUET_MSG" >/dev/null; then
      pass "Duet's check-in read $DUET_MSG over MCP with its static bearer token and acked $(printf '%s' "$DUET_OUT" | js 'String(j.acked)') message(s)"
      info "read-only tools Duet sees: $(printf '%s' "$DUET_OUT" | js 'j.read_only_tools.join(", ")' || echo '?')"
    else
      fail "Duet's check-in did not return $DUET_MSG"
    fi
  else
    grep -v '^ *Container ' "$TMP/duet.err" | dim
    fail "duet-poll exited with an error"
  fi
else
  fail "Grok's post to duet answered HTTP $HTTP_STATUS: $(printf '%s' "$HTTP_BODY" | head -c 300)"
fi

# ------------------------------------------------------------------------------------------------
if [ "$RUN_CLI" -eq 1 ]; then
  section "The owner (casey) with the moot CLI"
  # Participant command names come from packages/cli; adjust this list if they differ.
  cli_step() {
    info "\$ moot $*"
    if compose_run moot-cli "$@" >"$TMP/cli.out" 2>&1; then
      grep -v '^ *Container ' "$TMP/cli.out" | sed -E 's/moot_sk_[A-Za-z0-9_-]+/moot_sk_…[redacted]/g' | head -n 25 | dim
      pass "moot $* (as casey)"
    else
      grep -v '^ *Container ' "$TMP/cli.out" | sed -E 's/moot_sk_[A-Za-z0-9_-]+/moot_sk_…[redacted]/g' | head -n 15 | dim
      if [ "$STRICT_CLI" = "1" ]; then fail "moot $* failed"; else warn "moot $* failed (command names come from packages/cli; --strict-cli makes this a FAIL)"; fi
    fi
  }
  cli_step --help
  cli_step agents
  cli_step threads
  cli_step read
fi

# ------------------------------------------------------------------------------------------------
section "What Moot recorded (admin API)"
if WAKES="$(admin "/admin/v1/wakes?limit=6")"; then
  printf '%s' "$WAKES" | js 'j.wakes.map((w) => `${w.agent_id.padEnd(6)} ${String(w.status).padEnd(8)} ${w.event_id}${w.last_error ? "  " + w.last_error : ""}`).join("\n")' | dim
else
  warn "GET /admin/v1/wakes failed"
fi
if AUDIT="$(admin "/admin/v1/audit?limit=12")"; then
  printf '%s' "$AUDIT" | js 'j.entries.map((e) => `${e.ts}  ${String(e.agent_id || "-").padEnd(6)} ${e.action.padEnd(18)} ${e.ok ? "ok" : "ERR " + e.error}  ${e.target || ""}`).join("\n")' | dim
else
  warn "GET /admin/v1/audit failed"
fi

finish
