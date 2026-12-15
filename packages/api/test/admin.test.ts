import { MootError } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { adminAgent, http, makeHarness } from './fakes.js';

const ADMIN = 'test-admin-token';
const admin = (h: ReturnType<typeof makeHarness>, method: string, path: string, body?: unknown) =>
  http(h.app, method, path, { token: ADMIN, ...(body !== undefined ? { body } : {}) });

describe('admin authentication', () => {
  it('answers 404 on every admin route when MOOT_ADMIN_TOKEN is unset', async () => {
    const h = makeHarness({ adminToken: null });
    for (const [method, path] of [
      ['GET', '/admin/v1/agents'],
      ['POST', '/admin/v1/purge'],
      ['DELETE', '/admin/v1/oauth/clients/x'],
      ['GET', '/admin/v1/unknown']
    ] as const) {
      const r = await http(h.app, method, path, { token: ADMIN });
      expect(r.status).toBe(404);
      expect(r.json.error.code).toBe('not_found');
    }
    expect(h.core.calls).toHaveLength(0);
    expect(h.audit.entries).toHaveLength(0);
  });

  it('answers 401 for a wrong or missing admin token and audits it', async () => {
    const h = makeHarness();
    for (const token of ['wrong-token', null]) {
      const r = await http(h.app, 'GET', '/admin/v1/agents', { token });
      expect(r.status).toBe(401);
      expect(r.json).toEqual({ error: { code: 'unauthorized', message: 'Missing or invalid credentials' } });
      expect(r.res.headers.get('www-authenticate')).toBe('Bearer realm="moot-admin"');
    }
    // An agent credential is not an admin token.
    expect((await http(h.app, 'GET', '/admin/v1/agents')).status).toBe(401);
    expect(h.audit.entries.map((e) => [e.action, e.target, e.channel])).toEqual([
      ['auth.failed', 'admin_token', 'admin'],
      ['auth.failed', 'none', 'admin'],
      ['auth.failed', 'admin_token', 'admin']
    ]);
    expect(JSON.stringify(h.audit.entries)).not.toContain('wrong-token');
    expect(h.core.calls).toHaveLength(0);
  });

  it('counts wrong admin tokens toward the per-IP failure limiter', async () => {
    const h = makeHarness();
    for (let i = 0; i < 30; i++) expect((await http(h.app, 'GET', '/admin/v1/agents', { token: 'nope' })).status).toBe(401);
    const blocked = await http(h.app, 'GET', '/admin/v1/agents', { token: 'nope' });
    expect(blocked.status).toBe(429);
    expect(blocked.res.headers.get('retry-after')).toBe('300');
    // Even the right token is refused while the address is blocked.
    expect((await admin(h, 'GET', '/admin/v1/agents')).status).toBe(429);
  });

  it('answers 404 for unknown admin paths after authentication', async () => {
    const h = makeHarness();
    expect((await http(h.app, 'GET', '/admin/v1/nothing', { token: 'nope' })).status).toBe(401);
    expect((await admin(h, 'GET', '/admin/v1/nothing')).status).toBe(404);
  });
});

