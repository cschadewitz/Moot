import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Db, Queryable, QueryResult } from '@moot/shared';

export * from './roles.js';

// bigint (int8) columns come back as JS numbers. Moot's seq values stay far below 2^53.
pg.types.setTypeParser(20, (v: string) => Number(v));

/**
 * Directory holding *.sql migrations (works from src/ under tsx and from dist/). Empty where the runtime gives
 * modules no file URL (a Cloudflare Workers bundle); such callers pass bundled SQL to migrateFrom instead.
 */
export const MIGRATIONS_DIR = typeof import.meta.url === 'string' ? resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations') : '';

/** One migration file: its name (e.g. 0001_init.sql) and SQL text. */
export interface Migration {
  name: string;
  sql: string;
}

/** Migration file names: 4 digits, underscore, lower-case words, .sql. */
export const MIGRATION_FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

/** Read every migration file in dir, sorted by name. */
export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => MIGRATION_FILE_PATTERN.test(f)).sort();
  const out: Migration[] = [];
  for (const name of files) out.push({ name, sql: await readFile(join(dir, name), 'utf8') });
  return out;
}

function wrap(client: pg.Pool | pg.PoolClient): Queryable {
  return {
    async query<R>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      const res = await client.query(text, params as unknown[] | undefined);
      return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
    }
  };
}

export interface CreateDbOptions {
  max?: number;
  /** Extra pg pool options (e.g. ssl). */
  pool?: pg.PoolConfig;
}

/** Postgres-backed Db. Enables TLS automatically when the URL has sslmode=require (Azure). */
export function createDb(databaseUrl: string, opts: CreateDbOptions = {}): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: opts.max ?? 10, ...opts.pool });
  pool.on('error', () => {
    /* idle client errors are retried by the pool; never crash the process */
  });
  const base = wrap(pool);
  const listeners = new Set<pg.PoolClient>();
  return {
    query: base.query,
    async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async listen(channel: string, onPayload: (payload: string) => void): Promise<() => Promise<void>> {
      if (!/^[a-z_][a-z0-9_]*$/.test(channel)) throw new Error('invalid channel name');
      const client = await pool.connect();
      listeners.add(client);
      // A dropped LISTEN connection must not crash the process; callers fall back to polling.
      client.on('error', () => {});
      const handler = (msg: pg.Notification): void => {
        if (msg.channel === channel) onPayload(msg.payload ?? '');
      };
      client.on('notification', handler);
      await client.query(`LISTEN ${channel}`);
      return async () => {
        client.off('notification', handler);
        await client.query(`UNLISTEN ${channel}`).catch(() => {});
        listeners.delete(client);
        client.release();
      };
    },
    async close(): Promise<void> {
      for (const c of listeners) c.release();
      listeners.clear();
      await pool.end();
    }
  };
}

/** Apply pending migrations in filename order. Each file runs in its own transaction. Safe to call concurrently. */
export async function migrate(db: Db, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  return migrateFrom(db, await loadMigrations(dir));
}

/**
 * Apply the given migrations (sorted by name here) that are not applied yet. Each runs in its own transaction
 * under a transaction-scoped advisory lock, so concurrent migrators are safe. Used directly where the SQL is
 * bundled rather than read from disk (Cloudflare Workers).
 */
export async function migrateFrom(db: Db, migrations: readonly Migration[]): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const sorted = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const applied: string[] = [];
  for (const { name, sql } of sorted) {
    const did = await db.transaction(async (tx) => {
      // Serialize concurrent migrators (several containers starting at once).
      await tx.query('SELECT pg_advisory_xact_lock(727274)');
      const seen = await tx.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (seen.rowCount > 0) return false;
      await tx.query(sql);
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      return true;
    });
    if (did) applied.push(name);
  }
  return applied;
}

/** Names of migration files that exist on disk but are not applied yet. */
export async function pendingMigrations(db: Db, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => MIGRATION_FILE_PATTERN.test(f)).sort();
  return pendingFrom(db, files);
}

/** The given migration names that are not recorded in schema_migrations (all of them when the table is missing). */
export async function pendingFrom(db: Db, names: readonly string[]): Promise<string[]> {
  let applied = new Set<string>();
  try {
    const r = await db.query<{ name: string }>('SELECT name FROM schema_migrations');
    applied = new Set(r.rows.map((x) => x.name));
  } catch {
    /* table missing: nothing applied yet */
  }
  return [...names].sort().filter((f) => !applied.has(f));
}

/**
 * Wait until another process (the api role) has applied every migration. Used by processes that run
 * with MOOT_MIGRATE_ON_START=false, so a fresh deploy's dispatcher does not start on a missing schema.
 */
export async function waitForMigrations(db: Db, opts: { timeoutMs?: number; intervalMs?: number; onWait?: (pending: string[]) => void } = {}): Promise<void> {
  const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
  for (;;) {
    let pending: string[];
    try {
      pending = await pendingMigrations(db);
    } catch {
      pending = ['(database unreachable)'];
    }
    if (pending.length === 0) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for migrations: ${pending.join(', ')}`);
    opts.onWait?.(pending);
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 2000));
  }
}

export interface TestDb {
  db: Db;
  url: string;
  /** Close the pool and drop the database. */
  drop(): Promise<void>;
}

/**
 * Create a fresh, migrated database for a test file.
 * Uses MOOT_TEST_DATABASE_URL (default postgres://moot:moot@127.0.0.1:5432/moot) as the admin connection.
 * `until` leaves out that migration and every later-named one, to test a migration against existing rows.
 */
export async function createTestDb(prefix = 'moot_test', opts: { until?: string } = {}): Promise<TestDb> {
  const adminUrl = process.env.MOOT_TEST_DATABASE_URL ?? 'postgres://moot:moot@127.0.0.1:5432/moot';
  const name = `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`.toLowerCase();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const url = u.toString();
  const db = createDb(url, { max: 5 });
  await migrateFrom(db, (await loadMigrations()).filter((m) => opts.until === undefined || m.name < opts.until));
  return {
    db,
    url,
    async drop() {
      await db.close();
      const a = new pg.Client({ connectionString: adminUrl });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    }
  };
}
