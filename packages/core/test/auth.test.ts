import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addAgent, count, setup, type Env } from './helpers.js';

let env: Env;
beforeAll(async () => {
  env = await setup('moot_core_auth', { notifyAgentId: 'owner' });
  await addAgent(env, 'owner', 'human');
  await addAgent(env, 'grok');
  await addAgent(env, 'dot', 'agent', { can_write: false });
});
afterAll(async () => {
  await env.t.drop();
});

describe('static token verifier', () => {
  it('handles only moot_sk_ tokens', () => {
    expect(env.core.staticTokens.canHandle('moot_sk_abc')).toBe(true);
    expect(env.core.staticTokens.canHandle('moot_at_abc')).toBe(false);
    expect(env.core.staticTokens.canHandle('Bearer x')).toBe(false);
  });

  it('verifies a valid token into a principal and stores only the hash', async () => {
    const cred = await env.core.admin.issueCredential({}, 'grok', { label: 'routine' });
    expect(cred.token.startsWith('moot_sk_')).toBe(true);
    expect(cred.token_prefix).toBe(cred.token.slice(0, 12));
    expect(cred.scopes).toEqual(['moot:read', 'moot:write', 'moot:events']);
    const stored = await env.t.db.query<{ token_hash: string }>('SELECT token_hash FROM credentials WHERE id = $1', [cred.id]);
    expect(stored.rows[0]!.token_hash).not.toContain(cred.token);
    expect(stored.rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);

    const p = await env.core.staticTokens.verify(cred.token, { ip: '198.51.100.1' });
    expect(p).toEqual({
      agentId: 'grok',
      agentKind: 'agent',
      canWrite: true,
      canUseApprovals: false,
      authType: 'static',
      credentialId: cred.id,
      oauthClientId: null,
      scopes: ['moot:read', 'moot:write', 'moot:events']
    });
  });

  it('returns null for unknown and malformed tokens', async () => {
    expect(await env.core.staticTokens.verify('moot_sk_doesnotexist', {})).toBeNull();
    expect(await env.core.staticTokens.verify('moot_at_x', {})).toBeNull();
    expect(await env.core.staticTokens.verify('moot_sk_' + 'a'.repeat(400), {})).toBeNull();
  });

  it('updates last_used_at and last_seen_at at most once a minute', async () => {
    const cred = await env.core.admin.issueCredential({}, 'grok', {});
    await env.t.db.query('UPDATE agents SET last_seen_at = NULL WHERE id = $1', ['grok']);
    await env.core.staticTokens.verify(cred.token, {});
    const first = await env.t.db.query<{ last_used_at: Date; last_seen_at: Date }>(
      `SELECT c.last_used_at, a.last_seen_at FROM credentials c JOIN agents a ON a.id = c.agent_id WHERE c.id = $1`,
      [cred.id]
    );
    expect(first.rows[0]!.last_used_at).toBeInstanceOf(Date);
    expect(first.rows[0]!.last_seen_at).toBeInstanceOf(Date);
    await new Promise((r) => setTimeout(r, 20));
    await env.core.staticTokens.verify(cred.token, {});
    const second = await env.t.db.query<{ last_used_at: Date }>('SELECT last_used_at FROM credentials WHERE id = $1', [cred.id]);
    expect(second.rows[0]!.last_used_at.getTime()).toBe(first.rows[0]!.last_used_at.getTime());

    // Older than a minute: updated again.
    await env.t.db.query(`UPDATE credentials SET last_used_at = now() - interval '2 minutes' WHERE id = $1`, [cred.id]);
    await env.core.staticTokens.verify(cred.token, {});
    const third = await env.t.db.query<{ last_used_at: Date }>('SELECT last_used_at FROM credentials WHERE id = $1', [cred.id]);
    expect(Date.now() - third.rows[0]!.last_used_at.getTime()).toBeLessThan(30_000);
  });

  it('rejects a revoked token, audits it and notifies the owner once (dedupe)', async () => {
    const cred = await env.core.admin.issueCredential({}, 'grok', { label: 'old' });
    const revoked = await env.core.admin.revokeCredential({}, cred.id);
    expect(revoked.revoked_at).not.toBeNull();

    expect(await env.core.staticTokens.verify(cred.token, { ip: '198.51.100.2' })).toBeNull();
    expect(await env.core.staticTokens.verify(cred.token, { ip: '198.51.100.2' })).toBeNull();

    const audits = await env.t.db.query<{ agent_id: string; target: string; ok: boolean; ip_hash: string | null }>(
      `SELECT agent_id, target, ok, ip_hash FROM audit_log WHERE action = 'auth.revoked_token'`
    );
    expect(audits.rows).toHaveLength(2);
    expect(audits.rows[0]).toMatchObject({ agent_id: 'grok', target: cred.id, ok: false });
    expect(audits.rows[0]!.ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(audits.rows[0]!.ip_hash).not.toContain('198.51');

    const notes = await env.t.db.query<{ body: string; subject: string; from_agent: string }>(
      `SELECT m.body, t.subject, m.from_agent FROM messages m JOIN threads t ON t.id = m.thread_id
        JOIN deliveries d ON d.message_id = m.id WHERE d.agent_id = 'owner' AND t.subject = 'Moot alert: revoked_token_used'`
    );
    expect(notes.rows).toHaveLength(1);
    expect(notes.rows[0]!.from_agent).toBe('moot');
    expect(notes.rows[0]!.body).toContain(cred.id);
    expect(notes.rows[0]!.body).not.toContain(cred.token);
  });

  it('returns null for a disabled agent', async () => {
    await addAgent(env, 'orrery', 'service');
    const cred = await env.core.admin.issueCredential({}, 'orrery', {});
    expect(await env.core.staticTokens.verify(cred.token, {})).not.toBeNull();
    await env.core.admin.updateAgent({}, 'orrery', { status: 'disabled' });
    expect(await env.core.staticTokens.verify(cred.token, {})).toBeNull();
    await env.core.admin.updateAgent({}, 'orrery', { status: 'active' });
    expect(await env.core.staticTokens.verify(cred.token, {})).not.toBeNull();
  });

  it('intersects scopes with the credential and the agent can_write flag', async () => {
    const readOnly = await env.core.admin.issueCredential({}, 'grok', { scopes: ['moot:read'] });
    expect((await env.core.staticTokens.verify(readOnly.token, {}))!.scopes).toEqual(['moot:read']);

    // Read-only agent: moot:write dropped from defaults.
    const dotCred = await env.core.admin.issueCredential({}, 'dot', {});
    expect(dotCred.scopes).toEqual(['moot:read', 'moot:events']);
    const dot = await env.core.staticTokens.verify(dotCred.token, {});
    expect(dot).toMatchObject({ agentId: 'dot', canWrite: false, scopes: ['moot:read', 'moot:events'] });

    // A credential with write, after the agent loses can_write, no longer carries moot:write.
    const full = await env.core.admin.issueCredential({}, 'grok', {});
    await env.core.admin.updateAgent({}, 'grok', { can_write: false });
    const p = await env.core.staticTokens.verify(full.token, {});
    expect(p).toMatchObject({ canWrite: false, scopes: ['moot:read', 'moot:events'] });
    await env.core.admin.updateAgent({}, 'grok', { can_write: true });
  });

  it('never writes raw tokens into the audit log', async () => {
    const n = await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE coalesce(target, '') LIKE 'moot_sk_%'`);
    expect(n).toBe(0);
  });
});
