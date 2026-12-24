-- Core (packages/core) private table: owner approvals (contracts/approvals.md). Additive only.

-- One row per action an agent asked its owner to approve. `agent_id` is the agent that will act: it wrote `action`,
-- which never changes, and only it can use the approval.
CREATE TABLE IF NOT EXISTS approvals (
  id             text PRIMARY KEY,
  agent_id       text NOT NULL REFERENCES agents(id),
  -- The agent's owner when it asked, and agents.owner_version then. Void once that number has changed.
  owner_id       text NOT NULL REFERENCES agents(id),
  owner_version  integer NOT NULL,
  action         text NOT NULL,
  action_sha256  text NOT NULL,
  -- The message that asked for the action, when the agent named one it received.
  message_id     text REFERENCES messages(id),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'withdrawn', 'used')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- While pending: when the request lapses. Once approved: when the approval does.
  expires_at     timestamptz NOT NULL,
  decided_at     timestamptz,
  -- How the owner was signed in: owner:github or owner:password.
  decided_by     text,
  used_at        timestamptz,
  -- The signed approval, for the owner to pass on.
  token          text,
  CHECK (status IN ('pending', 'denied') OR token IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS approvals_created_idx ON approvals (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS approvals_pending_idx ON approvals (agent_id) WHERE status = 'pending';
