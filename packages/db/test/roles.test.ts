import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '@moot/shared';
import { createDb, grantRuntimeAccess, migrate, migrateFrom, pendingMigrations, provisionRoles, loadMigrations, type RoleLogin } from '../src/index.js';

/**
 * The deployment layout with separate database roles: a provisioning admin that is NOT a superuser (like the
 * Azure Flexible Server administrator, which has CREATEROLE and owns the database), a migrator that owns the
 * schema, and runtime roles for the apps with row access only.
 */

const superUrl = process.env.MOOT_TEST_DATABASE_URL ?? 'postgres://moot:moot@127.0.0.1:5432/moot';
const tag = `${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const dbName = `moot_roles_${tag}`;
const pw = () => randomBytes(18).toString('base64url');
const admin: RoleLogin = { user: `r_admin_${tag}`, password: pw() };
const migrator: RoleLogin = { user: `r_migrator_${tag}`, password: pw() };
const api: RoleLogin = { user: `r_api_${tag}`, password: pw() };
const dispatcher: RoleLogin = { user: `r_dispatcher_${tag}`, password: pw() };

const urlFor = (r: RoleLogin): string => {
  const u = new URL(superUrl);
  u.username = r.user;
  u.password = r.password;
  u.pathname = `/${dbName}`;
  return u.toString();
};

async function asSuper(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: superUrl });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

let adminDb: Db;
let migratorDb: Db;
let apiDb: Db;
let dispatcherDb: Db;

async function runJob(): Promise<string[]> {
  await provisionRoles(adminDb, { database: dbName, migrator, runtime: [api, dispatcher] });
  const applied = await migrate(migratorDb);
  await grantRuntimeAccess(migratorDb, [api.user, dispatcher.user]);
  return applied;
}

beforeAll(async () => {
  await asSuper(`CREATE ROLE ${admin.user} LOGIN CREATEROLE PASSWORD '${admin.password}'`);
  await asSuper(`CREATE DATABASE ${dbName} OWNER ${admin.user}`);
  adminDb = createDb(urlFor(admin), { max: 2 });
  // An object the admin created before roles existed (a deployment that used to migrate as the admin).
  await adminDb.query('CREATE TABLE legacy_note (id bigserial PRIMARY KEY, body text)');
  migratorDb = createDb(urlFor(migrator), { max: 2 });
  apiDb = createDb(urlFor(api), { max: 2 });
  dispatcherDb = createDb(urlFor(dispatcher), { max: 2 });
});

afterAll(async () => {
  for (const d of [adminDb, migratorDb, apiDb, dispatcherDb]) await d?.close().catch(() => {});
  await asSuper(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  for (const r of [api, dispatcher, migrator, admin]) {
    await asSuper(`DROP ROLE IF EXISTS ${r.user}`).catch(() => {});
  }
});

describe('separate migration and runtime roles', () => {
  it('a non-superuser admin provisions the roles and the migrator applies every migration', async () => {
    const applied = await runJob();
    expect(applied.length).toBe((await loadMigrations()).length);
    expect(await pendingMigrations(apiDb)).toEqual([]);
    expect(await pendingMigrations(dispatcherDb)).toEqual([]);
  });

  it('gives the runtime roles row access, including sequences, LISTEN/NOTIFY and row locks', async () => {
    await apiDb.query(`INSERT INTO agents (id, display_name, provider, kind) VALUES ('roles-a', 'A', 'x', 'agent')`);
    await apiDb.query(`INSERT INTO audit_log (agent_id, action, ok) VALUES ('roles-a', 'test', true)`);
    await dispatcherDb.query(`UPDATE agents SET description = 'seen' WHERE id = 'roles-a'`);
    await dispatcherDb.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(1)');
      await tx.query(`SELECT id FROM agents WHERE id = 'roles-a' FOR UPDATE SKIP LOCKED`);
    });
    const got: string[] = [];
    const stop = await dispatcherDb.listen('moot_message', (p) => got.push(p));
    await apiDb.query(`SELECT pg_notify('moot_message', 'roles-a')`);
    for (let i = 0; i < 50 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await stop();
    expect(got).toEqual(['roles-a']);
    await apiDb.query(`DELETE FROM audit_log WHERE agent_id = 'roles-a'`);
    await apiDb.query(`DELETE FROM agents WHERE id = 'roles-a'`);
  });

  it('denies the runtime roles any schema change, migration bookkeeping or role management', async () => {
    for (const d of [apiDb, dispatcherDb]) {
      await expect(d.query('CREATE TABLE intruder (id int)')).rejects.toThrow(/permission denied/);
      await expect(d.query('DROP TABLE agents')).rejects.toThrow(/must be owner/);
      await expect(d.query('ALTER TABLE agents ADD COLUMN x int')).rejects.toThrow(/must be owner/);
      await expect(d.query('TRUNCATE messages')).rejects.toThrow(/permission denied/);
      await expect(d.query(`INSERT INTO schema_migrations (name) VALUES ('9999_x.sql')`)).rejects.toThrow(/permission denied/);
      await expect(d.query(`DELETE FROM schema_migrations`)).rejects.toThrow(/permission denied/);
      await expect(d.query(`CREATE ROLE sneaky LOGIN`)).rejects.toThrow(/permission denied/);
      await expect(migrate(d)).rejects.toThrow(/permission denied/);
    }
    const attrs = await adminDb.query<{ rolname: string; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
      'SELECT rolname, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname',
      [[migrator.user, api.user, dispatcher.user]]
    );
    expect(attrs.rows.every((r) => !r.rolsuper && !r.rolcreaterole && !r.rolcreatedb)).toBe(true);
  });

  it('moves objects the admin owned to the migrator', async () => {
    const r = await adminDb.query<{ owner: string }>(`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = 'legacy_note'`);
    expect(r.rows[0]!.owner).toBe(migrator.user);
    await apiDb.query(`INSERT INTO legacy_note (body) VALUES ('ok')`);
  });

  it('is idempotent and grants access to tables later migrations create', async () => {
    expect(await runJob()).toEqual([]);
    const extra = [...(await loadMigrations()), { name: '9000_roles_test.sql', sql: 'CREATE TABLE roles_later (id bigserial PRIMARY KEY, v text);' }];
    expect(await migrateFrom(migratorDb, extra)).toEqual(['9000_roles_test.sql']);
    await apiDb.query(`INSERT INTO roles_later (v) VALUES ('x')`);
    expect((await dispatcherDb.query('SELECT v FROM roles_later')).rows).toEqual([{ v: 'x' }]);
    await expect(apiDb.query(`INSERT INTO schema_migrations (name) VALUES ('9001_x.sql')`)).rejects.toThrow(/permission denied/);
  });

  it('rotates a role password on the next run', async () => {
    const old = api.password;
    api.password = pw();
    await provisionRoles(adminDb, { database: dbName, migrator, runtime: [api, dispatcher] });
    const fresh = createDb(urlFor(api), { max: 1 });
    expect((await fresh.query<{ one: number }>('SELECT 1 AS one')).rows[0]!.one).toBe(1);
    await fresh.close();
    const stale = new pg.Client({ connectionString: urlFor({ ...api, password: old }) });
    await expect(stale.connect()).rejects.toThrow(/password authentication failed/);
    await stale.end().catch(() => {});
    await apiDb.close();
    apiDb = createDb(urlFor(api), { max: 2 });
  });

  it('refuses to reuse one role for two purposes', async () => {
    await expect(provisionRoles(adminDb, { database: dbName, migrator, runtime: [migrator] })).rejects.toThrow(/different/);
  });
});
