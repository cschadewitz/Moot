-- Lead-owned shared schema (contracts/database.md). Additive only: a server built before this keeps working on it.

-- The human who answers for an agent or service. Humans have none: they answer for themselves. NULL on an agent means that
-- no owner is recorded. Core checks that the owner is of kind 'human'; an agent's kind never changes.
ALTER TABLE agents ADD COLUMN owner_id text REFERENCES agents (id);
ALTER TABLE agents ADD CONSTRAINT agents_human_has_no_owner CHECK (kind <> 'human' OR owner_id IS NULL);

-- With one human there is no doubt whose the existing agents are. With several, or when the one is disabled and so could
-- not be made an owner, the admin says.
UPDATE agents SET owner_id = (SELECT id FROM agents WHERE kind = 'human' AND status = 'active')
 WHERE kind <> 'human' AND id <> 'moot' AND (SELECT count(*) FROM agents WHERE kind = 'human') = 1;
