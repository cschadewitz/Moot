/**
 * Server composition: MOOT_FRONT_DOOR_ID (config and the X-Azure-FDID check) and the build commit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { createLogger, loadConfig, testConfig } from '@moot/shared';
import { buildApp, buildHealthApp, dispatcherStartTarget } from '../src/app.js';

const FDID = '0f8c3b52-6d1e-4a7b-9c2d-1e2f3a4b5c6d';

describe('MOOT_FRONT_DOOR_ID config', () => {
  const base = { PUBLIC_BASE_URL: 'https://moot.example.com', DATABASE_URL: 'postgres://x', MOOT_ENCRYPTION_KEY: 'k', MOOT_SESSION_SECRET: 's' };

  it('is off when unset and normalised to lower case when set', () => {
    expect(loadConfig(base).frontDoorId).toBeNull();
    expect(loadConfig({ ...base, MOOT_FRONT_DOOR_ID: FDID.toUpperCase() }).frontDoorId).toBe(FDID);
  });

  it('rejects a value that is not a GUID', () => {
    expect(() => loadConfig({ ...base, MOOT_FRONT_DOOR_ID: 'not-a-guid' })).toThrow(/MOOT_FRONT_DOOR_ID/);
  });
});

describe('X-Azure-FDID check', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb('moot_fdid');
  });
  afterAll(async () => {
    await t?.drop();
  });

  const app = (frontDoorId: string | null) =>
    buildApp({ db: t.db, config: testConfig({ frontDoorId }), logger: createLogger('error') }).app;

  it('serves everything when no Front Door ID is configured', async () => {
    expect((await app(null).request('/')).status).toBe(200);
  });

  it('answers 403 without the header or with another profile ID', async () => {
    const a = app(FDID);
    expect((await a.request('/')).status).toBe(403);
    expect((await a.request('/.well-known/oauth-authorization-server', { headers: { 'X-Azure-FDID': '11111111-2222-3333-4444-555555555555' } })).status).toBe(403);
    expect((await a.request('/mcp', { method: 'POST', body: '{}' })).status).toBe(403);
  });

  it('serves requests carrying the configured ID (any case)', async () => {
    const a = app(FDID);
    expect((await a.request('/', { headers: { 'X-Azure-FDID': FDID } })).status).toBe(200);
    expect((await a.request('/.well-known/oauth-authorization-server', { headers: { 'x-azure-fdid': FDID.toUpperCase() } })).status).toBe(200);
  });

  it('leaves the health endpoints open for the platform probes', async () => {
    const a = app(FDID);
    expect((await a.request('/healthz')).status).toBe(200);
    expect((await a.request('/readyz')).status).toBe(200);
  });
});

describe('build commit', () => {
  const base = { PUBLIC_BASE_URL: 'https://moot.example.com', DATABASE_URL: 'postgres://x', MOOT_ENCRYPTION_KEY: 'k', MOOT_SESSION_SECRET: 's' };

  it('reads the revision from MOOT_REVISION, else from CONTAINER_APP_REVISION', () => {
    expect(loadConfig(base).revision).toBeNull();
    expect(loadConfig({ ...base, CONTAINER_APP_REVISION: 'moot-api--0000001' }).revision).toBe('moot-api--0000001');
    expect(loadConfig({ ...base, CONTAINER_APP_REVISION: 'moot-api--0000001', MOOT_REVISION: 'r2' }).revision).toBe('r2');
    expect(loadConfig({ ...base, MOOT_REVISION: 'not a revision' }).revision).toBeNull();
  });

  it('names the version, commit and revision in the dispatcher start row', () => {
    const commit = '31fce050a5fdf93e5ed486636cca8efa15d110a2';
    expect(dispatcherStartTarget('0.1.0', { buildCommit: null, revision: null })).toBe('0.1.0');
    expect(dispatcherStartTarget('0.1.0', { buildCommit: commit, revision: null })).toBe(`0.1.0+${commit}`);
    expect(dispatcherStartTarget('0.1.0', { buildCommit: commit, revision: 'moot-dispatcher--0000001' })).toBe(`0.1.0+${commit}@moot-dispatcher--0000001`);
  });

  it('is read from MOOT_BUILD_COMMIT when it looks like a commit id', () => {
    expect(loadConfig(base).buildCommit).toBeNull();
    expect(loadConfig({ ...base, MOOT_BUILD_COMMIT: '' }).buildCommit).toBeNull();
    expect(loadConfig({ ...base, MOOT_BUILD_COMMIT: 'not a commit' }).buildCommit).toBeNull();
    expect(loadConfig({ ...base, MOOT_BUILD_COMMIT: '31FCE050A5FDF93E5ED486636CCA8EFA15D110A2' }).buildCommit).toBe('31fce050a5fdf93e5ed486636cca8efa15d110a2');
  });
});

describe('GET / reports the build', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb('moot_build');
  });
  afterAll(async () => {
    await t?.drop();
  });

  it('includes the commit only when one is known', async () => {
    const commit = '31fce050a5fdf93e5ed486636cca8efa15d110a2';
    const withCommit = buildApp({ db: t.db, config: testConfig({ buildCommit: commit }), logger: createLogger('error') }).app;
    expect(await (await withCommit.request('/')).json()).toMatchObject({ name: 'moot', commit });
    expect(await (await withCommit.request('/readyz')).json()).toEqual({ ok: true, commit });
    const withRevision = buildApp({ db: t.db, config: testConfig({ buildCommit: commit, revision: 'moot-api--0000002' }), logger: createLogger('error') }).app;
    expect(await (await withRevision.request('/readyz')).json()).toEqual({ ok: true, commit, revision: 'moot-api--0000002' });
    const without = buildApp({ db: t.db, config: testConfig(), logger: createLogger('error') }).app;
    expect(await (await without.request('/')).json()).not.toHaveProperty('commit');
    expect(await (await without.request('/readyz')).json()).toEqual({ ok: true });
  });

  it('the dispatcher health app reports it too', async () => {
    const commit = '31fce050a5fdf93e5ed486636cca8efa15d110a2';
    const health = buildHealthApp(t.db, commit, 'moot-dispatcher--0000001');
    expect(await (await health.request('/readyz')).json()).toEqual({ ok: true, commit, revision: 'moot-dispatcher--0000001' });
    expect(await (await health.request('/healthz')).json()).toEqual({ ok: true, role: 'dispatcher', commit, revision: 'moot-dispatcher--0000001' });
  });
});

describe('runtime settings reach every surface', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb('moot_settings');
  });
  afterAll(async () => {
    await t?.drop();
  });

  it('a raised page size applies to the next read over REST and MCP', async () => {
    const { app, core } = buildApp({ db: t.db, config: testConfig(), logger: createLogger('error') });
    await core.admin.createAgent({}, { id: 'ann', display_name: 'Ann', provider: 'test', kind: 'agent', limits: { posts_per_hour: 1000 } });
    await core.admin.createAgent({}, { id: 'bob', display_name: 'Bob', provider: 'test', kind: 'agent' });
    const bearer = async (id: string) => ({ authorization: `Bearer ${(await core.admin.issueCredential({}, id, {})).token}`, 'content-type': 'application/json' });
    const [ann, bob] = [await bearer('ann'), await bearer('bob')];
    for (let i = 0; i < 60; i++) {
      expect((await app.request('/v1/messages', { method: 'POST', headers: ann, body: JSON.stringify({ to: 'bob', body: `m${i}` }) })).status).toBe(201);
    }
    const rest = async () => ((await (await app.request('/v1/messages?limit=120', { headers: bob })).json()) as { messages: unknown[] }).messages.length;
    const mcp = async () => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_messages', arguments: { limit: 120 } } });
      const res = await app.request('/mcp', { method: 'POST', headers: { ...bob, accept: 'application/json, text/event-stream' }, body });
      return ((await res.json()) as { result: { structuredContent: { messages: unknown[] } } }).result.structuredContent.messages.length;
    };
    expect([await rest(), await mcp()]).toEqual([50, 50]);
    await core.settings.update({}, { read_max_limit: 120 });
    expect([await rest(), await mcp()]).toEqual([60, 60]);
  });
});
