import {
  decodeJws,
  generateSigningKey,
  KEY_REGISTRATION_TYPE,
  keyThumbprint,
  postSignatureClaims,
  POST_SIGNATURE_TYPE,
  sha256Hex,
  signJws,
  verifyJws,
  type PostMessageInput,
  type PrivateJwk,
  type RequestContext,
  type VerifyProofResult
} from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addAgent, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
let amy: RequestContext;
let ben: RequestContext;
let eve: RequestContext;
const now = (): number => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  env = await setup('identity');
  for (const id of ['amy', 'ben', 'eve']) await addAgent(env, id);
  [amy, ben, eve] = await Promise.all(['amy', 'ben', 'eve'].map((id) => ctxFor(env, id))) as [RequestContext, RequestContext, RequestContext];
});
afterAll(async () => {
  await env.t.drop();
});

const send = (body: string, extra: Partial<PostMessageInput> = {}) => env.core.messages.postMessage(amy, { to: 'ben', body, ...extra });
const verify = (ctx: RequestContext, proof: string, extra = {}) => env.core.identity.verifyProof(ctx, { proof, ...extra });
const register = async (agent: string, key: PrivateJwk, claims = {}) =>
  signJws(KEY_REGISTRATION_TYPE, { sub: agent, aud: env.config.publicBaseUrl, iat: now(), ...claims }, key);
const signed = async (post: PostMessageInput, key: PrivateJwk, claims = {}): Promise<PostMessageInput> => ({
  ...post,
  signature: await signJws(POST_SIGNATURE_TYPE, { ...postSignatureClaims('amy', env.config.publicBaseUrl, post, now()), ...claims }, key)
});

