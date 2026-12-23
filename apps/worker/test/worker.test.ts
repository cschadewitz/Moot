/**
 * Node-side tests for the Worker's pieces that do not need workerd: config from bindings, the per-call Db
 * (against the test Postgres), bundled-migration runner, and post detection. The full Worker runs under
 * workerd in scripts/run-local.sh (scripts/smoke.mjs).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadMigrations, migrateFrom, pendingFrom } from '@moot/db';
import { loadWorkerSettings, stringBindings } from '../src/config.js';
import { createWorkerDb, LISTEN_UNAVAILABLE } from '../src/db.js';
import { mayPostMessage } from '../src/requests.js';

const ADMIN_URL = process.env.MOOT_TEST_DATABASE_URL ?? 'postgres://moot:moot@127.0.0.1:5432/moot';
const DB_NAME = `moot_worker_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 8)}`;
const dbUrl = (() => {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
})();

async function admin(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

const baseEnv = {
  PUBLIC_BASE_URL: 'https://moot.example.workers.dev/',
  MOOT_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  MOOT_SESSION_SECRET: 'x'.repeat(40),
  MOOT_ADMIN_TOKEN: 'admin'
};

describe('loadWorkerSettings', () => {
  it('uses the Hyperdrive connection string and ignores non-string bindings', () => {
    const env = { ...baseEnv, HYPERDRIVE: { connectionString: 'postgres://u:p@hd.local:5432/db' }, SOME_KV: { get() {} } };
    const s = loadWorkerSettings(env);
    expect(s.databaseUrl).toBe('postgres://u:p@hd.local:5432/db');
    expect(s.config.databaseUrl).toBe(s.databaseUrl);
    expect(s.config.publicBaseUrl).toBe('https://moot.example.workers.dev');
    expect(s.config.trustProxy).toBe(false);
    expect(s.config.adminToken).toBe('admin');
    expect(s.dispatchAfterPost).toBe(true);
    expect(Object.keys(stringBindings(env))).not.toContain('HYPERDRIVE');
  });

  it('lets DATABASE_URL bypass Hyperdrive and reads MOOT_DISPATCH_AFTER_POST', () => {
    const s = loadWorkerSettings({ ...baseEnv, DATABASE_URL: 'postgres://direct/db', MOOT_DISPATCH_AFTER_POST: 'false', HYPERDRIVE: { connectionString: 'postgres://hd/db' } });
    expect(s.databaseUrl).toBe('postgres://direct/db');
    expect(s.dispatchAfterPost).toBe(false);
  });

  it('fails clearly without a database or a required secret', () => {
    expect(() => loadWorkerSettings({ ...baseEnv })).toThrow(/HYPERDRIVE/);
    const { MOOT_SESSION_SECRET: _omit, ...noSecret } = baseEnv;
    expect(() => loadWorkerSettings({ ...noSecret, HYPERDRIVE: { connectionString: 'postgres://hd/db' } })).toThrow(/MOOT_SESSION_SECRET/);
  });
});

describe('mayPostMessage', () => {
  const mcp = (body: unknown): Request =>
    new Request('https://m.example/mcp', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'content-length': String(JSON.stringify(body).length) } });

  it('detects posts on REST, MCP, ingest and the admin side only', async () => {
    expect(await mayPostMessage(new Request('https://m.example/v1/messages', { method: 'POST', body: '{}' }))).toBe(true);
    expect(await mayPostMessage(new Request('https://m.example/v1/messages'))).toBe(false);
    expect(await mayPostMessage(new Request('https://m.example/ingest/email/ing_1', { method: 'POST', body: '{}' }))).toBe(true);
    for (const [path, posts] of [['/admin/threads/thr_1/reply', true], ['/admin/v1/threads/messages', true], ['/admin/settings', false]] as const) {
      expect(await mayPostMessage(new Request(`https://m.example${path}`, { method: 'POST', body: '' })), path).toBe(posts);
    }
    expect(await mayPostMessage(new Request('https://m.example/v1/acks', { method: 'POST', body: '{}' }))).toBe(false);
    expect(await mayPostMessage(mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_message', arguments: {} } }))).toBe(true);
    expect(await mayPostMessage(mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_messages' } }))).toBe(false);
    expect(await mayPostMessage(mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))).toBe(false);
  });

  it("detects posts on an agent's own MCP address", async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_message' } });
    expect(await mayPostMessage(new Request('https://m.example/mcp?agent=duet', { method: 'POST', body }))).toBe(true);
  });

  it('leaves the request body readable', async () => {
    const req = mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_message' } });
    await mayPostMessage(req);
    expect(JSON.parse(await req.text()).method).toBe('tools/call');
  });
});

describe('createWorkerDb (per-call connections)', () => {
  beforeAll(async () => {
    await admin(`CREATE DATABASE ${DB_NAME}`);
  });
  afterAll(async () => {
    await admin(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  });

  const db = createWorkerDb(() => dbUrl);
  const openConnections = async (): Promise<number> => {
    const c = new pg.Client({ connectionString: ADMIN_URL });
    await c.connect();
    try {
      const r = await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [DB_NAME]);
      return r.rows[0].n as number;
    } finally {
      await c.end();
    }
  };

  it('applies bundled migrations once, idempotently', async () => {
    const migrations = await loadMigrations();
    const names = migrations.map((m) => m.name);
    expect(await pendingFrom(db, names)).toEqual(names);
    expect(await migrateFrom(db, [...migrations].reverse())).toEqual(names);
    expect(await migrateFrom(db, migrations)).toEqual([]);
    expect(await pendingFrom(db, names)).toEqual([]);
  });

  it('runs queries and transactions without keeping connections open', async () => {
    const r = await db.query<{ n: number }>('SELECT 9007199254740::bigint AS n');
    expect(r.rows[0]!.n).toBe(9007199254740);
    await db.query('CREATE TABLE IF NOT EXISTS t_worker (v int)');
    await db.transaction(async (tx) => {
      await tx.query('INSERT INTO t_worker VALUES (1)');
    });
    await expect(
      db.transaction(async (tx) => {
        await tx.query('INSERT INTO t_worker VALUES (2)');
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    const rows = await db.query<{ v: number }>('SELECT v FROM t_worker ORDER BY v');
    expect(rows.rows.map((x) => x.v)).toEqual([1]);
    expect(await openConnections()).toBe(0);
  });

  it('rejects LISTEN so wait_for_messages polls', async () => {
    await expect(db.listen('moot_message', () => {})).rejects.toThrow(LISTEN_UNAVAILABLE);
  });
});
