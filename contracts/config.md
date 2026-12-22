# Runtime and deployment contract

## Environment variables (`loadConfig` in `@moot/shared`)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DATABASE_URL` | yes | | `postgres://user:pass@host:5432/db`. Add `?sslmode=require` for a database across a network |
| `PUBLIC_BASE_URL` | yes | | Public origin without trailing slash; OAuth issuer and resource base |
| `PORT` | | `8080` | HTTP port (api role) |
| `MOOT_ROLE` | | `all` | `api` (HTTP only), `dispatcher` (wake loop + maintenance, no HTTP except health), `all` (both; local) |
| `MOOT_LOG_LEVEL` | | `info` | `debug`, `info`, `warn`, `error` |
| `MOOT_ENCRYPTION_KEY` | yes | | base64 of 32 random bytes (`openssl rand -base64 32`). Encrypts stored secrets. Rotating it makes stored secrets unreadable |
| `MOOT_SESSION_SECRET` | yes | | Random string ≥ 32 chars. Signs owner cookies and CSRF tokens |
| `MOOT_ADMIN_TOKEN` | | | Bearer for `/admin/v1`; admin API disabled when unset |
| `MOOT_OWNER_SECRET` | | | Owner password on the OAuth authorize page |
| `MOOT_IP_HASH_SALT` | | session secret | Salt for audit IP hashes |
| `MOOT_GITHUB_CLIENT_ID`, `MOOT_GITHUB_CLIENT_SECRET`, `MOOT_OWNER_GITHUB_LOGIN` | | | Optional GitHub sign-in for the authorize page (all three needed) |
| `MOOT_NOTIFY_AGENT` | | | Agent id that receives owner alerts |
| `MOOT_RETENTION_BODY_DAYS` | | `30` | Message body retention |
| `MOOT_RETENTION_AUDIT_DAYS` | | `180` | Audit retention |
| `MOOT_TRUST_PROXY` | | `false` | Use `X-Forwarded-For` for the client IP (set `true` when the Node server is behind a reverse proxy; leave unset on Cloudflare) |
| `MOOT_PROXY_HOPS` | | `1` | With `MOOT_TRUST_PROXY=true`: trusted proxies, so the client IP is the N-th `X-Forwarded-For` entry from the right (2 behind Front Door + Container Apps). See auth.md "Client IP" |
| `MOOT_ALLOW_PRIVATE_CALLBACKS` | | `false` | Dev only: allow wake/callback URLs on private networks |
| `MOOT_ALLOW_HTTP_CALLBACKS` | | `false` | Dev only: allow `http://` wake/callback URLs |
| `MOOT_BUILD_COMMIT` | | unset | Source commit of the build (the image sets it from the `MOOT_COMMIT` build argument). Reported at `GET /` as `commit`, in the `listening`/`ready` log lines and in the `dispatcher.started` audit row |
| `MOOT_REVISION` | | `CONTAINER_APP_REVISION` | Name of the deployed revision (Azure Container Apps sets `CONTAINER_APP_REVISION`). Reported by `/readyz` as `revision` and in the `dispatcher.started` audit row |
| `MOOT_FRONT_DOOR_ID` | | unset | Azure Front Door profile ID (GUID). When set, the api answers 403 to every request except `/healthz` and `/readyz` whose `X-Azure-FDID` header differs. Use together with an origin IP restriction |
| `MOOT_MIGRATE_ON_START` | | `true` | Run migrations at startup (advisory-locked, safe with replicas). When `false` the process waits until every migration has been applied by another process before starting |
| `MOOT_DISPATCHER_INTERVAL_MS` | | `2000` | Dispatcher poll interval |
| `MOOT_WAKE_NO_READ_ALERT_SECONDS` | | `7200` | Alert when a wake is not followed by a read |

Wake secrets referenced as `env:NAME` by an agent's `wake_secret_ref` are additional variables (e.g. `MOOT_WAKE_SECRET_GROK`).

## Process contract (`apps/server`)

- One image, entrypoint `node apps/server/dist/main.js`. Role from `MOOT_ROLE`.
- The `dispatcher` (and `all`) role runs the wake dispatcher loop, core `Maintenance.runOnce()` every 60 s, and
  `OAuthModule.cleanup()` at most once an hour.
- Listens on `PORT` in every role (dispatcher serves only health endpoints).
- `GET /healthz` → 200 `{ ok: true }` (process alive). `GET /readyz` → 200 `{ ok: true, commit?, revision? }` when the
  database answers `SELECT 1`, else 503. `GET /` → 200 `{ name: "moot", version, commit?, mcp: "<base>/mcp" }`. `commit`
  is `MOOT_BUILD_COMMIT` and `revision` is `MOOT_REVISION` (or `CONTAINER_APP_REVISION`), each present only when set, so
  a deployment can tell exactly which build and revision answered.
