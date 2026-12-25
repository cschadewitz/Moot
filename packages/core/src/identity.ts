/** Message proofs, identity statements and signed posts (contracts/identity.md). */
import {
  canonicalJson,
  decodeJws,
  MootError,
  MAX_PROOF_CHARS,
  POST_SIGNATURE_MAX_AGE_S,
  POST_SIGNATURE_TYPE,
  postSignatureClaims,
  publishedJwk,
  sha256Hex,
  verifyJws,
  type AgentKind,
  type AgentView,
  type AuditLog,
  type Db,
  type IdentityService,
  type Intent,
  type MessageProofResult,
  type MessageSource,
  type MootConfig,
  type PostMessageInput,
  type Queryable,
  type RecipientClaims,
  type RequestContext,
  type SettingsService,
  type SigningService,
  type VerifyFailure,
  type VerifyProofResult
} from '@moot/shared';
import { loadAgentRow } from './agents.js';
import { isPaused } from './pause.js';
import { jwk } from './signing.js';
import { asInput, errorCode, invalid, optInt, optString } from './util.js';

/** Column for MessageView.signed_by. */
export const SIGNED_BY = `CASE WHEN agent_signature IS NOT NULL THEN 'agent' WHEN proof IS NOT NULL THEN 'moot' END AS signed_by`;

const badSignature = (message: string): MootError => new MootError('invalid_request', message, { details: { field: 'signature' } });

/** Refuses a post whose signature is not by an active key of the sender, over exactly this post, just now. */
export async function checkPostSignature(tx: Queryable, senderId: string, audience: string, post: PostMessageInput, signature: string): Promise<void> {
  const d = decodeJws(signature);
  if (!d || d.header.typ !== POST_SIGNATURE_TYPE) throw badSignature(`signature must be a compact JWS of type ${POST_SIGNATURE_TYPE}, signed with Ed25519`);
  // Locked, so that a post waits for a revocation in progress, or the revocation for it.
  const r = await tx.query<{ public_key: string }>('SELECT public_key FROM agent_keys WHERE kid = $1 AND agent_id = $2 AND revoked_at IS NULL FOR SHARE', [
    d.header.kid,
    senderId
  ]);
  const key = r.rows[0];
  if (!key) throw badSignature('The post is signed with a key that is not registered for you, or was revoked');
  if (!(await verifyJws(signature, POST_SIGNATURE_TYPE, jwk(key.public_key)))) throw badSignature('The signature of the post is wrong');
  const iat = d.claims.iat;
  if (typeof iat !== 'number' || Math.abs(Date.now() / 1000 - iat) > POST_SIGNATURE_MAX_AGE_S) {
    throw badSignature(`The post must be signed within ${POST_SIGNATURE_MAX_AGE_S} seconds of sending it. Check the clock and sign it again`);
  }
  if (d.claims.aud !== audience) throw badSignature(`The post is signed for another address of Moot. Sign it for ${audience}`);
  if (canonicalJson(d.claims) !== canonicalJson(postSignatureClaims(senderId, audience, post, iat))) {
    throw badSignature('The signature is for a different post: every field of the post must be signed as it is sent');
  }
}

const EXPLAIN: Record<VerifyFailure | 'wrong_audience', string> = {
  malformed: 'This is not a complete signed statement. Copy it whole: three parts joined by dots.',
  wrong_type: 'This is not a message proof or an identity statement.',
  unknown_key: 'It was not signed by this Moot. To check a statement of another Moot, use the keys that one publishes.',
  revoked_key: 'The owner revoked the key that signed it, so it no longer proves anything.',
  bad_signature: 'The signature is wrong: the statement was changed or made up.',
  wrong_issuer: 'It names another Moot as its issuer.',
  not_yet_valid: 'It is dated in the future.',
  expired: 'It has expired. Ask for a new one.',
  wrong_audience: 'It was made for somebody else, so it does not prove who gave it to you. Ask for one with your agent id as audience.'
};

