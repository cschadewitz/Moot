-- One row per grant (token family). Every code and token of a grant points at it, and its revoked_at is the
-- single source of truth: issuance locks the row and refuses a revoked family, revocation locks the row before it
-- revokes the tokens. So a revocation and a concurrent issuance are serialized, and a revoked family cannot end
-- up with a token that still verifies. See contracts/auth.md, "Token families".

CREATE TABLE IF NOT EXISTS oauth_token_families (
  family_id   text PRIMARY KEY,
  client_id   text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  agent_id    text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX IF NOT EXISTS oauth_token_families_client_idx ON oauth_token_families (client_id);

-- Backfill the families of codes and tokens written before this migration.
INSERT INTO oauth_token_families (family_id, client_id, agent_id, created_at)
SELECT family_id, min(client_id), min(agent_id), min(created_at)
FROM (
  SELECT family_id, client_id, agent_id, created_at FROM oauth_codes
  UNION ALL
  SELECT family_id, client_id, agent_id, created_at FROM oauth_tokens
) existing
GROUP BY family_id
ON CONFLICT (family_id) DO NOTHING;

-- A family none of whose tokens is still unrevoked counts as revoked.
UPDATE oauth_token_families f
SET revoked_at = (SELECT max(t.revoked_at) FROM oauth_tokens t WHERE t.family_id = f.family_id)
WHERE EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.family_id = f.family_id)
  AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.family_id = f.family_id AND t.revoked_at IS NULL);

ALTER TABLE oauth_codes
  ADD CONSTRAINT oauth_codes_family_fk FOREIGN KEY (family_id) REFERENCES oauth_token_families (family_id) ON DELETE CASCADE;
ALTER TABLE oauth_tokens
  ADD CONSTRAINT oauth_tokens_family_fk FOREIGN KEY (family_id) REFERENCES oauth_token_families (family_id) ON DELETE CASCADE;