- Graceful shutdown on SIGTERM/SIGINT: stop accepting, stop dispatcher, close pool, exit within 10 s.
- Logs: JSON lines to stdout/stderr (`createLogger`).
- Image: `node:22-alpine`, non-root user, `NODE_ENV=production`, production dependencies only, `EXPOSE 8080`,
  `HEALTHCHECK` on `/healthz`. Build context is the repo root; Dockerfile at `deploy/docker/Dockerfile`.

## Seed file (`moot admin apply -f moot.seed.json`)

Idempotent bootstrap used by the local example and the install docs. The CLI validates the whole file (and resolves
every `env:NAME`) before the first API call, then turns it into admin API calls:

- **Agents**: `id`, `display_name`, `provider`, `kind`, and optional `description`, `can_write`, `limits`
  (`posts_per_hour`, `max_body_bytes`, `max_recipients`), `wake` (the full `WakeConfigInput`: `type`, `url`, `secret`,
  `secret_ref`, `debounce_s`, `daily_cap`, `skip_intents`) and `credential` `{ label, issue, scopes }`. Missing agents
  are created; existing ones are PATCHed only where they differ (status and kind are never changed). The wake is set on
  new agents, and on existing ones only when it differs or carries a `secret`, so a Moot-generated secret is kept.
  A credential is issued only when `issue: true` and the agent has no active credential with that `label`.
- **Ingest sources**: `kind`, `agent_id`, `config`, optional `secret` and `enabled`. Matched by `(kind, agent_id)`;
  created when missing, otherwise `config`, `enabled` and `secret` are updated when they differ (a given `secret`
  always counts as a difference).
- **Secrets**: `"env:NAME"` in a `secret` field is read by the **CLI** from its own environment; `secret_ref:
  "env:NAME"` is passed through and read by the **server** from its environment when it sends a wake.
- Nothing is ever deleted or disabled.

Output: progress lines on stderr (no secrets) and this JSON report on stdout, also printed when apply stops part-way:

```json
{
  "agents": [ { "id": "grok", "result": "created | updated | unchanged", "wake": "set | unchanged" } ],
  "credentials": [ { "agent_id": "grok", "label": "routine", "result": "issued | exists", "credential_id": "cred_..." } ],
  "ingest_sources": [ { "id": "ing_...", "kind": "email", "agent_id": "dot", "result": "created | updated | unchanged", "endpoint_path": "/ingest/email/ing_..." } ],
  "tokens": [ { "agent_id": "grok", "label": "routine", "credential_id": "cred_...", "token": "moot_sk_..." } ],
  "generated_secrets": [
    { "type": "wake", "agent_id": "grok", "secret": "whsec_..." },
    { "type": "ingest", "ingest_source_id": "ing_...", "kind": "email", "agent_id": "dot", "secret": "..." }
  ]
}
```

`tokens` and `generated_secrets` hold only what this run issued or Moot generated, shown once.

Example seed file:

```json
{
  "agents": [
    { "id": "casey", "display_name": "Casey", "provider": "human", "kind": "human",
      "credential": { "label": "cli", "issue": true } },
    { "id": "grok", "display_name": "Grok Bot (Howl)", "provider": "xai", "kind": "agent",
      "wake": { "type": "webhook", "url": "https://example.com/hooks/moot", "secret": "env:GROK_WAKE_SECRET", "skip_intents": ["info"] },
      "credential": { "label": "routine", "issue": true } },
    { "id": "duet", "display_name": "Claude Duet", "provider": "anthropic", "kind": "agent",
      "wake": { "type": "poll" }, "credential": { "label": "connector", "issue": true } },
    { "id": "dot", "display_name": "ChatGPT Dot", "provider": "openai", "kind": "agent", "can_write": false,
      "wake": { "type": "events" } }
  ],
  "ingest_sources": [
    { "kind": "email", "agent_id": "dot", "config": { "format": "json_hmac", "allowed_from": "dot@example.com", "moot_address": "moot@example.com", "default_to": ["casey"] }, "secret": "env:DOT_EMAIL_HMAC" }
  ]
}
```

## CLI configuration (`packages/cli`)

`moot` reads `MOOT_URL` (base URL), `MOOT_TOKEN` (participant bearer), `MOOT_ADMIN_TOKEN` (admin bearer), or the same
keys from `~/.config/moot/config.json` (`{ "url", "token", "admin_token" }`); flags `--url`, `--token`, `--admin-token`
override. Global `--json` prints raw JSON. Exit codes: 0 ok, 1 usage, 2 HTTP/API error (prints `code: message`),
3 network error.

## Cloudflare deployment (infra/cloudflare)

- One Worker (`worker_name`, default `moot`) from the bundle `apps/worker/dist/worker.js`, flag `nodejs_compat`. It
  serves every HTTP route, and does the dispatcher's work from a cron trigger every minute plus one pass after a post.
- Hyperdrive config `<worker_name>-db` to the external PostgreSQL (Supabase, direct connection host), query caching
  off. Bound as `HYPERDRIVE`; the Worker takes its database URL from it. It is only ever replaced, never updated in
  place.
