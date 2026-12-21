/**
 * MOOT_BUILD_ID: config parsing and the `build` field of `GET /`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { createLogger, loadConfig, testConfig } from '@moot/shared';
import { buildApp } from '../src/app.js';

const SHA = '4efc67f27b74e83e144776c7485cadabcfab02d2';

describe('MOOT_BUILD_ID config', () => {
  const base = { PUBLIC_BASE_URL: 'https://moot.example.com', DATABASE_URL: 'postgres://x', MOOT_ENCRYPTION_KEY: 'k', MOOT_SESSION_SECRET: 's' };

  it('is null when unset and kept as given when set', () => {
    expect(loadConfig(base).buildId).toBeNull();
    expect(loadConfig({ ...base, MOOT_BUILD_ID: SHA }).buildId).toBe(SHA);
  });

  it('rejects values that are not a short identifier', () => {
    expect(() => loadConfig({ ...base, MOOT_BUILD_ID: 'has spaces' })).toThrow(/MOOT_BUILD_ID/);
    expect(() => loadConfig({ ...base, MOOT_BUILD_ID: 'x'.repeat(65) })).toThrow(/MOOT_BUILD_ID/);
  });
});

describe('GET / build field', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb('moot_build_id');
  });
  afterAll(async () => {
    await t?.drop();
  });

  const root = async (buildId: string | null) =>
    (await buildApp({ db: t.db, config: testConfig({ buildId }), logger: createLogger('error') }).app.request('/')).json();

  it('is left out when no build ID is configured', async () => {
    expect(await root(null)).not.toHaveProperty('build');
  });

  it('reports the configured build ID', async () => {
    expect(await root(SHA)).toMatchObject({ name: 'moot', build: SHA });
  });
});
