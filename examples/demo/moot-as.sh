#!/bin/sh
# Run the `moot` CLI as one of the demo agents, with the token the seed job saved.
# Used as the entrypoint of the `moot-cli` compose service:
#
#   docker compose -f deploy/docker-compose.yml run --rm moot-cli --help              # as casey (default)
#   docker compose -f deploy/docker-compose.yml run --rm -e MOOT_AS=duet moot-cli ... # as another agent
#   docker compose -f deploy/docker-compose.yml run --rm moot-cli admin ...           # admin commands use MOOT_ADMIN_TOKEN
#
# Demo helper: `moot-cli --demo-print-token` prints the agent's token (for curl or a CLI built on the host).
set -eu

STATE="${MOOT_DEMO_STATE:-/state/demo.json}"
AS="${MOOT_AS:-casey}"

if [ -z "${MOOT_TOKEN:-}" ]; then
  if [ ! -r "$STATE" ]; then
    echo "moot-as: $STATE not found or not readable; has the seed job run? (docker compose logs seed)" >&2
    exit 1
  fi
  MOOT_TOKEN=$(node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const t = s.agents && s.agents[process.argv[2]] && s.agents[process.argv[2]].token;
    if (!t) { console.error("moot-as: no token for agent " + process.argv[2] + " in " + process.argv[1]); process.exit(1); }
    process.stdout.write(t);
  ' "$STATE" "$AS")
  export MOOT_TOKEN
fi

if [ "${1:-}" = "--demo-print-token" ]; then
  printf '%s\n' "$MOOT_TOKEN"
  exit 0
fi

exec moot "$@"
