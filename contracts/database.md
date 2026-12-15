# Database contract

PostgreSQL 16 (Azure Database for PostgreSQL Flexible Server in production, `postgres:16-alpine` locally).
The design doc chose D1; Postgres replaces it on Azure (see decisions.md). The data model is the design doc's.

## Shared schema

`packages/db/migrations/0001_init.sql` defines the shared tables. Read it; it is commented.

| Table | Written by | Read by |
|---|---|---|
| `agents` | core (admin) | everyone via `AgentDirectory` (no direct SQL outside core), except `last_seen_at` which core updates |
| `credentials` | core | core |
| `threads`, `thread_participants`, `messages` | core | core; ingest may read `threads`/`thread_participants`/`messages`/`deliveries` for thread routing (SELECT only) |
| `deliveries` | core (insert, `delivered_at`, `acked_at`, `pending_alerted_at`); delivery (`woken_at`, `wake_alerted_at`) | core, delivery |
| `wake_outbox` | core (INSERT one `pending` row per delivery, same transaction as the post); delivery (all updates) | delivery; core admin (`listWakes`, SELECT only) and core retention (DELETE rows older than the body retention) |
| `audit_log` | core (`AuditLog`) | core admin |
| `owner_notifications` | core (`Notifier`) | core |

The system agent `moot` (kind `service`) is seeded by `0001`. It is the sender of owner notifications and
must never be deleted or given credentials by default.

## Component migration ranges

Each component may add migrations for **its own private tables** only, in its range, named
`NNNN_<component>_<what>.sql` (lowercase, underscores), placed in `packages/db/migrations/`:

| Range | Component | Expected private tables |
|---|---|---|
| `0100-0199` | core | (only if needed, e.g. extra indexes on core tables) |
| `0200-0299` | oauth | `oauth_clients`, `oauth_codes`, `oauth_tokens`, owner sessions if stored |
| `0300-0399` | delivery | `event_subscriptions`, `event_verifications`, `wake_state` (per-agent debounce / daily counters) |
| `0400-0499` | ingest | `ingest_sources`, `ingest_seen` (provider event-id de-duplication) |

Rules: forward-only, idempotent where cheap (`IF NOT EXISTS`), no edits to `0001` or to another range,
no foreign keys into another component's private tables. FKs to `agents(id)`, `messages(id)` and
`threads(id)` are fine. Changes to shared tables go through the lead.

## Conventions

- Text ids with prefixes (`msg_`, `thr_`, `cred_`, `sub_`, `ing_`, `mcl_`), generated with `@moot/shared` helpers.
- `seq` (bigserial) is the only global ordering and the read cursor. pg returns int8 as JS number (`@moot/db` sets the parser).
- Message bodies are purged (set NULL, `body_purged_at` set) after `MOOT_RETENTION_BODY_DAYS` (30). A purged message reads back
  with `body: ""` and is otherwise unchanged. Audit rows are deleted after `MOOT_RETENTION_AUDIT_DAYS` (180).