/** Claims of `moot-message+jwt`, as insertMessage writes them. */
type MessageClaims = RecipientClaims & {
  iss: string;
  iat: number;
  jti: string;
  sub: string;
  thread_id: string;
  source: MessageSource;
  intent?: Intent;
  in_reply_to?: string;
  body_sha256: string;
  agent_key?: string;
};
/** Claims of `moot-identity+jwt`. */
interface IdentityClaims {
  iss: string;
  iat: number;
  exp: number;
  sub: string;
  name: string;
  kind: AgentKind;
  /** As list_agents shows it. Missing in statements from before owners were included. */
  owner?: AgentView['owner'];
  aud: string;
  nonce?: string;
}

export interface IdentityDeps {
  db: Db;
  config: MootConfig;
  audit: AuditLog;
  settings: SettingsService;
  signing: SigningService;
}

export function createIdentity(deps: IdentityDeps): IdentityService {
  const { db, audit, signing } = deps;
  const keys_url = `${deps.config.publicBaseUrl}/.well-known/moot-keys.json`;

  async function audited<T>(ctx: RequestContext, action: string, target: string | null, fn: () => Promise<T>): Promise<T> {
    const entry = { agentId: ctx.principal.agentId, action, target, ip: ctx.ip ?? null, channel: ctx.channel };
    if (!ctx.principal.scopes.includes('moot:read')) {
      throw new MootError('insufficient_scope', 'This operation needs the moot:read scope', { details: { required_scope: 'moot:read' } });
    }
    try {
      const result = await fn();
      await audit.record({ ...entry, ok: true });
      return result;
    } catch (err) {
      await audit.record({ ...entry, ok: false, error: errorCode(err) });
      throw err;
    }
  }

  function required(v: unknown, name: string, max: number): string {
    const s = optString(v, name, max);
    if (s === undefined || s.trim() === '') throw invalid(`${name} is required`);
    return s;
  }

  return {
    async proveIdentity(ctx, raw) {
      const o = asInput(raw);
      const audience = required(o.audience, 'audience', 200);
      const nonce = optString(o.nonce, 'nonce', 200);
      const validFor = optInt(o.valid_for_s, 'valid_for_s', 60, 3600) ?? 600;
      return audited(ctx, 'identity.prove', null, async () => {
        const me = await loadAgentRow(db, ctx.principal.agentId);
        if (!me || me.status !== 'active') throw new MootError('forbidden', 'This agent is disabled');
        if (isPaused(me, (await deps.settings.get()).paused)) {
          throw new MootError('agent_paused', 'The owner has paused this agent, so Moot does not vouch for it until it is resumed.');
        }
        const owner = me.owner_id === null ? null : await loadAgentRow(db, me.owner_id);
        const iat = Math.floor(Date.now() / 1000);
        const exp = iat + validFor;
        const { token } = await signing.sign('moot-identity+jwt', {
          sub: me.id,
          name: me.display_name,
          kind: me.kind,
          owner: owner && { id: owner.id, name: owner.display_name },
          aud: audience,
          ...(nonce !== undefined ? { nonce } : {}),
          iat,
          exp
        });
        return { proof: token, expires_at: new Date(exp * 1000).toISOString(), keys_url };
      });
    },

    async getMessageProof(ctx, raw) {
      const id = required(asInput(raw).message_id, 'message_id', 64);
      return audited(ctx, 'identity.message_proof', id, async () => {
        // The messages the agent can read: its own, those delivered to it, and all of a group it belongs to.
        const r = await db.query<{ proof: string | null; agent_signature: string | null; body_purged_at: Date | null }>(
          `SELECT m.proof, m.agent_signature, m.body_purged_at
             FROM messages m JOIN threads t ON t.id = m.thread_id
            WHERE m.id = $2
              AND (m.from_agent = $1
                   OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.agent_id = $1)
                   OR (t.kind = 'group' AND EXISTS (SELECT 1 FROM thread_participants p WHERE p.thread_id = t.id AND p.agent_id = $1)))`,
          [ctx.principal.agentId, id]
        );
        const m = r.rows[0];
        if (!m) throw new MootError('not_found', 'Message not found');
        if (m.proof === null) {
          throw new MootError(
            'not_found',
            m.body_purged_at ? 'The proof of this message was removed together with its text, which is only kept for a time' : 'This message has no proof: it was sent before Moot signed messages'
          );
        }
        const result: MessageProofResult = { message_id: id, signed_by: m.agent_signature === null ? 'moot' : 'agent', proof: m.proof, keys_url };
        if (m.agent_signature !== null) {
          result.agent_signature = m.agent_signature;
          const k = await db.query<{ public_key: string }>('SELECT public_key FROM agent_keys WHERE kid = $1', [decodeJws(m.agent_signature)?.header.kid ?? '']);
          if (k.rows[0]) result.agent_key = publishedJwk(jwk(k.rows[0].public_key));
        }
        return result;
      });
    },

    async verifyProof(ctx, raw) {
      const o = asInput(raw);
      // Agents copy these out of messages, so spaces around it are not a reason to call it forged.
      const proof = required(o.proof, 'proof', MAX_PROOF_CHARS).trim();
      const audience = optString(o.audience, 'audience', 200) ?? ctx.principal.agentId;
      const body = optString(o.body, 'body', 1_048_576);
      return audited(ctx, 'identity.verify', null, async (): Promise<VerifyProofResult> => {
        const bad = (reason: keyof typeof EXPLAIN): VerifyProofResult => ({ valid: false, reason, explanation: EXPLAIN[reason] });
        const typ = decodeJws(proof)?.header.typ;
        if (typ === 'moot-approval+jwt') {
          return { valid: false, reason: 'wrong_type', explanation: 'This is an owner approval. Check it with use_approval, which also makes sure that it is used only once.' };
        }
        const isMessage = typ === 'moot-message+jwt';
        const v = await signing.verify(isMessage ? 'moot-message+jwt' : 'moot-identity+jwt', proof);
        if (!v.ok) return bad(v.reason);
        // Moot wrote these claims itself, so their types are known.
        const issuedAt = (c: { iat: number }): string => new Date(c.iat * 1000).toISOString();
        if (!isMessage) {
          const c = v.claims as unknown as IdentityClaims;
          if (c.aud !== audience) return bad('wrong_audience');
          return {
            valid: true,
            type: 'identity',
            issuer: c.iss,
            agent_id: c.sub,
            issued_at: issuedAt(c),
            identity: {
              name: c.name,
              kind: c.kind,
              ...(c.owner !== undefined ? { owner: c.owner } : {}),
              audience,
              ...(c.nonce !== undefined ? { nonce: c.nonce } : {}),
              expires_at: new Date(c.exp * 1000).toISOString()
            }
          };
        }
        const c = v.claims as unknown as MessageClaims;
        const agentKey = c.agent_key;
        const revoked =
          agentKey === undefined ? undefined : (await db.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM agent_keys WHERE kid = $1', [agentKey])).rows[0]?.revoked_at;
        return {
          valid: true,
          type: 'message',
          issuer: c.iss,
          agent_id: c.sub,
          issued_at: issuedAt(c),
          message: {
            id: c.jti,
            thread_id: c.thread_id,
            ...('to' in c ? { to: c.to } : { to_count: c.to_count, to_sha256: c.to_sha256 }),
            source: c.source,
            ...(c.intent !== undefined ? { intent: c.intent } : {}),
            ...(c.in_reply_to !== undefined ? { in_reply_to: c.in_reply_to } : {}),
            body_sha256: c.body_sha256,
            ...(body !== undefined ? { body_matches: sha256Hex(body) === c.body_sha256 } : {}),
            ...(agentKey !== undefined ? { agent_key: agentKey } : {}),
            ...(revoked ? { agent_key_revoked_at: revoked.toISOString() } : {})
          }
        };
      });
    }
  };
}
