/**
 * MOOT_FRONT_DOOR_ID: config parsing and the api's X-Azure-FDID check.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { createLogger, loadConfig, testConfig } from '@moot/shared';
import { buildApp } from '../src/app.js';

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
