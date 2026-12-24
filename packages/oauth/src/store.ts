import type { Agent, Db, OAuthClientView, Queryable, Scope } from '@moot/shared';
import { toIso } from './util.js';

/** Data access for the oauth-private tables (migration 0200). Parameterized SQL only. */

export type AuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';
export type Registration = 'dcr' | 'cimd' | 'static';

export interface ClientRow {
  id: string;
  registration: Registration;
  client_name: string | null;
  redirect_uris: string[];
  token_endpoint_auth_method: AuthMethod;
  client_secret_hash: string | null;
  grant_types: string[];
  response_types: string[];
  scope: string | null;
  application_type: string | null;
  agent_id: string | null;
  metadata_fetched_at: Date | null;
  last_authorized_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
  /** Agents approved through their own address, in id order. May include agent_id. */
  addressed_agent_ids: string[];
}

/** The agent fields token issuance checks (getIssuingAgent). */
export interface IssuingAgent {
  id: string;
  status: Agent['status'];
  canWrite: boolean;
}

export interface CodeRow {
  code_hash: string;
  client_id: string;
  agent_id: string;
  family_id: string;
  redirect_uri: string;
  redirect_uri_explicit: boolean;
  scopes: Scope[];
  code_challenge: string;
  resource: string | null;
  expires_at: Date;
  used_at: Date | null;
}

export interface TokenRow {
  token_hash: string;
  kind: 'access' | 'refresh';
  client_id: string;
  agent_id: string;
  family_id: string;
  scopes: Scope[];
  resource: string | null;
  expires_at: Date;
  rotated_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

export interface FamilyRow {
  family_id: string;
  client_id: string;
  agent_id: string;
  revoked_at: Date | null;
}

const CLIENT_COLS = `id, registration, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash,
  grant_types, response_types, scope, application_type, agent_id, metadata_fetched_at, last_authorized_at,
  last_used_at, created_at,
  ARRAY(SELECT a.agent_id FROM oauth_client_agents a WHERE a.client_id = oauth_clients.id ORDER BY a.agent_id) AS addressed_agent_ids`;

/** Every agent the client may act as: the one of the plain address first. */
export function clientAgents(c: Pick<ClientRow, 'agent_id' | 'addressed_agent_ids'>): string[] {
  return [...new Set([...(c.agent_id === null ? [] : [c.agent_id]), ...c.addressed_agent_ids])];
}

export function clientView(r: ClientRow): OAuthClientView {
  return {
    client_id: r.id,
    client_name: r.client_name,
    redirect_uris: r.redirect_uris,
    registration: r.registration,
    agent_id: r.agent_id,
    agent_ids: clientAgents(r),
    created_at: toIso(r.created_at)!,
    last_used_at: toIso(r.last_used_at)
  };
}

export class OAuthStore {
  constructor(private readonly db: Db) {}

  get raw(): Db {
    return this.db;
  }

  // -------------------------------------------------------------------------
  // Clients
  // -------------------------------------------------------------------------

  async getClient(id: string, q: Queryable = this.db): Promise<ClientRow | null> {
    const r = await q.query<ClientRow>(`SELECT ${CLIENT_COLS} FROM oauth_clients WHERE id = $1`, [id]);
    return r.rows[0] ?? null;
  }

  async listClients(): Promise<ClientRow[]> {
    const r = await this.db.query<ClientRow>(`SELECT ${CLIENT_COLS} FROM oauth_clients ORDER BY created_at DESC, id DESC`);
    return r.rows;
  }

  async insertDcrClient(c: {
    id: string;
    clientName: string | null;
    redirectUris: string[];
    authMethod: AuthMethod;
    secretHash: string | null;
    grantTypes: string[];
    responseTypes: string[];
    scope: string | null;
    applicationType: string | null;
    ipHash: string | null;
    now: Date;
  }): Promise<ClientRow> {
    const r = await this.db.query<ClientRow>(
      `INSERT INTO oauth_clients (id, registration, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash,
         grant_types, response_types, scope, application_type, registered_ip_hash, created_at, updated_at)
       VALUES ($1, 'dcr', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
       RETURNING ${CLIENT_COLS}`,
      [c.id, c.clientName, c.redirectUris, c.authMethod, c.secretHash, c.grantTypes, c.responseTypes, c.scope, c.applicationType, c.ipHash, c.now]
    );
    return r.rows[0]!;
  }

