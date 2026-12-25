-- Lead-owned shared schema (contracts/database.md, contracts/identity.md): signing keys and message proofs.
-- Additive only: a server built before this keeps working on it. Its messages have no proof.

-- Moot's own Ed25519 keys. At most one is active; the server makes one when there is none.
-- retired: signs nothing more, still verifies. revoked: nothing it signed verifies any more.
CREATE TABLE signing_keys (
  kid                     text PRIMARY KEY,               -- RFC 7638 thumbprint
  public_key              text NOT NULL,                  -- base64url
  -- SecretBox envelope (MOOT_ENCRYPTION_KEY). Destroyed when the key stops signing.
  private_key_ciphertext  text,
  status                  text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired', 'revoked')),
  created_at              timestamptz NOT NULL DEFAULT now(),
  retired_at              timestamptz,
  revoked_at              timestamptz,
  CHECK ((status = 'active') = (private_key_ciphertext IS NOT NULL))
);
CREATE UNIQUE INDEX signing_keys_one_active ON signing_keys ((true)) WHERE status = 'active';

-- Public keys whose private half only the agent has. A key names one agent for good, also after it is revoked.
CREATE TABLE agent_keys (
  kid         text PRIMARY KEY,
  agent_id    text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  public_key  text NOT NULL,
  label       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);
CREATE INDEX agent_keys_agent_idx ON agent_keys (agent_id);

-- proof: Moot's signed statement of who sent the message. agent_signature: the sender's own, when it signed.
-- Both are cleared with the body, because they hold its hash.
ALTER TABLE messages ADD COLUMN proof text;
ALTER TABLE messages ADD COLUMN agent_signature text;