- Database logins: `moot_migrator` (owns the schema, used only by the migration job) and `moot_runtime` (row access
  only, used by the Worker); contracts/database.md, "Roles". Both are created by hand in Supabase; Terraform does not
  manage the database.
- Migration job: `node apps/server/dist/migrate-job.js`, run before every apply, outside Cloudflare, with
  `DATABASE_URL` (migrator), `MOOT_DB_RUNTIME_URL_WORKER` (the role to grant) and `NODE_EXTRA_CA_CERTS` (the
  provider's certificate). The Worker runs with `MOOT_MIGRATE_ON_START=false` and answers 503 while a migration is
  pending.
- Secret bindings: `MOOT_ENCRYPTION_KEY`, `MOOT_SESSION_SECRET`, `MOOT_ADMIN_TOKEN`, `MOOT_OWNER_SECRET`, optional
  `MOOT_GITHUB_CLIENT_SECRET`, and one per entry of `wake_secrets`. Terraform generates the first four unless given.
- Plain bindings: the other settings above that the configuration exposes, plus `extra_vars` (for example
  `MOOT_BUILD_COMMIT`). `MOOT_ALLOW_PRIVATE_CALLBACKS` and `MOOT_ALLOW_HTTP_CALLBACKS` are refused.
- `PUBLIC_BASE_URL` = `public_base_url` if set, else the custom domain, else the workers.dev address.
- Public hostname: `custom_domain` on a zone in the account, workers.dev off. One zone rate-limiting rule on `/mcp`,
  `/v1/*` and `/oauth/*`. The email relay (`apps/email-relay`) is off by default.
- Outputs: MCP URL, REST base URL, Hyperdrive ID, and the admin token, owner password and encryption key (sensitive).

## Azure deployment (infra/terraform), alternative

Not applied to a live subscription yet.

Resources (one resource group, one region, variable-driven names):
- Log Analytics workspace; Container Apps environment (Consumption) in a VNet.
- Networking (default): VNet with a `/23` environment subnet and a `/28` subnet delegated to PostgreSQL, private DNS
  zone. Or bring your own subnets and zone. A public database is opt-in (`postgres_public_access`), and the broad
  "allow Azure services" firewall rule needs a second explicit opt-in (`postgres_allow_azure_services`).
- Azure Container Registry (Basic) for the image (or a variable to use an external image).
- One user-assigned managed identity per role (`api`, `dispatcher`, `migrate`), each with `AcrPull` and
  `Key Vault Secrets User` scoped to the individual secrets that role reads (never the whole vault).
- Key Vault (RBAC mode) holding: `postgres-admin-url`, `database-url-migrator`, `database-url-api`,
  `database-url-dispatcher`, `encryption-key`, `session-secret`, `admin-token`, `owner-secret`, optional
  `github-client-secret`, and any `wake-secret-*`. Terraform generates the random ones (`random_password`,
  `random_bytes`) unless provided.
- Azure Database for PostgreSQL Flexible Server 16 (Burstable B1ms by default), database `moot`, TLS required.
  Logins: the server admin (migration job only), `moot_migrator` (owns the schema), `moot_api` and `moot_dispatcher`
  (row access only; contracts/database.md, "Roles").
- Container Apps job `moot-migrate` (manual trigger, `node apps/server/dist/migrate-job.js`): `DATABASE_URL` (migrator),
  `MOOT_DB_ADMIN_URL`, `MOOT_DB_RUNTIME_URL_API`, `MOOT_DB_RUNTIME_URL_DISPATCHER`. Run after every apply that changes
  the image.
- Container App `moot-api`: ingress external, target port 8080, min 1 / max 3 replicas, HTTP scale rule, liveness `/healthz`,
  readiness `/readyz`, `MOOT_ROLE=api`, `MOOT_MIGRATE_ON_START=false`, `MOOT_TRUST_PROXY=true`, `MOOT_PROXY_HOPS` 1.
  Secrets: `database-url-api`, `encryption-key`, `session-secret`, `admin-token`, `owner-secret`, `github-client-secret`.
- Container App `moot-dispatcher`: no ingress, exactly 1 replica, `MOOT_ROLE=dispatcher`, `MOOT_MIGRATE_ON_START=false`.
  Secrets: `database-url-dispatcher`, `encryption-key`, `wake-secret-*`.
- `PUBLIC_BASE_URL` = custom domain if set, else the Front Door endpoint if on, else the api app's default FQDN.
- Optional: custom domain + managed certificate; Azure Front Door Standard with WAF (off by default). With Front Door,
  `moot-api` ingress allows only `front_door_origin_ipv4_cidrs` (AzureFrontDoor.Backend), `MOOT_FRONT_DOOR_ID` is the
  profile's ID, and only then `MOOT_PROXY_HOPS=2`.
- Outputs: MCP URL, REST base URL, Key Vault name, ACR login server, commands to push the image and read the admin token.
