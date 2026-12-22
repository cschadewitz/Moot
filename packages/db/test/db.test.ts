import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, migrate, type TestDb } from '../src/index.js';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb('moot_dbpkg');
});
afterAll(async () => {
  await t.drop();
});

describe('migrations', () => {
  it('creates the shared schema and seeds the moot system agent', async () => {
    const r = await t.db.query<{ id: string; kind: string }>(`SELECT id, kind FROM agents WHERE id = 'moot'`);
    expect(r.rows[0]).toEqual({ id: 'moot', kind: 'service' });
    expect(await migrate(t.db)).toEqual([]);
  });
  it('runs transactions and rolls back on error', async () => {
    await expect(
      t.db.transaction(async (tx) => {
        await tx.query(`INSERT INTO agents (id, display_name, provider, kind) VALUES ('tmp-a', 'A', 'x', 'agent')`);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    const r = await t.db.query(`SELECT 1 FROM agents WHERE id = 'tmp-a'`);
    expect(r.rowCount).toBe(0);
  });
  it('delivers LISTEN/NOTIFY payloads', async () => {
    const got: string[] = [];
    const stop = await t.db.listen('moot_message', (p) => got.push(p));
    await t.db.query(`SELECT pg_notify('moot_message', 'dot')`);
    await new Promise((r) => setTimeout(r, 200));
    await stop();
    expect(got).toEqual(['dot']);
  });
});