  /** Insert or refresh a CIMD client. The agent binding is kept across refreshes. */
  async upsertCimdClient(c: { id: string; clientName: string | null; redirectUris: string[]; now: Date }): Promise<ClientRow> {
    const r = await this.db.query<ClientRow>(
      `INSERT INTO oauth_clients (id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata_fetched_at, created_at, updated_at)
       VALUES ($1, 'cimd', $2, $3, 'none', $4, $4, $4)
       ON CONFLICT (id) DO UPDATE SET client_name = EXCLUDED.client_name, redirect_uris = EXCLUDED.redirect_uris,
         metadata_fetched_at = EXCLUDED.metadata_fetched_at, updated_at = EXCLUDED.updated_at
       WHERE oauth_clients.registration = 'cimd'
       RETURNING ${CLIENT_COLS}`,
      [c.id, c.clientName, c.redirectUris, c.now]
    );
    if (!r.rows[0]) throw new Error('client id is taken by a non-CIMD client');
    return r.rows[0];
  }

  /**
   * Record the owner's approval on the consent page. Through the plain address it binds an unbound client (or confirms
   * the same binding), and returns false when the client is bound to a different agent. Through the agent's own
   * address it adds that agent and leaves the client's other agents alone.
   */
  async bindOnApprove(clientId: string, agentId: string, now: Date, viaAgentAddress: boolean): Promise<boolean> {
    if (!viaAgentAddress) {
      const r = await this.db.query(
        `UPDATE oauth_clients SET agent_id = $2, last_authorized_at = $3, updated_at = $3
         WHERE id = $1 AND (agent_id IS NULL OR agent_id = $2)`,
        [clientId, agentId, now]
      );
      return r.rowCount > 0;
    }
    return this.db.transaction(async (tx) => {
      const r = await tx.query(`UPDATE oauth_clients SET last_authorized_at = $2, updated_at = $2 WHERE id = $1`, [clientId, now]);
      if (r.rowCount === 0) return false;
      await tx.query(
        `INSERT INTO oauth_client_agents (client_id, agent_id, created_at, last_authorized_at) VALUES ($1, $2, $3, $3)
         ON CONFLICT (client_id, agent_id) DO UPDATE SET last_authorized_at = EXCLUDED.last_authorized_at`,
        [clientId, agentId, now]
      );
      return true;
    });
  }

  /** Revoke the client's grants and drop its codes: those of `agentId`, or all. Only while holding the client row lock. */
  private async revokeClientGrants(tx: Queryable, clientId: string, agentId: string | null, now: Date): Promise<void> {
    const p = [clientId, agentId];
    await tx.query(`UPDATE oauth_token_families SET revoked_at = $3 WHERE client_id = $1 AND ($2::text IS NULL OR agent_id = $2) AND revoked_at IS NULL`, [...p, now]);
    await tx.query(`UPDATE oauth_tokens SET revoked_at = $3 WHERE client_id = $1 AND ($2::text IS NULL OR agent_id = $2) AND revoked_at IS NULL`, [...p, now]);
    await tx.query(`DELETE FROM oauth_codes WHERE client_id = $1 AND ($2::text IS NULL OR agent_id = $2)`, p);
  }

  /**
   * Admin rebind of the plain address. Revokes the previous agent's grants, unless that agent was also approved through
   * its own address. With null the client loses every agent and every grant.
   */
  async setBinding(clientId: string, agentId: string | null, now: Date): Promise<{ row: ClientRow; changed: boolean } | null> {
    return this.db.transaction(async (tx) => {
      const cur = await tx.query<{ agent_id: string | null }>(`SELECT agent_id FROM oauth_clients WHERE id = $1 FOR UPDATE`, [clientId]);
      if (!cur.rows[0]) return null;
      const previous = cur.rows[0].agent_id;
      const changed = previous !== agentId;
      if (changed) await tx.query(`UPDATE oauth_clients SET agent_id = $2, updated_at = $3 WHERE id = $1`, [clientId, agentId, now]);
      if (agentId === null) {
        await tx.query(`DELETE FROM oauth_client_agents WHERE client_id = $1`, [clientId]);
        await this.revokeClientGrants(tx, clientId, null, now);
      } else if (changed && previous !== null) {
        const kept = await tx.query(`SELECT 1 FROM oauth_client_agents WHERE client_id = $1 AND agent_id = $2`, [clientId, previous]);
        if (kept.rowCount === 0) await this.revokeClientGrants(tx, clientId, previous, now);
      }
      const row = await this.getClient(clientId, tx);
      return { row: row!, changed };
    });
  }

