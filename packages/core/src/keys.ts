/** The owner's side of signing keys and agents' own keys (contracts/identity.md). */
import {
  createSecretBox,
  decodeJws,
  KEY_REGISTRATION_MAX_AGE_S,
  KEY_REGISTRATION_TYPE,
  keyThumbprint,
  CLOCK_SKEW_S,
  MAX_PROOF_CHARS,
  MootError,
  parsePublicJwk,
  verifyJws,
  type AdminContext,
  type AgentKeyInfo,
  type AuditLog,
  type Db,
  type KeyAdmin,
  type MootConfig,
  type SigningKeyInfo
} from '@moot/shared';
import { loadAgentRow, SYSTEM_AGENT_ID } from './agents.js';
import { recordChanges } from './changes.js';
import { insertActiveKey } from './signing.js';
import { asInput, invalid, iso, isoReq, optString } from './util.js';

interface SigningRow {
  kid: string;
  status: SigningKeyInfo['status'];
  created_at: Date;
  retired_at: Date | null;
  revoked_at: Date | null;
}
interface AgentKeyRow {
  kid: string;
  agent_id: string;
  label: string | null;
  created_at: Date;
  revoked_at: Date | null;
}
const SIGNING_COLUMNS = 'kid, status, created_at, retired_at, revoked_at';
const AGENT_KEY_COLUMNS = 'kid, agent_id, label, created_at, revoked_at';

const toSigningKey = (r: SigningRow): SigningKeyInfo => ({ ...r, created_at: isoReq(r.created_at), retired_at: iso(r.retired_at), revoked_at: iso(r.revoked_at) });
const toAgentKey = (r: AgentKeyRow): AgentKeyInfo => ({ ...r, created_at: isoReq(r.created_at), revoked_at: iso(r.revoked_at) });

