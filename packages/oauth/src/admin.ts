import { MootError, type AdminContext, type AgentDirectory, type AuditLog, type OAuthClientAdmin, type OAuthClientView } from '@moot/shared';
import { clientView, type OAuthStore } from './store.js';
import { isBindableAgent, type Clock } from './util.js';

/** OAuthClientAdmin: list, bind, disconnect one agent, delete (each revokes the tokens it cuts off). Exposed under /admin/v1 by @moot/api. */
export function createOAuthClientAdmin(deps: { store: OAuthStore; agents: AgentDirectory; audit: AuditLog; clock: Clock }): OAuthClientAdmin {
  const { store, agents, audit, clock } = deps;
  return {
    async listClients(_ctx: AdminContext): Promise<OAuthClientView[]> {
      return (await store.listClients()).map(clientView);
    },

    async bindClient(ctx: AdminContext, clientId: string, agentId: string | null): Promise<OAuthClientView> {
      if (typeof clientId !== 'string' || clientId.length === 0) throw new MootError('invalid_request', 'client id is required');
      if (agentId !== null) {
        if (typeof agentId !== 'string' || agentId.length === 0) throw new MootError('invalid_request', 'agent_id must be a string or null');
        const agent = await agents.get(agentId);
        if (!agent) throw new MootError('unknown_agent', `Unknown agent ${agentId}`, { details: { unknown: [agentId] } });
        if (!isBindableAgent(agent)) {
          throw new MootError('invalid_request', 'OAuth clients can only be bound to an active agent of kind agent or service (not moot)');
        }
      }
      const res = await store.setBinding(clientId, agentId, clock());
      if (!res) {
        await audit.record({ agentId: null, action: 'admin.oauth_client.bind', target: clientId, ok: false, error: 'not_found', ip: ctx.ip ?? null, channel: 'admin' });
        throw new MootError('not_found', 'OAuth client not found');
      }
      await audit.record({ agentId, action: 'admin.oauth_client.bind', target: clientId, ok: true, ip: ctx.ip ?? null, channel: 'admin' });
      return clientView(res.row);
    },

    async disconnectAgent(ctx: AdminContext, clientId: string, agentId: string): Promise<OAuthClientView> {
      const row = await store.removeClientAgent(clientId, agentId, clock());
      await audit.record({
        agentId: row ? agentId : null,
        action: 'admin.oauth_client.disconnect',
        target: clientId,
        ok: row !== null,
        error: row ? null : 'not_found',
        ip: ctx.ip ?? null,
        channel: 'admin'
      });
      if (!row) throw new MootError('not_found', `This OAuth client is not connected as ${agentId}`);
      return clientView(row);
    },

    async deleteClient(ctx: AdminContext, clientId: string): Promise<void> {
      const deleted = await store.deleteClient(clientId);
      await audit.record({
        agentId: null,
        action: 'admin.oauth_client.delete',
        target: clientId,
        ok: deleted,
        error: deleted ? null : 'not_found',
        ip: ctx.ip ?? null,
        channel: 'admin'
      });
      if (!deleted) throw new MootError('not_found', 'OAuth client not found');
    }
  };
}
