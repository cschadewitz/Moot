-- Lead-owned shared schema (contracts/database.md): group and broadcast threads, message sizes, pause and
-- broadcast switches, runtime settings and their change log.
-- Additive only: a server built before this migration keeps working on it. Every new column has a default, or is
-- filled in by a trigger below where the right value depends on the row.

-- Pause: a paused agent can still read, but cannot post, and its wakes wait until it is resumed.
ALTER TABLE agents ADD COLUMN can_broadcast boolean NOT NULL DEFAULT true;
ALTER TABLE agents ADD COLUMN paused_at timestamptz;

-- direct: each message goes to the recipients its sender lists. group: each message goes to every member.
-- broadcast: the creator's messages go to every active agent, everyone else's only to the creator.
ALTER TABLE threads ADD COLUMN kind text NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct', 'group', 'broadcast'));
-- Hop and volume limits only count messages with a higher seq. Set when the owner reopens a thread.
ALTER TABLE threads ADD COLUMN limits_reset_seq bigint NOT NULL DEFAULT 0;

-- UTF-8 size of the body, kept after the retention purge clears the body. NULL: purged before sizes were recorded.
ALTER TABLE messages ADD COLUMN body_bytes integer;
-- Recipients named with @id in the body (group and broadcast threads).
ALTER TABLE messages ADD COLUMN mentions text[] NOT NULL DEFAULT '{}';

-- wake_requested: this recipient was meant to be woken (it has a wake_outbox row).
-- expects_reply: it was also asked for an answer; response times are measured from these deliveries.
ALTER TABLE deliveries ADD COLUMN wake_requested boolean NOT NULL DEFAULT true;
ALTER TABLE deliveries ADD COLUMN expects_reply boolean;

UPDATE messages SET body_bytes = octet_length(body) WHERE body IS NOT NULL;
UPDATE deliveries d SET expects_reply = m.from_agent <> 'moot' AND m.intent IS DISTINCT FROM 'info'
  FROM messages m
 WHERE m.id = d.message_id;
ALTER TABLE deliveries ALTER COLUMN expects_reply SET NOT NULL;

-- During an upgrade the previous server still posts after this migration has run, and leaves these columns out.
-- It only knows direct threads, so the same rule as the backfill gives the right values.
CREATE FUNCTION messages_fill_body_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.body_bytes := octet_length(NEW.body);
  RETURN NEW;
END $$;
CREATE TRIGGER messages_fill_body_bytes BEFORE INSERT ON messages
  FOR EACH ROW WHEN (NEW.body_bytes IS NULL) EXECUTE FUNCTION messages_fill_body_bytes();

CREATE FUNCTION deliveries_fill_expects_reply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT NEW.wake_requested AND m.from_agent <> 'moot' AND m.intent IS DISTINCT FROM 'info'
    INTO NEW.expects_reply FROM messages m WHERE m.id = NEW.message_id;
  RETURN NEW;
END $$;
CREATE TRIGGER deliveries_fill_expects_reply BEFORE INSERT ON deliveries
  FOR EACH ROW WHEN (NEW.expects_reply IS NULL) EXECUTE FUNCTION deliveries_fill_expects_reply();

CREATE INDEX messages_created_idx ON messages (created_at);

-- Runtime settings (packages/shared/src/settings.ts lists the keys). No row: the default applies.
CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL
);

-- Every change to a setting or to an agent's configuration. Never holds secrets or message text.
CREATE TABLE settings_changes (
  id           bigserial PRIMARY KEY,
  ts           timestamptz NOT NULL DEFAULT now(),
  actor        text NOT NULL,
  target_type  text NOT NULL CHECK (target_type IN ('setting', 'agent')),
  -- The setting key, or the agent id (no FK: the log outlives agents).
  target       text NOT NULL,
  -- 'value' for a setting; the changed field for an agent, e.g. 'limits.posts_per_hour'.
  field        text NOT NULL,
  old_value    jsonb,
  new_value    jsonb
);
CREATE INDEX settings_changes_target_idx ON settings_changes (target_type, target, id DESC);