export function createKeyAdmin(db: Db, config: MootConfig, audit: AuditLog): KeyAdmin {
  const box = createSecretBox(config.encryptionKey);
  const record = (ctx: AdminContext, action: string, target: string): Promise<void> =>
    audit.record({ agentId: null, action, target, ok: true, ip: ctx?.ip ?? null, channel: 'admin' });

  /** The public key in a registration, once it is sure that the agent holds the private one and meant this Moot. */
  async function registeredKey(agentId: string, registration: unknown): Promise<{ kid: string; x: string }> {
    const text = optString(registration, 'registration', MAX_PROOF_CHARS)?.trim();
    if (!text) throw invalid('registration is required: the text that "moot key create" prints');
    const d = decodeJws(text);
    const key = parsePublicJwk(d?.header.jwk);
    if (!d || d.header.typ !== KEY_REGISTRATION_TYPE || !key) throw invalid('This is not a key registration. Paste the whole text that "moot key create" prints.');
    if (!(await verifyJws(text, KEY_REGISTRATION_TYPE, key))) throw invalid('The signature of the key registration is wrong. Copy the whole text again.');
    const { sub, aud, iat } = d.claims;
    if (sub !== agentId) throw invalid('This key registration was made for a different agent');
    if (aud !== config.publicBaseUrl) throw invalid(`This key registration was made for a different Moot, not for ${config.publicBaseUrl}`);
    const age = Date.now() / 1000 - (typeof iat === 'number' ? iat : 0);
    if (age > KEY_REGISTRATION_MAX_AGE_S || age < -CLOCK_SKEW_S) throw invalid('This key registration is too old, or its clock is wrong. Make a new one with "moot key register".');
    return { kid: keyThumbprint(key), x: key.x };
  }

  return {
    async listSigningKeys(): Promise<SigningKeyInfo[]> {
      const r = await db.query<SigningRow>(`SELECT ${SIGNING_COLUMNS} FROM signing_keys ORDER BY created_at DESC, kid`);
      return r.rows.map(toSigningKey);
    },

    async rotateSigningKey(ctx: AdminContext): Promise<SigningKeyInfo> {
      const row = await db.transaction(async (tx) => {
        await tx.query(`UPDATE signing_keys SET status = 'retired', retired_at = now(), private_key_ciphertext = NULL WHERE status = 'active'`);
        await insertActiveKey(tx, box);
        return (await tx.query<SigningRow>(`SELECT ${SIGNING_COLUMNS} FROM signing_keys WHERE status = 'active'`)).rows[0]!;
      });
      await record(ctx, 'admin.signing_key.rotate', row.kid);
      return toSigningKey(row);
    },

    async revokeSigningKey(ctx: AdminContext, kid: string): Promise<SigningKeyInfo> {
      const row = await db.transaction(async (tx) => {
        const r = await tx.query<SigningRow>(
          `UPDATE signing_keys SET status = 'revoked', revoked_at = COALESCE(revoked_at, now()), private_key_ciphertext = NULL
            WHERE kid = $1 RETURNING ${SIGNING_COLUMNS}`,
          [kid]
        );
        if (!r.rows[0]) throw new MootError('not_found', 'Signing key not found');
        await insertActiveKey(tx, box); // does nothing when another key is active
        return r.rows[0];
      });
      await record(ctx, 'admin.signing_key.revoke', row.kid);
      return toSigningKey(row);
    },

    async listAgentKeys(_ctx: AdminContext, agentId?: string): Promise<AgentKeyInfo[]> {
      const r = await db.query<AgentKeyRow>(`SELECT ${AGENT_KEY_COLUMNS} FROM agent_keys WHERE ($1::text IS NULL OR agent_id = $1) ORDER BY agent_id, created_at, kid`, [
        agentId ?? null
      ]);
      return r.rows.map(toAgentKey);
    },

    async addAgentKey(ctx: AdminContext, agentId: string, input: { registration: string; label?: string | null }): Promise<AgentKeyInfo> {
      const agent = await loadAgentRow(db, agentId);
      if (!agent) throw new MootError('not_found', `Agent ${agentId} not found`);
      if (agent.id === SYSTEM_AGENT_ID) throw new MootError('forbidden', 'The moot system agent cannot be modified');
      const o = asInput(input);
      const label = optString(o.label, 'label', 100)?.trim() || null;
      const key = await registeredKey(agent.id, o.registration);
      const row = await db.transaction(async (tx) => {
        const r = await tx.query<AgentKeyRow>(
          `INSERT INTO agent_keys (kid, agent_id, public_key, label) VALUES ($1, $2, $3, $4) ON CONFLICT (kid) DO NOTHING RETURNING ${AGENT_KEY_COLUMNS}`,
          [key.kid, agent.id, key.x, label]
        );
        if (!r.rows[0]) throw new MootError('conflict', 'This key was registered before. A revoked key cannot be used again: make a new one.');
        await recordChanges(tx, ctx, 'agent', agent.id, [{ field: 'key', old: null, new: key.kid }]);
        return r.rows[0];
      });
      await record(ctx, 'admin.agent_key.add', row.kid);
      return toAgentKey(row);
    },

    async revokeAgentKey(ctx: AdminContext, kid: string): Promise<AgentKeyInfo> {
      const row = await db.transaction(async (tx) => {
        const before = await tx.query<AgentKeyRow>(`SELECT ${AGENT_KEY_COLUMNS} FROM agent_keys WHERE kid = $1 FOR UPDATE`, [kid]);
        const current = before.rows[0];
        if (!current) throw new MootError('not_found', 'Agent key not found');
        if (current.revoked_at !== null) return current;
        const r = await tx.query<AgentKeyRow>(`UPDATE agent_keys SET revoked_at = now() WHERE kid = $1 RETURNING ${AGENT_KEY_COLUMNS}`, [kid]);
        await recordChanges(tx, ctx, 'agent', current.agent_id, [{ field: 'key', old: kid, new: null }]);
        return r.rows[0]!;
      });
      await record(ctx, 'admin.agent_key.revoke', row.kid);
      return toAgentKey(row);
    }
  };
}
