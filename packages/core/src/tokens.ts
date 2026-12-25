import {
  ALL_SCOPES,
  TOKEN_PREFIX,
  hashToken,
  type AgentKind,
  type AuditLog,
  type Db,
  type Logger,
  type Notifier,
  type Principal,
  type Scope,
  type TokenVerifier
} from '@moot/shared';

interface CredRow {
  id: string;
  agent_id: string;
  scopes: string[];
  revoked_at: Date | null;
  status: string;
  kind: AgentKind;
  can_write: boolean;
  can_use_approvals: boolean;
}

/** Scopes a principal gets: credential scopes ∩ ALL_SCOPES, minus moot:write for read-only agents. */
export function effectiveScopes(credScopes: readonly string[], canWrite: boolean): Scope[] {
  return ALL_SCOPES.filter((s) => credScopes.includes(s) && (canWrite || s !== 'moot:write'));
}

/** TokenVerifier for static moot_sk_ credentials (contracts/auth.md). */
export function createStaticTokenVerifier(db: Db, logger: Logger, audit: AuditLog, notifier: Notifier): TokenVerifier {
  return {
    canHandle(token: string): boolean {
      return typeof token === 'string' && token.startsWith(TOKEN_PREFIX.static);
    },

    async verify(token: string, meta: { ip?: string | null }): Promise<Principal | null> {
      if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX.static) || token.length > 256) return null;
      const r = await db.query<CredRow>(
        `SELECT c.id, c.agent_id, c.scopes, c.revoked_at, a.status, a.kind, a.can_write, a.can_use_approvals
           FROM credentials c JOIN agents a ON a.id = c.agent_id
          WHERE c.token_hash = $1`,
        [hashToken(token)]
      );
      const cred = r.rows[0];
      if (!cred) return null;

      if (cred.revoked_at !== null) {
        await audit.record({
          agentId: cred.agent_id,
          action: 'auth.revoked_token',
          target: cred.id,
          ok: false,
          error: 'revoked',
          ip: meta.ip ?? null
        });
        await notifier.notifyOwner(
          'revoked_token_used',
          `Revoked credential ${cred.id} of agent ${cred.agent_id} was presented and rejected. ` +
            `If this was not expected, check where that token is still configured.`,
          { dedupeKey: 'revoked:' + cred.id }
        );
        return null;
      }
      if (cred.status !== 'active') return null;

      // last_used_at / last_seen_at at most once a minute.
      try {
        const u = await db.query(
          `UPDATE credentials SET last_used_at = now()
            WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
          [cred.id]
        );
        if (u.rowCount > 0) {
          await db.query(
            `UPDATE agents SET last_seen_at = now()
              WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '1 minute')`,
            [cred.agent_id]
          );
        }
      } catch (err) {
        logger.warn('could not update credential last_used_at', { credential_id: cred.id, err: err instanceof Error ? err.message : String(err) });
      }

      return {
        agentId: cred.agent_id,
        agentKind: cred.kind,
        canWrite: cred.can_write,
        canUseApprovals: cred.can_use_approvals,
        authType: 'static',
        credentialId: cred.id,
        oauthClientId: null,
        scopes: effectiveScopes(cred.scopes ?? [], cred.can_write)
      };
    }
  };
}
