-- Delivery component private tables (range 0300-0399, see contracts/database.md).
-- MCP Events subscriptions, callback verification cache, and per-agent wake state.

-- One row per MCP Events subscription. Key: (agent, url, name, canonicalJson(arguments));
-- id = "sub_" + first 24 hex chars of sha256(canonicalJson([agent_id, url, name, arguments])).
CREATE TABLE IF NOT EXISTS event_subscriptions (
  id                      text PRIMARY KEY,
  agent_id                text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name                    text NOT NULL,
  arguments               jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- arguments.thread_id: deliver only for messages in this thread (NULL = every thread).
  thread_id               text,
  url                     text NOT NULL,
  -- SecretBox envelopes of the whsec_ signing secret, and of the previous one during rotation.
  secret_ciphertext       text NOT NULL,
  prev_secret_ciphertext  text,
  prev_secret_expires_at  timestamptz,
  active                  boolean NOT NULL DEFAULT true,
  refresh_before          timestamptz NOT NULL,
  -- Per-subscription wake debounce (last accepted delivery).
  last_delivery_at        timestamptz,
  last_status             integer,
  last_error              text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS event_subscriptions_agent_idx ON event_subscriptions (agent_id, refresh_before);
CREATE INDEX IF NOT EXISTS event_subscriptions_expiry_idx ON event_subscriptions (refresh_before);

-- Successful callback verification per (agent, url); reused for 24 h.
CREATE TABLE IF NOT EXISTS event_verifications (
  agent_id     text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  url          text NOT NULL,
  verified_at  timestamptz NOT NULL,
  PRIMARY KEY (agent_id, url)
);

-- Per-agent wake state: debounce, UTC-day cap counter, agent-level backoff, and the dispatcher lease
-- (only the lease holder sends wakes for the agent, so replicas never double-send).
CREATE TABLE IF NOT EXISTS wake_state (
  agent_id               text PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  last_wake_at           timestamptz,
  day                    date,
  day_count              integer NOT NULL DEFAULT 0,
  cap_notified_day       date,
  -- After a failed wake, new rows for the agent wait until this time too.
  blocked_until          timestamptz,
  -- Last time a 429 with Retry-After consumed an attempt (at most once per hour).
  rate_limit_attempt_at  timestamptz,
  lease_owner            text,
  lease_until            timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
