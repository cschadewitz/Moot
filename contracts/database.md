# Database contract

PostgreSQL 16 or later (Supabase through Hyperdrive in the deployment, `postgres:16-alpine` locally).
The design doc chose D1; Postgres replaces it (see decisions.md). The data model is the design doc's.

## Shared schema

`packages/db/migrations/0001_init.sql` defines the shared tables. Read it; it is commented.

| Table | Written by | Read by |
|---|---|---|
| `agents` | core (admin) | everyone via `AgentDirectory` (no direct SQL outside core), except `last_seen_at` which core updates |
| `credentials` | core | core |
| `threads`, `thread_participants`, `messages` | core | core; ingest may read `threads`/`thread_participants`/`messages`/`deliveries` for thread routing (SELECT only); delivery may read `messages.from_agent` for a wake's `from` (SELECT only, never bodies) |
| `deliveries` | core (insert, `delivered_at`, `acked_at`, `pending_alerted_at`); delivery (`woken_at`, `wake_alerted_at`) | core, delivery. Core's pending-24h alert covers deliveries never read and never acked (`delivered_at IS NULL AND acked_at IS NULL`), so an agent that reads but cannot ack (Dot) does not trigger it |
| `wake_outbox` | core (INSERT one `pending` row per delivery that wakes its recipient, same transaction as the post); delivery (all updates) | delivery; core admin (`listWakes`, SELECT only) and core retention (DELETE rows older than the body retention) |
| `audit_log` | core (`AuditLog`) | core admin |
| `owner_notifications` | core (`Notifier`) | core |

The system agent `moot` (kind `service`) is seeded by `0001`. It is the sender of owner notifications and
must never be deleted or given credentials by default.

`0006_groups_settings.sql` is lead-owned: thread kinds, mentions, message sizes, pause and broadcast switches, `settings` and
`settings_changes` (both written and read by core only). It only adds columns, tables and an index, so a server built
before it keeps working while the new one rolls out. That server does not know `messages.body_bytes` and
`deliveries.expects_reply`: triggers fill them in when an insert leaves them out.

`0010_agent_approvals.sql` is lead-owned: `agents.can_use_approvals`, and `agents.owner_version`, which a trigger counts up
whenever `owner_id` changes, whichever server writes it. It only adds to `agents`.

`0007_mention_names.sql` is lead-owned: `messages.mention_names`, written by core with `mentions`. It only adds a column
with a default, so a server built before it keeps working.

`0008_agent_owner.sql` is lead-owned: `agents.owner_id`, the human who answers for an agent ([auth.md](auth.md), "Owners").
It gives existing agents to the only human, and to nobody when there are several or that human is disabled. A server built before it leaves the column
NULL on agents it creates.

`0009_identity.sql` is lead-owned: `signing_keys` (Moot's own, private half sealed) and `agent_keys` (public keys only), both used by core only,
and `messages.proof` and `messages.agent_signature` ([identity.md](identity.md)). It only adds, so a server built before it keeps
working; the messages it stores have no proof.

`0005_shared_indexes.sql` is lead-owned like `0001`: shared indexes on shared tables (today
`deliveries_woken_unread_idx` for delivery's wake-no-read monitor).

## Component migration ranges

Each component may add migrations for **its own private tables** only, in its range, named
`NNNN_<component>_<what>.sql` (lowercase, underscores), placed in `packages/db/migrations/`:

| Range | Component | Migration | Private tables (and indexes on shared tables) |
|---|---|---|---|
| `0100-0199` | core | `0100_core_maintenance.sql`, `0101_core_approvals.sql` | `core_maintenance` (last run of the daily purge, shared by dispatcher replicas); `approvals` (one row per action an agent asked its owner to approve); indexes `deliveries_pending_alert_idx`, `messages_body_created_idx` |
| `0200-0299` | oauth | `0200_oauth_init.sql`, `0201_oauth_token_families.sql`, `0202_oauth_client_agents.sql` | `oauth_clients`, `oauth_client_agents` (agents a client was approved for at their own address), `oauth_token_families` (one row per grant; its `revoked_at` governs every code and token of the grant), `oauth_codes`, `oauth_tokens`, `oauth_throttle_events` (DCR and CIMD-fetch rate limits, owner sign-in failures), `oauth_lockouts`. Owner sessions are signed cookies, not stored |
| `0300-0399` | delivery | `0300_delivery_events_wake.sql` | `event_subscriptions`, `event_verifications` (24 h callback verification cache), `wake_state` (per-agent debounce, UTC-day counter, backoff, dispatcher lease) |
| `0400-0499` | ingest | `0400_ingest_tables.sql` | `ingest_sources`, `ingest_seen` (provider delivery-id de-duplication, 7 days) |

Rules: forward-only, idempotent where cheap (`IF NOT EXISTS`), no edits to `0001` or to another range,
no foreign keys into another component's private tables. FKs to `agents(id)`, `messages(id)` and
`threads(id)` are fine. Changes to shared tables go through the lead.

## Roles

The deployed app never owns the schema. `apps/server/dist/migrate-job.js` connects as the migrator role, applies the
migrations, then gives each runtime role `SELECT, INSERT, UPDATE, DELETE` on the tables and `USAGE, SELECT` on the
sequences, now and by default for later ones. `schema_migrations` is read-only for runtime roles.

| Role | Cloudflare + Supabase | Local compose |
|---|---|---|
| Migrator (owns the schema) | `moot_migrator`, created by hand (setup guide section 4) | `moot_migrator`, created by the job through `MOOT_DB_ADMIN_URL` |
| Runtime (row access only) | `moot_runtime`, created by hand | `moot_api` and `moot_dispatcher`, created by the job |

## Conventions

- Text ids with prefixes (`msg_`, `thr_`, `cred_`, `apr_`, `sub_`, `ing_`, `mcl_`), generated with `@moot/shared` helpers.
- `seq` (bigserial) is the only global ordering and the read cursor. pg returns int8 as JS number (`@moot/db` sets the parser).
- Message bodies are purged (set NULL, `body_purged_at` set) after `MOOT_RETENTION_BODY_DAYS` (30). A purged message reads back
  with `body: ""` and is otherwise unchanged. Audit rows are deleted after `MOOT_RETENTION_AUDIT_DAYS` (180).
