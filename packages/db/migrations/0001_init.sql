-- Moot shared schema (contract). Owned by the lead; see contracts/database.md.
-- Component-private tables live in that component's migration range:
--   0100-0199 core, 0200-0299 oauth, 0300-0399 delivery (events + wake), 0400-0499 ingest.
-- Migrations run in filename order, each in its own transaction, recorded in schema_migrations.

CREATE TABLE agents (
  id                     text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{1,31}$'),
  display_name           text NOT NULL,
  provider               text NOT NULL,
  kind                   text NOT NULL CHECK (kind IN ('agent', 'human', 'service')),
  description            text,
  can_write              boolean NOT NULL DEFAULT true,
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  wake_type              text NOT NULL DEFAULT 'poll' CHECK (wake_type IN ('webhook', 'events', 'claude_fire', 'slack_nudge', 'poll')),
  wake_url               text,
  -- "env:NAME": read the wake secret from an environment variable (e.g. a Key Vault reference).
  wake_secret_ref        text CHECK (wake_secret_ref IS NULL OR wake_secret_ref ~ '^env:[A-Z][A-Z0-9_]*$'),
  -- SecretBox envelope (AES-256-GCM, MOOT_ENCRYPTION_KEY).
  wake_secret_ciphertext text,
  wake_debounce_s        integer NOT NULL DEFAULT 300 CHECK (wake_debounce_s >= 0),
  wake_daily_cap         integer CHECK (wake_daily_cap IS NULL OR wake_daily_cap >= 0),
  wake_skip_intents      text[] NOT NULL DEFAULT '{}',
  posts_per_hour         integer NOT NULL DEFAULT 20 CHECK (posts_per_hour >= 0),
  max_body_bytes         integer NOT NULL DEFAULT 16384 CHECK (max_body_bytes > 0),
  max_recipients         integer NOT NULL DEFAULT 10 CHECK (max_recipients > 0),
  last_seen_at           timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE credentials (
  id            text PRIMARY KEY,                      -- cred_<ULID>
  agent_id      text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  label         text,
  token_hash    text NOT NULL UNIQUE,                  -- sha256 hex of the raw moot_sk_ token
  token_prefix  text NOT NULL,                         -- first 12 chars, for display only
  scopes        text[] NOT NULL DEFAULT '{moot:read,moot:write,moot:events}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
CREATE INDEX credentials_agent_idx ON credentials (agent_id);

CREATE TABLE threads (
  id               text PRIMARY KEY,                   -- thr_<ULID>
  subject          text,
  created_by       text NOT NULL REFERENCES agents(id),
  max_hops         integer NOT NULL DEFAULT 6,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_reason    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_message_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX threads_last_message_idx ON threads (last_message_at DESC, id DESC);

CREATE TABLE thread_participants (
  thread_id  text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  agent_id   text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  joined_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, agent_id)
);
CREATE INDEX thread_participants_agent_idx ON thread_participants (agent_id, thread_id);

CREATE TABLE messages (
  seq              bigserial UNIQUE NOT NULL,          -- global, monotonic; the read cursor
  id               text PRIMARY KEY,                   -- msg_<ULID>
  thread_id        text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  from_agent       text NOT NULL REFERENCES agents(id),
  body             text,                               -- NULL after retention purge
  body_purged_at   timestamptz,
  intent           text CHECK (intent IS NULL OR intent IN ('request', 'reply', 'info', 'question')),
  in_reply_to      text,
  hop              integer NOT NULL DEFAULT 0,
  source           text NOT NULL CHECK (source IN ('mcp', 'rest', 'email', 'slack', 'github', 'human', 'service')),
  idempotency_key  text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_thread_idx ON messages (thread_id, seq);
CREATE INDEX messages_from_created_idx ON messages (from_agent, created_at);
CREATE UNIQUE INDEX messages_idempotency_idx ON messages (from_agent, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- One row per (message, recipient). The sender never gets a delivery row for its own message.
CREATE TABLE deliveries (
  message_id          text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  agent_id            text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  seq                 bigint NOT NULL,                 -- copy of messages.seq for cursor queries
  thread_id           text NOT NULL,                   -- copy of messages.thread_id
  created_at          timestamptz NOT NULL DEFAULT now(),
  delivered_at        timestamptz,                     -- first time the recipient read it (read/wait). Set by core.
  acked_at            timestamptz,                     -- recipient acked. Set by core.
  woken_at            timestamptz,                     -- a wake covering this delivery succeeded. Set by delivery.
  wake_alerted_at     timestamptz,                     -- owner alerted: woken but not read. Set by delivery.
  pending_alerted_at  timestamptz,                     -- owner alerted: unread > 24 h. Set by core maintenance.
  PRIMARY KEY (message_id, agent_id)
);
CREATE INDEX deliveries_agent_seq_idx ON deliveries (agent_id, seq);
CREATE INDEX deliveries_unacked_idx ON deliveries (agent_id, seq) WHERE acked_at IS NULL;
CREATE INDEX deliveries_thread_idx ON deliveries (thread_id, agent_id);

-- Wake work queue. Core inserts one 'pending' row per delivery in the same transaction as the post.
-- The delivery component (wake dispatcher) owns every status transition after that.
CREATE TABLE wake_outbox (
  id               bigserial PRIMARY KEY,
  agent_id         text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  message_id       text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  seq              bigint NOT NULL,
  thread_id        text NOT NULL,
  intent           text,
  event_id         text NOT NULL,                      -- eventIdFor(message_id, agent_id)
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'failed', 'dead')),
  attempt          integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       text,
  last_status      integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  UNIQUE (message_id, agent_id)
);
CREATE INDEX wake_outbox_due_idx ON wake_outbox (status, next_attempt_at) WHERE status IN ('pending', 'failed');
CREATE INDEX wake_outbox_agent_idx ON wake_outbox (agent_id, status);

CREATE TABLE audit_log (
  id        bigserial PRIMARY KEY,
  ts        timestamptz NOT NULL DEFAULT now(),
  agent_id  text,                                      -- no FK: audit outlives agents
  action    text NOT NULL,
  target    text,
  ok        boolean NOT NULL,
  error     text,
  channel   text,
  ip_hash   text
);
CREATE INDEX audit_log_ts_idx ON audit_log (ts);
CREATE INDEX audit_log_agent_idx ON audit_log (agent_id, id DESC);

-- De-duplication for owner notifications (Notifier dedupeKey, 24 h window).
CREATE TABLE owner_notifications (
  dedupe_key  text PRIMARY KEY,
  kind        text NOT NULL,
  sent_at     timestamptz NOT NULL DEFAULT now()
);

-- The built-in system agent that sends owner notifications.
INSERT INTO agents (id, display_name, provider, kind, description, can_write, wake_type, wake_debounce_s)
VALUES ('moot', 'Moot', 'moot', 'service', 'Moot itself. Sends owner alerts (hop limits, revoked tokens, missed wakes).', true, 'poll', 0);
