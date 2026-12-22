-- OAuth 2.1 authorization server private tables (packages/oauth). See contracts/auth.md.
-- Only SHA-256 hashes of codes, tokens and client secrets are stored. All timestamps are written
-- from the oauth module's clock (no DEFAULT now() on time-dependent columns) so tests can move time.

CREATE TABLE IF NOT EXISTS oauth_clients (
  id                          text PRIMARY KEY,                -- mcl_<ULID> (DCR) or the https URL (CIMD)
  registration                text NOT NULL CHECK (registration IN ('dcr', 'cimd', 'static')),
  client_name                 text,
  redirect_uris               text[] NOT NULL,
  token_endpoint_auth_method  text NOT NULL DEFAULT 'none'
                              CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  client_secret_hash          text,                            -- hashToken(secret); NULL for public clients
  grant_types                 text[] NOT NULL DEFAULT '{authorization_code,refresh_token}',
  response_types              text[] NOT NULL DEFAULT '{code}',
  scope                       text,                            -- registered scope (space-separated), informational
  application_type            text,
  -- The one agent identity every token for this client maps to. Set on the consent page, changed by admin.
  agent_id                    text REFERENCES agents(id) ON DELETE SET NULL,
  registered_ip_hash          text,
  metadata_fetched_at         timestamptz,                     -- CIMD: last successful fetch (cached 1 h)
  last_authorized_at          timestamptz,                     -- last approved authorization
  last_used_at                timestamptz,                     -- last token issued or verified (throttled)
  created_at                  timestamptz NOT NULL,
  updated_at                  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_clients_unbound_idx ON oauth_clients (created_at) WHERE agent_id IS NULL;

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash              text PRIMARY KEY,                     -- hashToken(moot_ac_...)
  client_id              text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  agent_id               text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  family_id              text NOT NULL,                        -- every token issued from this code shares it
  redirect_uri           text NOT NULL,
  redirect_uri_explicit  boolean NOT NULL,                     -- redirect_uri was sent on the authorize request
  scopes                 text[] NOT NULL,
  code_challenge         text NOT NULL,                        -- S256
  resource               text,
  created_at             timestamptz NOT NULL,
  expires_at             timestamptz NOT NULL,
  used_at                timestamptz
);
CREATE INDEX IF NOT EXISTS oauth_codes_client_idx ON oauth_codes (client_id);
CREATE INDEX IF NOT EXISTS oauth_codes_expires_idx ON oauth_codes (expires_at);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash    text PRIMARY KEY,                              -- hashToken(moot_at_... / moot_rt_...)
  kind          text NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id     text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  agent_id      text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  family_id     text NOT NULL,
  scopes        text[] NOT NULL,
  resource      text,
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  rotated_at    timestamptz,                                   -- refresh token exchanged (single use)
  revoked_at    timestamptz,
  last_used_at  timestamptz
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family_idx ON oauth_tokens (family_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_client_idx ON oauth_tokens (client_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_expires_idx ON oauth_tokens (expires_at);

-- Sliding-window counters: 'register' (DCR per IP per hour), 'login_failure' (owner secret per IP).
CREATE TABLE IF NOT EXISTS oauth_throttle_events (
  bucket  text NOT NULL,
  key     text NOT NULL,                                       -- salted IP hash, never a raw IP
  at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_throttle_events_idx ON oauth_throttle_events (bucket, key, at);

-- Owner sign-in lockouts (5 failures per IP per 15 minutes -> locked 15 minutes).
CREATE TABLE IF NOT EXISTS oauth_lockouts (
  key           text PRIMARY KEY,                              -- salted IP hash
  locked_until  timestamptz NOT NULL
);
