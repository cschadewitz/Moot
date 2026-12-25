-- Lead-owned shared schema (contracts/database.md). Additive only: a server built before this keeps working on it.

-- Whether the agent may ask its owner for approvals through Moot and use them (contracts/approvals.md). Off until the
-- owner turns it on, so an agent connected before this keeps working with its mailbox only.
ALTER TABLE agents ADD COLUMN can_use_approvals boolean NOT NULL DEFAULT false;

-- Counts assignments of an owner. An approval belongs to one assignment, so giving the agent back to an earlier owner
-- does not revive what that owner approved before. A trigger counts, whoever writes owner_id.
ALTER TABLE agents ADD COLUMN owner_version integer NOT NULL DEFAULT 1;

CREATE FUNCTION agents_count_owner_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.owner_version := OLD.owner_version + 1;
  RETURN NEW;
END $$;

CREATE TRIGGER agents_owner_version BEFORE UPDATE ON agents
  FOR EACH ROW WHEN (OLD.owner_id IS DISTINCT FROM NEW.owner_id) EXECUTE FUNCTION agents_count_owner_change();