  /** Take one agent away from a client, however it was approved, and revoke that agent's grants. Null when the client does not act as it. */
  async removeClientAgent(clientId: string, agentId: string, now: Date): Promise<ClientRow | null> {
    return this.db.transaction(async (tx) => {
      const cur = await tx.query<{ agent_id: string | null }>(`SELECT agent_id FROM oauth_clients WHERE id = $1 FOR UPDATE`, [clientId]);
      if (!cur.rows[0]) return null;
      const removed = await tx.query(`DELETE FROM oauth_client_agents WHERE client_id = $1 AND agent_id = $2`, [clientId, agentId]);
      if (cur.rows[0].agent_id === agentId) {
        await tx.query(`UPDATE oauth_clients SET agent_id = NULL, updated_at = $2 WHERE id = $1`, [clientId, now]);
      } else if (removed.rowCount === 0) return null;
      await this.revokeClientGrants(tx, clientId, agentId, now);
      return this.getClient(clientId, tx);
    });
  }

  /** Delete a client; its codes and tokens go with it (ON DELETE CASCADE). */
  async deleteClient(clientId: string): Promise<boolean> {
    const r = await this.db.query(`DELETE FROM oauth_clients WHERE id = $1`, [clientId]);
    return r.rowCount > 0;
  }

  async touchClient(clientId: string, now: Date): Promise<void> {
    await this.db.query(
      `UPDATE oauth_clients SET last_used_at = $2 WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < $2::timestamptz - interval '60 seconds')`,
      [clientId, now]
    );
  }

  // -------------------------------------------------------------------------
  // Codes
  // -------------------------------------------------------------------------