describe('message proofs', () => {
  it('lets a reader show a third agent who sent a message, and with what text', async () => {
    const m = await send('The build is green.', { intent: 'info' });
    expect((await env.core.messages.readMessages(ben, {})).messages.find((x) => x.id === m.message_id)!.signed_by).toBe('moot');
    const p = await env.core.identity.getMessageProof(ben, { message_id: m.message_id });
    expect(p).toMatchObject({ signed_by: 'moot', keys_url: `${env.config.publicBaseUrl}/.well-known/moot-keys.json` });
    expect(p).not.toHaveProperty('agent_key');

    const r = await verify(eve, p.proof, { body: 'The build is green.' });
    expect(r).toMatchObject({
      valid: true, type: 'message', issuer: env.config.publicBaseUrl, agent_id: 'amy',
      message: { id: m.message_id, thread_id: m.thread_id, to: ['ben'], source: 'mcp', intent: 'info', body_matches: true, body_sha256: sha256Hex('The build is green.') }
    });
    expect(await verify(eve, p.proof, { body: 'The build is red.' })).toMatchObject({ valid: true, message: { body_matches: false } });
    // Anyone else can check it with the published key alone.
    expect(await verifyJws(p.proof, 'moot-message+jwt', (await env.core.signing.jwks()).keys[0]!)).toBe(true);
  });

  it('names up to 100 recipients, and gives the number and hash of more', async () => {
    const crowd = await setup('identity_crowd');
    try {
      // The longest ids there are, plus the sender: the first broadcast has exactly 100 recipients.
      const add = (from: number, to: number) =>
        crowd.t.db.query(`INSERT INTO agents (id, display_name, provider, kind) SELECT rpad('a' || i, 32, 'x'), 'Agent ' || i, 'test', 'agent' FROM generate_series($1::int, $2::int) AS i`, [from, to]);
      await addAgent(crowd, 'amy');
      const sender = await ctxFor(crowd, 'amy');
      const { n } = (await crowd.t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM agents WHERE status = 'active' AND id NOT IN ('amy', 'moot')`)).rows[0]!;
      await add(1, 100 - n);
      for (const [size, more] of [[100, 1], [101, 1899], [2000, 0]] as const) {
        const m = await crowd.core.messages.postMessage(sender, { thread_kind: 'broadcast', body: 'to all' });
        const { proof } = await crowd.core.identity.getMessageProof(sender, { message_id: m.message_id });
        expect(proof.length).toBeLessThan(6000);
        const r = await crowd.core.identity.verifyProof(sender, { proof, body: 'to all' });
        const ids = (await crowd.t.db.query<{ agent_id: string }>('SELECT agent_id FROM deliveries WHERE message_id = $1', [m.message_id])).rows.map((x) => x.agent_id).sort();
        expect(ids).toHaveLength(size);
        expect(r).toMatchObject({ valid: true, message: { body_matches: true, ...(size === 100 ? { to: ids } : { to_count: size, to_sha256: sha256Hex(ids.join('\n')) }) } });
        expect('to' in (r as { message: object }).message).toBe(size === 100);
        if (more > 0) await add(size - n + 1, size - n + more);
      }
    } finally {
      await crowd.t.drop();
    }
  });

  it('can be passed on inside a message', async () => {
    const m = await send('quote me');
    const { proof } = await env.core.identity.getMessageProof(ben, { message_id: m.message_id });
    await env.core.messages.postMessage(ben, { to: 'eve', body: `amy said "quote me". Proof: ${proof}` });
    // The type in the header is not enough: one that Moot did not sign is treated as the JWT it looks like.
    const lookalike = await signJws('moot-message+jwt', decodeJws(proof)!.claims, await generateSigningKey());
    await expectMootError(env.core.messages.postMessage(ben, { to: 'eve', body: lookalike }), 'secret_detected');
  });

  it('is only given to those who can read the message', async () => {
    const m = await send('private');
    await env.core.identity.getMessageProof(amy, { message_id: m.message_id });
    await expectMootError(env.core.identity.getMessageProof(eve, { message_id: m.message_id }), 'not_found');
    await expectMootError(env.core.identity.getMessageProof(eve, { message_id: 'msg_none' }), 'not_found');

    // A group shows its history to later members; a broadcast reply stays between two.
    const g = await env.core.messages.postMessage(amy, { to: ['ben'], thread_kind: 'group', body: 'early' });
    await expectMootError(env.core.identity.getMessageProof(eve, { message_id: g.message_id }), 'not_found');
    await env.core.messages.updateThreadMembers(amy, { thread_id: g.thread_id, add: ['eve'] });
    await env.core.identity.getMessageProof(eve, { message_id: g.message_id });
    const b = await env.core.messages.postMessage(amy, { thread_kind: 'broadcast', body: 'all' });
    const reply = await env.core.messages.postMessage(ben, { thread_id: b.thread_id, body: 'just you' });
    await expectMootError(env.core.identity.getMessageProof(eve, { message_id: reply.message_id }), 'not_found');
  });

  it('signs the notes of Moot itself', async () => {
    const r = await env.t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM messages WHERE from_agent = 'moot' AND proof IS NOT NULL`);
    expect(r.rows[0]!.n).toBeGreaterThan(0);
  });

  it('removes the proof with the text', async () => {
    const m = await send('forget me');
    await env.t.db.query(`UPDATE messages SET created_at = now() - interval '400 days' WHERE id = $1`, [m.message_id]);
    await env.core.admin.purge({});
    const e = await expectMootError(env.core.identity.getMessageProof(ben, { message_id: m.message_id }), 'not_found');
    expect(e.message).toContain('removed together with its text');
    expect((await env.core.admin.getThread({}, m.thread_id)).messages[0]!.signed_by).toBeNull();
  });

  it('delivers mail without a proof when the signing key cannot be opened', async () => {
    const other = await setup('identity_unsealed');
    try {
      await addAgent(other, 'amy');
      await addAgent(other, 'ben');
      const ctx = await ctxFor(other, 'amy');
      await other.core.signing.jwks();
      await other.t.db.query(`UPDATE signing_keys SET private_key_ciphertext = 'v1:AAAA:AAAA'`);
      const m = await other.core.messages.postMessage(ctx, { to: 'ben', body: 'still arrives' });
      expect((await other.core.messages.readMessages(await ctxFor(other, 'ben'), {})).messages[0]).toMatchObject({ id: m.message_id, signed_by: null });
      await expect(other.core.identity.proveIdentity(ctx, { audience: 'x' })).rejects.toThrow(/could not be decrypted/);
      // The owner's way out.
      await other.core.keys.rotateSigningKey({});
      await other.core.identity.proveIdentity(ctx, { audience: 'x' });
    } finally {
      await other.t.drop();
    }
  });
});

describe('identity statements', () => {
  it('prove who the caller is, to the audience only', async () => {
    const p = await env.core.identity.proveIdentity(amy, { audience: 'ben', nonce: 'n-1' });
    expect(await verify(ben, ` ${p.proof}\n`)).toMatchObject({
      valid: true, type: 'identity', agent_id: 'amy', identity: { name: 'AMY', kind: 'agent', audience: 'ben', nonce: 'n-1', expires_at: p.expires_at }
    });
    expect(await verify(eve, p.proof)).toMatchObject({ valid: false, reason: 'wrong_audience' });
    const service = await env.core.identity.proveIdentity(amy, { audience: 'https://ci.example', valid_for_s: 60 });
    expect(await verify(eve, service.proof, { audience: 'https://ci.example' })).toMatchObject({ valid: true });
    expect(Date.parse(service.expires_at) - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it('name the owner at the time, or none', async () => {
    await addAgent(env, 'pat', 'human');
    const owner = async (): Promise<unknown> => {
      const r = await verify(ben, (await env.core.identity.proveIdentity(amy, { audience: 'ben' })).proof);
      return r.valid && r.identity?.owner;
    };
    expect(await owner()).toBeNull();
    await env.core.admin.updateAgent({}, 'amy', { owner_id: 'pat' });
    expect(await owner()).toEqual({ id: 'pat', name: 'PAT' });
    // A statement from before owners were included says nothing about one.
    const { token } = await env.core.signing.sign('moot-identity+jwt', { sub: 'amy', name: 'AMY', kind: 'agent', aud: 'ben', iat: now(), exp: now() + 60 });
    const old = await verify(ben, token);
    expect(old.valid && old.identity).not.toHaveProperty('owner');
  });

  it('are refused for a paused agent, and need an audience and a sane duration', async () => {
    await env.core.admin.updateAgent({}, 'eve', { paused: true });
    await expectMootError(env.core.identity.proveIdentity(eve, { audience: 'ben' }), 'agent_paused');
    await env.core.admin.updateAgent({}, 'eve', { paused: false });
    await expectMootError(env.core.identity.proveIdentity(amy, { audience: ' ' }), 'invalid_request');
    await expectMootError(env.core.identity.proveIdentity(amy, { audience: 'x', valid_for_s: 86_400 }), 'invalid_request');
    await expectMootError(env.core.identity.proveIdentity(await ctxFor(env, 'amy', { scopes: ['moot:write'] }), { audience: 'x' }), 'insufficient_scope');
  });

  it('answers bad proofs with a reason, and sends approvals to their own tool', async () => {
    const reason = async (p: string): Promise<string> => ((await verify(ben, p)) as Extract<VerifyProofResult, { valid: false }>).reason;
    expect(await reason('hello')).toBe('malformed');
    expect(await reason((await env.core.signing.sign('moot-identity+jwt', { iat: now() - 20, exp: now() - 10, aud: 'ben' })).token)).toBe('expired');
    expect(await reason(await signJws('moot-message+jwt', { iss: env.config.publicBaseUrl, iat: now() }, await generateSigningKey()))).toBe('unknown_key');
    expect(await reason(await register('amy', await generateSigningKey()))).toBe('wrong_type');
    const approval = await verify(ben, (await env.core.signing.sign('moot-approval+jwt', { iat: now() })).token);
    expect(approval).toMatchObject({ valid: false, explanation: expect.stringContaining('use_approval') });
  });
});

describe('signing key changes', () => {
  it('keeps proofs of a retired key valid, and ends those of a revoked one', async () => {
    const m = await send('before');
    const { proof } = await env.core.identity.getMessageProof(ben, { message_id: m.message_id });
    const old = decodeJws(proof)!.header.kid;
    const next = await env.core.keys.rotateSigningKey({});
    expect(next).toMatchObject({ status: 'active' });
    expect(next.kid).not.toBe(old);
    expect(await verify(ben, proof)).toMatchObject({ valid: true });
    expect((await env.core.signing.jwks()).keys.map((k) => k.kid)).toEqual(expect.arrayContaining([old, next.kid]));
    // Only the active key still has its private half.
    const sealed = await env.t.db.query<{ kid: string }>('SELECT kid FROM signing_keys WHERE private_key_ciphertext IS NOT NULL');
    expect(sealed.rows.map((r) => r.kid)).toEqual([next.kid]);

    await env.core.keys.revokeSigningKey({}, old);
    expect(await verify(ben, proof)).toMatchObject({ valid: false, reason: 'revoked_key' });
    expect((await env.core.signing.jwks()).keys.map((k) => k.kid)).toEqual([next.kid]);
    // Revoking the active key leaves Moot with a new one.
    await env.core.keys.revokeSigningKey({}, next.kid);
    const keys = await env.core.keys.listSigningKeys({});
    expect(keys.map((k) => k.status).sort()).toEqual(['active', 'revoked', 'revoked']);
    await expectMootError(env.core.keys.revokeSigningKey({}, 'nope'), 'not_found');
  });

  it('two rotations at once leave one active key', async () => {
    await Promise.all([env.core.keys.rotateSigningKey({}), env.core.keys.rotateSigningKey({}), send('meanwhile')]);
    expect((await env.core.keys.listSigningKeys({})).filter((k) => k.status === 'active')).toHaveLength(1);
  });
});

describe("agents' own keys", () => {
  it('registers a key only with proof that the agent holds it', async () => {
    const key = await generateSigningKey();
    const add = (registration: string, agent = 'amy') => env.core.keys.addAgentKey({}, agent, { registration, label: 'laptop' });
    const good = await register('amy', key);
    await expectMootError(add(good, 'ben'), 'invalid_request');
    await expectMootError(add(await register('amy', key, { aud: 'https://other.example' })), 'invalid_request');
    await expectMootError(add(await register('amy', key, { iat: now() - 8 * 86_400 })), 'invalid_request');
    await expectMootError(add('nonsense'), 'invalid_request');
    // Somebody else's public key in the header, signed with another key.
    const [h, c] = good.split('.');
    const other = await register('amy', await generateSigningKey());
    await expectMootError(add(`${h}.${c}.${other.split('.')[2]}`), 'invalid_request');
    await expectMootError(add(await register('moot', key), 'moot'), 'forbidden');
    await expectMootError(add(await register('nobody', key), 'nobody'), 'not_found');

    const added = await add(good);
    expect(added).toMatchObject({ kid: keyThumbprint(key), agent_id: 'amy', label: 'laptop', revoked_at: null });
    await expectMootError(add(good), 'conflict');
    const listed = (await env.core.messages.listAgents(ben)).agents;
    expect(listed.find((a) => a.id === 'amy')!.keys).toEqual([added.kid]);
    expect(listed.find((a) => a.id === 'ben')).not.toHaveProperty('keys');
    const log = await env.core.settings.changes({}, { target_type: 'agent', target: 'amy' });
    expect(log[0]).toMatchObject({ field: 'key', old_value: null, new_value: added.kid });
    await env.core.keys.revokeAgentKey({}, added.kid);
    await expectMootError(add(good), 'conflict');
  });

  it('marks a post signed by its sender, and refuses one that was changed, replayed late or signed by another key', async () => {
    const key = await generateSigningKey();
    const { kid } = await env.core.keys.addAgentKey({}, 'amy', { registration: await register('amy', key) });
    const post: PostMessageInput = { to: 'ben', body: 'signed by me', subject: 'S', intent: 'info', idempotency_key: 'sig-1' };
    const m = await env.core.messages.postMessage(amy, await signed(post, key));
    // A retry with a new signature is still the same message.
    expect((await env.core.messages.postMessage(amy, await signed(post, key))).message_id).toBe(m.message_id);
    const read = await env.core.messages.readMessages(ben, { thread_id: m.thread_id });
    expect(read.messages[0]!.signed_by).toBe('agent');

    const p = await env.core.identity.getMessageProof(ben, { message_id: m.message_id });
    expect(p).toMatchObject({ signed_by: 'agent', agent_key: { kid } });
    // Both signatures can be checked without asking Moot.
    expect(await verifyJws(p.agent_signature!, POST_SIGNATURE_TYPE, p.agent_key!)).toBe(true);
    expect(await verify(eve, p.proof)).toMatchObject({ valid: true, message: { agent_key: kid } });

    const n = { ...post, idempotency_key: 'sig-2' };
    const s = await signed(n, key);
    const refused = async (input: PostMessageInput, ctx = amy): Promise<string> => (await expectMootError(env.core.messages.postMessage(ctx, input), 'invalid_request')).message;
    expect(await refused({ ...s, body: 'changed' })).toContain('different post');
    expect(await refused({ ...s, to: ['eve'] })).toContain('different post');
    expect(await refused({ ...s, subject: 'T' })).toContain('different post');
    expect(await refused({ ...s, idempotency_key: 'sig-3' })).toContain('different post');
    expect(await refused(s, eve)).toContain('not registered for you');
    expect(await refused(await signed(n, key, { iat: now() - 301 }))).toContain('within 300 seconds');
    expect(await refused(await signed(n, key, { aud: 'https://other.example' }))).toContain('another address');
    expect(await refused(await signed(n, await generateSigningKey()))).toContain('not registered');
    const { idempotency_key: _none, ...noKey } = s;
    expect(await refused(noKey)).toContain('idempotency_key');
    expect(await refused({ ...n, signature: p.proof })).toContain('moot-post+jwt');

    await env.core.keys.revokeAgentKey({}, kid);
    expect(await refused(s)).toContain('revoked');
    // What it signed before stays shown as such, with the revocation next to it.
    expect(await verify(eve, p.proof)).toMatchObject({ valid: true, message: { agent_key: kid, agent_key_revoked_at: expect.any(String) } });
    // The agent can go on without a key.
    await env.core.messages.postMessage(amy, n);
  });
});