describe('admin routes', () => {
  it('agents: list, create, get, update, wake, credentials', async () => {
    const h = makeHarness();
    const list = await admin(h, 'GET', '/admin/v1/agents');
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ agents: [adminAgent('grok')] });
    expect(h.core.last()).toMatchObject({ method: 'listAgents', ctx: { ip: null } });

    const create = { id: 'grok', display_name: 'Grok Bot', provider: 'xai', kind: 'agent', wake: { type: 'webhook', url: 'https://x.example/h', secret: null }, limits: { posts_per_hour: 30 } };
    const created = await admin(h, 'POST', '/admin/v1/agents', create);
    expect(created.status).toBe(201);
    expect(created.json.id).toBe('grok');
    expect(h.core.last()).toMatchObject({ method: 'createAgent', args: [create] });

    const got = await admin(h, 'GET', '/admin/v1/agents/duet');
    expect(got.status).toBe(200);
    expect(h.core.last()).toMatchObject({ method: 'getAgent', args: ['duet'] });

    const patched = await admin(h, 'PATCH', '/admin/v1/agents/duet', { status: 'disabled', description: null });
    expect(patched.status).toBe(200);
    expect(h.core.last()).toMatchObject({ method: 'updateAgent', args: ['duet', { status: 'disabled', description: null }] });

    const wake = await admin(h, 'PUT', '/admin/v1/agents/grok/wake', { type: 'claude_fire', url: 'https://api.anthropic.com/v1/claude_code/routines/r1/fire', secret: 'tok', daily_cap: null });
    expect(wake.status).toBe(200);
    expect(h.core.last()).toMatchObject({
      method: 'setWake',
      args: ['grok', { type: 'claude_fire', url: 'https://api.anthropic.com/v1/claude_code/routines/r1/fire', secret: 'tok', daily_cap: null }]
    });

    const cred = await admin(h, 'POST', '/admin/v1/agents/grok/credentials', { scopes: ['moot:read'], label: 'cli' });
    expect(cred.status).toBe(201);
    expect(cred.json.token).toBe('moot_sk_issued_once');
    expect(h.core.last()).toMatchObject({ method: 'issueCredential', args: ['grok', { scopes: ['moot:read'], label: 'cli' }] });

    const credEmpty = await admin(h, 'POST', '/admin/v1/agents/grok/credentials');
    expect(credEmpty.status).toBe(201);
    expect(h.core.last().args).toEqual(['grok', {}]);
  });

  it('agents: validates bodies and maps core errors', async () => {
    const h = makeHarness();
    const missing = await admin(h, 'POST', '/admin/v1/agents', { id: 'x', display_name: 'X', provider: 'p' });
    expect(missing.status).toBe(400);
    expect(missing.json.error.message).toMatch(/kind: is required/);
    const badWake = await admin(h, 'PUT', '/admin/v1/agents/grok/wake', { type: 'carrier_pigeon' });
    expect(badWake.status).toBe(400);
    const badScope = await admin(h, 'POST', '/admin/v1/agents/grok/credentials', { scopes: ['moot:admin'] });
    expect(badScope.status).toBe(400);
    expect(h.core.calls).toHaveLength(0);

    h.core.failNext = new MootError('conflict', 'Agent grok already exists');
    const conflict = await admin(h, 'POST', '/admin/v1/agents', { id: 'grok', display_name: 'G', provider: 'xai', kind: 'agent' });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('conflict');
    h.core.failNext = new MootError('not_found', 'No agent zed');
    expect((await admin(h, 'GET', '/admin/v1/agents/zed')).status).toBe(404);
  });

  it('credentials: list (optional agent filter) and revoke', async () => {
    const h = makeHarness();
    const all = await admin(h, 'GET', '/admin/v1/credentials');
    expect(all.status).toBe(200);
    expect(all.json.credentials).toHaveLength(1);
    expect(h.core.last().args).toEqual([undefined]);
    await admin(h, 'GET', '/admin/v1/credentials?agent_id=grok');
    expect(h.core.last().args).toEqual(['grok']);
    const revoked = await admin(h, 'DELETE', '/admin/v1/credentials/cred_1');
    expect(revoked.status).toBe(200);
    expect(revoked.json.revoked_at).not.toBeNull();
    expect(h.core.last()).toMatchObject({ method: 'revokeCredential', args: ['cred_1'] });
  });

  it('audit and wakes: parse query parameters', async () => {
    const h = makeHarness();
    const audit = await admin(h, 'GET', '/admin/v1/audit?limit=10&agent_id=grok&action=messages.post&before_id=99');
    expect(audit.status).toBe(200);
    expect(audit.json.entries).toHaveLength(1);
    expect(h.core.last()).toMatchObject({ method: 'listAudit', args: [{ limit: 10, agent_id: 'grok', action: 'messages.post', before_id: 99 }] });
    await admin(h, 'GET', '/admin/v1/audit');
    expect(h.core.last().args).toEqual([{}]);
    expect((await admin(h, 'GET', '/admin/v1/audit?limit=ten')).status).toBe(400);
    expect((await admin(h, 'GET', '/admin/v1/audit?before_id=0')).status).toBe(400);

    const wakes = await admin(h, 'GET', '/admin/v1/wakes?limit=5&agent_id=dot&status=failed');
    expect(wakes.status).toBe(200);
    expect(wakes.json).toEqual({ wakes: [] });
    expect(h.core.last()).toMatchObject({ method: 'listWakes', args: [{ limit: 5, agent_id: 'dot', status: 'failed' }] });
  });

  it('threads: get, close (with optional reason) and reopen; purge', async () => {
    const h = makeHarness();
    const t = await admin(h, 'GET', '/admin/v1/threads/thr_9');
    expect(t.status).toBe(200);
    expect(t.json.thread.id).toBe('thr_9');
    const closed = await admin(h, 'POST', '/admin/v1/threads/thr_9/close', { reason: 'spam' });
    expect(closed.status).toBe(200);
    expect(closed.json.status).toBe('closed');
    expect(h.core.last()).toMatchObject({ method: 'setThreadStatus', args: ['thr_9', 'closed', 'spam'] });
    await admin(h, 'POST', '/admin/v1/threads/thr_9/close');
    expect(h.core.last().args).toEqual(['thr_9', 'closed', undefined]);
    const reopened = await admin(h, 'POST', '/admin/v1/threads/thr_9/reopen');
    expect(reopened.status).toBe(200);
    expect(h.core.last().args).toEqual(['thr_9', 'open', undefined]);
    const purge = await admin(h, 'POST', '/admin/v1/purge');
    expect(purge.status).toBe(200);
    expect(purge.json).toEqual({ bodies_purged: 1, audit_rows_deleted: 2, outbox_rows_deleted: 3 });
  });

  it('oauth clients: list, bind (string or null), delete', async () => {
    const h = makeHarness();
    const list = await admin(h, 'GET', '/admin/v1/oauth/clients');
    expect(list.status).toBe(200);
    expect(list.json.clients).toHaveLength(1);
    const bind = await admin(h, 'PUT', '/admin/v1/oauth/clients/mcl_1/agent', { agent_id: 'dot' });
    expect(bind.status).toBe(200);
    expect(h.oauth.last()).toMatchObject({ method: 'bindClient', args: ['mcl_1', 'dot'] });
    const unbind = await admin(h, 'PUT', '/admin/v1/oauth/clients/mcl_1/agent', { agent_id: null });
    expect(unbind.status).toBe(200);
    expect(unbind.json.agent_id).toBeNull();
    expect(h.oauth.last().args).toEqual(['mcl_1', null]);
    expect((await admin(h, 'PUT', '/admin/v1/oauth/clients/mcl_1/agent', {})).status).toBe(400);
    const del = await admin(h, 'DELETE', '/admin/v1/oauth/clients/mcl_1');
    expect(del.status).toBe(204);
    expect(del.json).toBeNull();
    expect(h.oauth.last()).toMatchObject({ method: 'deleteClient', args: ['mcl_1'] });
  });

  it('ingest sources: list, create, update, delete', async () => {
    const h = makeHarness();
    const list = await admin(h, 'GET', '/admin/v1/ingest-sources');
    expect(list.status).toBe(200);
    expect(list.json.sources).toHaveLength(1);
    const input = { kind: 'slack', agent_id: 'duet', config: { channel_id: 'C1', user_id: 'U1' } };
    const created = await admin(h, 'POST', '/admin/v1/ingest-sources', input);
    expect(created.status).toBe(201);
    expect(created.json.secret).toBe('generated-secret');
    expect(h.ingest.last()).toMatchObject({ method: 'create', args: [input] });
    expect((await admin(h, 'POST', '/admin/v1/ingest-sources', { kind: 'fax', agent_id: 'duet', config: {} })).status).toBe(400);
    const updated = await admin(h, 'PATCH', '/admin/v1/ingest-sources/ing_1', { enabled: false });
    expect(updated.status).toBe(200);
    expect(h.ingest.last()).toMatchObject({ method: 'update', args: ['ing_1', { enabled: false }] });
    const del = await admin(h, 'DELETE', '/admin/v1/ingest-sources/ing_1');
    expect(del.status).toBe(204);
    expect(h.ingest.last()).toMatchObject({ method: 'delete', args: ['ing_1'] });
  });

  it('rejects invalid JSON and oversized admin bodies', async () => {
    const h = makeHarness();
    expect((await admin(h, 'POST', '/admin/v1/agents', '{oops')).status).toBe(400);
    const big = await admin(h, 'POST', '/admin/v1/agents', { id: 'x', display_name: 'x'.repeat(70 * 1024) });
    expect(big.status).toBe(413);
  });
});