  /** A new grant: its token family and its authorization code, written together. */
  async insertCode(c: {
    codeHash: string;
    clientId: string;
    agentId: string;
    familyId: string;
    redirectUri: string;
    redirectUriExplicit: boolean;
    scopes: Scope[];
    codeChallenge: string;
    resource: string | null;
    now: Date;
    expiresAt: Date;
  }): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO oauth_token_families (family_id, client_id, agent_id, created_at) VALUES ($1, $2, $3, $4)`,
        [c.familyId, c.clientId, c.agentId, c.now]
      );
      await tx.query(
        `INSERT INTO oauth_codes (code_hash, client_id, agent_id, family_id, redirect_uri, redirect_uri_explicit, scopes,
           code_challenge, resource, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [c.codeHash, c.clientId, c.agentId, c.familyId, c.redirectUri, c.redirectUriExplicit, c.scopes, c.codeChallenge, c.resource, c.now, c.expiresAt]
      );
    });
  }

  async getCode(codeHash: string, q: Queryable = this.db): Promise<CodeRow | null> {
    const r = await q.query<CodeRow>(
      `SELECT code_hash, client_id, agent_id, family_id, redirect_uri, redirect_uri_explicit, scopes, code_challenge, resource, expires_at, used_at
       FROM oauth_codes WHERE code_hash = $1`,
      [codeHash]
    );
    return r.rows[0] ?? null;
  }

  /** The code row, locked until the transaction ends, so two redemptions of one code are serialized. */
  async getCodeForUpdate(tx: Queryable, codeHash: string): Promise<CodeRow | null> {
    const r = await tx.query<CodeRow>(
      `SELECT code_hash, client_id, agent_id, family_id, redirect_uri, redirect_uri_explicit, scopes, code_challenge, resource, expires_at, used_at
       FROM oauth_codes WHERE code_hash = $1 FOR UPDATE`,
      [codeHash]
    );
    return r.rows[0] ?? null;
  }

  async markCodeUsed(tx: Queryable, codeHash: string, now: Date): Promise<void> {
    await tx.query(`UPDATE oauth_codes SET used_at = $2 WHERE code_hash = $1 AND used_at IS NULL`, [codeHash, now]);
  }

  // -------------------------------------------------------------------------
  // Token families (one per grant; see migration 0201)
  //
  // Lock order, everywhere: client row, then code row, then family row, then token rows. Issuance holds the
  // client row FOR SHARE and the family row FOR UPDATE while it writes tokens; revocation takes the family row
  // (or, for a rebind, the client row) first. A revocation that commits first makes issuance fail; one that
  // waits revokes the tokens the issuance just committed.
  // -------------------------------------------------------------------------

  /** The agents the client may act as, locked against a concurrent change. Undefined when the client is gone. */
  async lockClientAgents(tx: Queryable, clientId: string): Promise<string[] | undefined> {
    const r = await tx.query<{ agent_id: string | null }>(`SELECT agent_id FROM oauth_clients WHERE id = $1 FOR SHARE`, [clientId]);
    if (!r.rows[0]) return undefined;
    // A second statement, so that it sees what a change committed while the first one waited for the lock.
    const more = await tx.query<{ agent_id: string }>(`SELECT agent_id FROM oauth_client_agents WHERE client_id = $1`, [clientId]);
    return clientAgents({ agent_id: r.rows[0].agent_id, addressed_agent_ids: more.rows.map((x) => x.agent_id) });
  }

  /**
   * What issuance needs to know about the agent (status and write permission), read on the issuing
   * transaction's own connection. Reading it through the pool instead would need a second connection while
   * the transaction holds one, and can wait forever when the pool is exhausted.
   */
  async getIssuingAgent(tx: Queryable, agentId: string): Promise<IssuingAgent | null> {
    const r = await tx.query<{ id: string; status: Agent['status']; can_write: boolean }>(
      `SELECT id, status, can_write FROM agents WHERE id = $1`,
      [agentId]
    );
    const a = r.rows[0];
    return a ? { id: a.id, status: a.status, canWrite: a.can_write } : null;
  }

  async lockFamily(tx: Queryable, familyId: string): Promise<FamilyRow | null> {
    const r = await tx.query<FamilyRow>(
      `SELECT family_id, client_id, agent_id, revoked_at FROM oauth_token_families WHERE family_id = $1 FOR UPDATE`,
      [familyId]
    );
    return r.rows[0] ?? null;
  }

  /**
   * Revoke a grant: mark the family revoked, then every token in it. Runs in `q` when given (the caller's
   * transaction), else in its own. Returns the number of tokens revoked by this call.
   */
  async revokeFamily(familyId: string, now: Date, q?: Queryable): Promise<number> {
    const run = async (tx: Queryable): Promise<number> => {
      await tx.query(`UPDATE oauth_token_families SET revoked_at = COALESCE(revoked_at, $2) WHERE family_id = $1`, [familyId, now]);
      const r = await tx.query(`UPDATE oauth_tokens SET revoked_at = $2 WHERE family_id = $1 AND revoked_at IS NULL`, [familyId, now]);
      return r.rowCount;
    };
    return q ? run(q) : this.db.transaction(run);
  }

  // -------------------------------------------------------------------------
  // Tokens
  // -------------------------------------------------------------------------

  async insertToken(q: Queryable, t: {
    tokenHash: string;
    kind: 'access' | 'refresh';
    clientId: string;
    agentId: string;
    familyId: string;
    scopes: Scope[];
    resource: string | null;
    now: Date;
    expiresAt: Date;
  }): Promise<void> {
    await q.query(
      `INSERT INTO oauth_tokens (token_hash, kind, client_id, agent_id, family_id, scopes, resource, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [t.tokenHash, t.kind, t.clientId, t.agentId, t.familyId, t.scopes, t.resource, t.now, t.expiresAt]
    );
  }

  async getToken(tokenHash: string, q: Queryable = this.db): Promise<TokenRow | null> {
    const r = await q.query<TokenRow>(
      `SELECT token_hash, kind, client_id, agent_id, family_id, scopes, resource, expires_at, rotated_at, revoked_at, last_used_at
       FROM oauth_tokens WHERE token_hash = $1`,
      [tokenHash]
    );
    return r.rows[0] ?? null;
  }

  /** Access token plus whether the client may still act as its agent, and the grant's revocation, for the verifier. */
  async getAccessTokenForVerify(
    tokenHash: string
  ): Promise<(TokenRow & { agent_allowed: boolean; family_revoked_at: Date | null }) | null> {
    const r = await this.db.query<TokenRow & { agent_allowed: boolean; family_revoked_at: Date | null }>(
      `SELECT t.token_hash, t.kind, t.client_id, t.agent_id, t.family_id, t.scopes, t.resource, t.expires_at, t.rotated_at,
              t.revoked_at, t.last_used_at, f.revoked_at AS family_revoked_at,
              (c.agent_id IS NOT DISTINCT FROM t.agent_id
               OR EXISTS (SELECT 1 FROM oauth_client_agents a WHERE a.client_id = c.id AND a.agent_id = t.agent_id)) AS agent_allowed
       FROM oauth_tokens t
       JOIN oauth_clients c ON c.id = t.client_id
       JOIN oauth_token_families f ON f.family_id = t.family_id
       WHERE t.token_hash = $1 AND t.kind = 'access'`,
      [tokenHash]
    );
    return r.rows[0] ?? null;
  }

  /** Retire a refresh token for rotation (inside the issuing transaction). False when it was already rotated or revoked. */
  async rotateRefresh(q: Queryable, tokenHash: string, now: Date): Promise<boolean> {
    const r = await q.query(
      `UPDATE oauth_tokens SET rotated_at = $2 WHERE token_hash = $1 AND kind = 'refresh' AND rotated_at IS NULL AND revoked_at IS NULL`,
      [tokenHash, now]
    );
    return r.rowCount > 0;
  }

  async revokeToken(tokenHash: string, now: Date): Promise<void> {
    await this.db.query(`UPDATE oauth_tokens SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL`, [tokenHash, now]);
  }

  async touchToken(tokenHash: string, now: Date): Promise<void> {
    await this.db.query(`UPDATE oauth_tokens SET last_used_at = $2 WHERE token_hash = $1`, [tokenHash, now]);
  }

  // -------------------------------------------------------------------------
  // Throttling
  // -------------------------------------------------------------------------

  /** Events in a bucket for a key since a time, oldest first (timestamps only). */
  async throttleEvents(bucket: string, key: string, since: Date): Promise<Date[]> {
    const r = await this.db.query<{ at: Date }>(
      `SELECT at FROM oauth_throttle_events WHERE bucket = $1 AND key = $2 AND at > $3 ORDER BY at ASC`,
      [bucket, key, since]
    );
    return r.rows.map((x) => new Date(x.at));
  }

  async addThrottleEvent(bucket: string, key: string, at: Date): Promise<void> {
    await this.db.query(`INSERT INTO oauth_throttle_events (bucket, key, at) VALUES ($1, $2, $3)`, [bucket, key, at]);
  }

  async clearThrottle(bucket: string, key: string): Promise<void> {
    await this.db.query(`DELETE FROM oauth_throttle_events WHERE bucket = $1 AND key = $2`, [bucket, key]);
  }

  async lockedUntil(key: string, now: Date): Promise<Date | null> {
    const r = await this.db.query<{ locked_until: Date }>(`SELECT locked_until FROM oauth_lockouts WHERE key = $1 AND locked_until > $2`, [key, now]);
    return r.rows[0] ? new Date(r.rows[0].locked_until) : null;
  }

  async lock(key: string, until: Date): Promise<void> {
    await this.db.query(
      `INSERT INTO oauth_lockouts (key, locked_until) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET locked_until = EXCLUDED.locked_until`,
      [key, until]
    );
  }

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  async cleanup(now: Date, unboundClientSeconds: number): Promise<CleanupResult> {
    const clients = await this.db.query(
      `DELETE FROM oauth_clients WHERE agent_id IS NULL AND last_authorized_at IS NULL AND created_at < $1::timestamptz - make_interval(secs => $2)`,
      [now, unboundClientSeconds]
    );
    // Used codes are kept a day past expiry so a late replay still revokes the tokens issued from them.
    const codes = await this.db.query(`DELETE FROM oauth_codes WHERE expires_at < $1::timestamptz - interval '1 day'`, [now]);
    const tokens = await this.db.query(`DELETE FROM oauth_tokens WHERE expires_at < $1`, [now]);
    // A family with no code and no token left can never issue again.
    await this.db.query(
      `DELETE FROM oauth_token_families f
       WHERE f.created_at < $1::timestamptz - interval '1 day'
         AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.family_id = f.family_id)
         AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.family_id = f.family_id)`,
      [now]
    );
    await this.db.query(`DELETE FROM oauth_throttle_events WHERE at < $1::timestamptz - interval '1 hour'`, [now]);
    await this.db.query(`DELETE FROM oauth_lockouts WHERE locked_until < $1`, [now]);
    return { clients_deleted: clients.rowCount, codes_deleted: codes.rowCount, tokens_deleted: tokens.rowCount };
  }
}

export interface CleanupResult {
  clients_deleted: number;
  codes_deleted: number;
  tokens_deleted: number;
}
