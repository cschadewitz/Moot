import { hashToken, TOKEN_PREFIX, type AgentDirectory, type Logger, type Principal, type TokenVerifier } from '@moot/shared';
import type { OAuthStore } from './store.js';
import { agentAllowedScopes, intersectScopes, type Clock } from './util.js';

/**
 * Local adapter for the contract gap "the OAuth verifier must update the agent's last_seen_at, but only core may
 * write agents". If the AgentDirectory offers touchLastSeen (proposed in the contract change request), it is used.
 */
export type AgentDirectoryWithTouch = AgentDirectory & { touchLastSeen?: (agentId: string, at: Date) => Promise<void> };

const TOUCH_INTERVAL_MS = 60_000;

/** TokenVerifier for moot_at_ access tokens. */
export function createOAuthTokenVerifier(deps: { store: OAuthStore; agents: AgentDirectoryWithTouch; logger: Logger; clock: Clock }): TokenVerifier {
  const { store, agents, logger, clock } = deps;
  return {
    canHandle(token: string): boolean {
      return token.startsWith(TOKEN_PREFIX.access);
    },
    async verify(token: string): Promise<Principal | null> {
      if (!token.startsWith(TOKEN_PREFIX.access)) return null;
      const now = clock();
      const row = await store.getAccessTokenForVerify(hashToken(token));
      if (!row) return null;
      // Revoked token, or revoked grant (the family is the source of truth for the whole grant).
      if (row.revoked_at || row.family_revoked_at) return null;
      if (new Date(row.expires_at).getTime() <= now.getTime()) return null;
      // The client was cut off from this agent since the token was issued.
      if (!row.agent_allowed) return null;
      const agent = await agents.get(row.agent_id);
      if (!agent || agent.status !== 'active') return null;

      const scopes = intersectScopes(row.scopes, agentAllowedScopes(agent));
      if (!row.last_used_at || now.getTime() - new Date(row.last_used_at).getTime() >= TOUCH_INTERVAL_MS) {
        try {
          await store.touchToken(row.token_hash, now);
          await store.touchClient(row.client_id, now);
          if (typeof agents.touchLastSeen === 'function') await agents.touchLastSeen(agent.id, now);
        } catch (e) {
          logger.warn('oauth last_used update failed', { err: e instanceof Error ? e.message : String(e) });
        }
      }
      return {
        agentId: agent.id,
        agentKind: agent.kind,
        canWrite: agent.canWrite,
        canUseApprovals: agent.canUseApprovals,
        authType: 'oauth',
        credentialId: null,
        oauthClientId: row.client_id,
        scopes
      };
    }
  };
}
