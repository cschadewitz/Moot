-- Lead-owned shared schema (contracts/database.md). Additive only: a server built before this keeps working on it.

-- The names of the agents in `mentions`, in the same order, as they were when the message was sent. The text addresses
-- agents by name, so this still says who is meant after a rename. Empty for older messages.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS mention_names text[] NOT NULL DEFAULT '{}';
