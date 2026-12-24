-- Agents a client was approved for through their own address (/mcp?agent=<id>), besides the one in
-- oauth_clients.agent_id that the plain /mcp address uses. An account such as Claude's presents one client for all its
-- connections, so one client can act for several agents. Every grant still belongs to exactly one agent.
-- See contracts/auth.md, "Agents of a client".

CREATE TABLE IF NOT EXISTS oauth_client_agents (
  client_id           text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  agent_id            text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at          timestamptz NOT NULL,
  last_authorized_at  timestamptz NOT NULL,                    -- last approved authorization for this agent
  PRIMARY KEY (client_id, agent_id)
);
CREATE INDEX IF NOT EXISTS oauth_client_agents_agent_idx ON oauth_client_agents (agent_id);
