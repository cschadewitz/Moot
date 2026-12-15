-- Ingest adapters (packages/ingest). See contracts/ingest.md.
-- Private tables: ingest_sources (one configured adapter bound to one agent) and
-- ingest_seen (provider delivery-id de-duplication, kept 7 days).

CREATE TABLE IF NOT EXISTS ingest_sources (
  id                 text PRIMARY KEY CHECK (id ~ '^ing_[0-9A-HJKMNP-TV-Z]{26}$'),
  kind               text NOT NULL CHECK (kind IN ('email', 'slack', 'github')),
  -- Every accepted item is posted as this agent.
  agent_id           text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  -- Non-secret settings, validated per kind by IngestSourceAdmin.
  config             jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- SecretBox envelope (AES-256-GCM, MOOT_ENCRYPTION_KEY): Slack signing secret, GitHub webhook secret,
  -- email relay HMAC key or SendGrid basic-auth password.
  secret_ciphertext  text,
  enabled            boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ingest_sources_agent_idx ON ingest_sources (agent_id);

-- Provider delivery ids already handled (Slack event_id, GitHub X-GitHub-Delivery, email Message-ID).
-- Written after an item is accepted or permanently rejected by the mailbox; pruned after 7 days.
CREATE TABLE IF NOT EXISTS ingest_seen (
  source_id    text NOT NULL REFERENCES ingest_sources(id) ON DELETE CASCADE,
  delivery_id  text NOT NULL,
  seen_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS ingest_seen_seen_at_idx ON ingest_seen (seen_at);
