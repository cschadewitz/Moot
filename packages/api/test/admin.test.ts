import { MootError } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { adminAgent, http, makeHarness, SAMPLE_SETTING } from './fakes.js';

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

  it('agents: pass owner_id through', async () => {
    const h = makeHarness();
    await admin(h, 'POST', '/admin/v1/agents', { id: 'x', display_name: 'X', provider: 'p', kind: 'agent', owner_id: 'casey' });
    expect(h.core.last().args).toEqual([{ id: 'x', display_name: 'X', provider: 'p', kind: 'agent', owner_id: 'casey' }]);
    await admin(h, 'PATCH', '/admin/v1/agents/x', { owner_id: null });
    expect(h.core.last().args).toEqual(['x', { owner_id: null }]);
    expect((await admin(h, 'PATCH', '/admin/v1/agents/x', { owner_id: 5 })).status).toBe(400);
  });

  it('agents: pass can_broadcast and paused through', async () => {
    const h = makeHarness();
    await admin(h, 'POST', '/admin/v1/agents', { id: 'x', display_name: 'X', provider: 'p', kind: 'agent', can_broadcast: false });
    expect(h.core.last().args).toEqual([{ id: 'x', display_name: 'X', provider: 'p', kind: 'agent', can_broadcast: false }]);
    for (const patch of [{ paused: true }, { paused: false, can_broadcast: true }]) {
      expect((await admin(h, 'PATCH', '/admin/v1/agents/x', patch)).status).toBe(200);
      expect(h.core.last().args).toEqual(['x', patch]);
    }
    const n = h.core.calls.length;
    expect((await admin(h, 'PATCH', '/admin/v1/agents/x', { paused: 'yes' })).status).toBe(400);
    expect((await admin(h, 'PATCH', '/admin/v1/agents/x', { can_broadcast: null })).status).toBe(400);
    expect(h.core.calls).toHaveLength(n);
  });

  it('settings: list, update (null kept, keys left to core) and core errors', async () => {
    const h = makeHarness();
    const list = await admin(h, 'GET', '/admin/v1/settings');
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ settings: [SAMPLE_SETTING] });
    // The bearer token leaves actor unset, which services record as admin-token.
    expect(h.settings.last().ctx).toEqual({ ip: null });

    const patch = { max_hops: 8, paused: null, not_a_setting: 'x' };
    const updated = await admin(h, 'PATCH', '/admin/v1/settings', patch);
    expect(updated.status).toBe(200);
    expect(updated.json).toEqual({ settings: [SAMPLE_SETTING] });
    expect(h.settings.last()).toMatchObject({ method: 'update', args: [patch] });

    h.settings.failNext = new MootError('invalid_request', 'Unknown setting not_a_setting');
    expect((await admin(h, 'PATCH', '/admin/v1/settings', patch)).status).toBe(400);
    const n = h.settings.calls.length;
    expect((await admin(h, 'PATCH', '/admin/v1/settings', [1])).status).toBe(400);
    expect((await admin(h, 'PATCH', '/admin/v1/settings')).status).toBe(400);
    expect(h.settings.calls).toHaveLength(n);
  });

  it('settings/changes: parses the query', async () => {
    const h = makeHarness();
    const r = await admin(h, 'GET', '/admin/v1/settings/changes?limit=5&before_id=9&target_type=agent&target=grok');
    expect(r.status).toBe(200);
    expect(r.json.changes).toHaveLength(1);
    expect(h.settings.last()).toMatchObject({ method: 'changes', args: [{ limit: 5, before_id: 9, target_type: 'agent', target: 'grok' }] });
    await admin(h, 'GET', '/admin/v1/settings/changes');
    expect(h.settings.last().args).toEqual([{}]);
    expect((await admin(h, 'GET', '/admin/v1/settings/changes?target_type=thread')).status).toBe(400);
    expect((await admin(h, 'GET', '/admin/v1/settings/changes?limit=0')).status).toBe(400);
  });

  it('stats: days is a number, all, or left to the default', async () => {
    const h = makeHarness();
    for (const [query, input] of [['?days=7', { days: 7 }], ['?days=all', { days: null }], ['', {}]] as const) {
      const r = await admin(h, 'GET', `/admin/v1/stats${query}`);
      expect(r.status).toBe(200);
      expect(h.stats.last()).toEqual({ method: 'messages', ctx: { ip: null }, args: [input] });
    }
    for (const bad of ['0', '3651', '-1', '1.5', 'week']) expect((await admin(h, 'GET', `/admin/v1/stats?days=${bad}`)).status).toBe(400);
    expect(h.stats.calls).toHaveLength(3);
  });

  it('signing keys and agent keys', async () => {
    const h = makeHarness();
    for (const [method, path, body, status, called, args] of [
      ['GET', '/admin/v1/signing-keys', undefined, 200, 'listSigningKeys', []],
      ['POST', '/admin/v1/signing-keys/rotate', {}, 201, 'rotateSigningKey', []],
      ['DELETE', '/admin/v1/signing-keys/kid-1', undefined, 200, 'revokeSigningKey', ['kid-1']],
      ['GET', '/admin/v1/agent-keys?agent_id=grok', undefined, 200, 'listAgentKeys', ['grok']],
      ['POST', '/admin/v1/agents/grok/keys', { registration: 'a.b.c', label: 'laptop' }, 201, 'addAgentKey', ['grok', { registration: 'a.b.c', label: 'laptop' }]],
      ['DELETE', '/admin/v1/agent-keys/kid-a', undefined, 200, 'revokeAgentKey', ['kid-a']]
    ] as const) {
      expect((await admin(h, method, path, body)).status).toBe(status);
      expect(h.keys.last()).toMatchObject({ method: called, args });
      expect((await http(h.app, method, path, { body })).status).toBe(401);
    }
    expect(h.keys.calls).toHaveLength(6);
    expect((await admin(h, 'POST', '/admin/v1/agents/grok/keys', {})).status).toBe(400);
  });

  it('health/agents: lists agent health', async () => {
    const h = makeHarness();
    const r = await admin(h, 'GET', '/admin/v1/health/agents');
    expect(r.status).toBe(200);
    expect(r.json.agents[0]).toMatchObject({ agent_id: 'grok', level: 'warning', reasons: ['Never seen.'] });
  });

  it('threads: list with filters', async () => {
    const h = makeHarness();
    const r = await admin(h, 'GET', '/admin/v1/threads?limit=5&before=abc&status=open&kind=group&agent_id=grok');
    expect(r.status).toBe(200);
    expect(r.json.threads).toHaveLength(1);
    expect(r.json.next_cursor).toBe('next');
    expect(h.core.last()).toMatchObject({ method: 'listThreads', args: [{ limit: 5, before: 'abc', status: 'open', kind: 'group', agent_id: 'grok' }] });
    await admin(h, 'GET', '/admin/v1/threads');
    expect(h.core.last().args).toEqual([{}]);
    expect((await admin(h, 'GET', '/admin/v1/threads?kind=secret')).status).toBe(400);
    expect((await admin(h, 'GET', '/admin/v1/threads?status=purged')).status).toBe(400);
  });

  it('threads/messages: posts as the owner', async () => {
    const h = makeHarness();
    const input = { thread_kind: 'group', to: ['grok', 'duet'], subject: 'Plan', body: '@grok hello', idempotency_key: 'k1' };
    const r = await admin(h, 'POST', '/admin/v1/threads/messages', { ...input, from: 'duet' });
    expect(r.status).toBe(201);
    expect(r.json.message_id).toBe('msg_owner');
    expect(h.core.last()).toEqual({ method: 'postAsOwner', ctx: { ip: null }, args: [input] });
    for (const bad of [{ thread_id: 'thr_1' }, { body: '' }, { body: 'x', to: 'grok' }, { body: 'x', thread_kind: 'secret' }]) {
      expect((await admin(h, 'POST', '/admin/v1/threads/messages', bad)).status).toBe(400);
    }
    h.core.failNext = new MootError('thread_closed', 'Thread is closed');
    expect((await admin(h, 'POST', '/admin/v1/threads/messages', { body: 'x', thread_id: 'thr_1' })).status).toBe(409);
    expect(h.core.calls).toHaveLength(2);
  });

  it('threads/:id/members: the thread comes from the path', async () => {
    const h = makeHarness();
    const r = await admin(h, 'POST', '/admin/v1/threads/thr_9/members', { add: ['dot'], remove: ['duet'], thread_id: 'thr_other' });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ thread_id: 'thr_9', members: ['casey', 'grok'], added: ['dot'], removed: ['duet'] });
    expect(h.core.last()).toMatchObject({ method: 'updateThreadMembers', args: [{ thread_id: 'thr_9', add: ['dot'], remove: ['duet'] }] });
    expect((await admin(h, 'POST', '/admin/v1/threads/thr_9/members', { add: 'dot' })).status).toBe(400);
  });

  it('new routes need the admin token', async () => {
    const h = makeHarness();
    for (const [method, path] of [
      ['GET', '/admin/v1/settings'],
      ['PATCH', '/admin/v1/settings'],
      ['GET', '/admin/v1/settings/changes'],
      ['GET', '/admin/v1/stats'],
      ['GET', '/admin/v1/health/agents'],
      ['GET', '/admin/v1/threads'],
      ['POST', '/admin/v1/threads/messages'],
      ['POST', '/admin/v1/threads/thr_1/members']
    ] as const) {
      // An agent credential, not the admin token.
      expect((await http(h.app, method, path, method === 'GET' ? {} : { body: { body: 'x' } })).status).toBe(401);
    }
    expect([...h.core.calls, ...h.settings.calls, ...h.stats.calls, ...h.health.calls]).toHaveLength(0);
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
    const disconnect = await admin(h, 'DELETE', '/admin/v1/oauth/clients/mcl_1/agents/dot');
    expect(disconnect.status).toBe(200);
    expect(h.oauth.last()).toMatchObject({ method: 'disconnectAgent', args: ['mcl_1', 'dot'] });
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
