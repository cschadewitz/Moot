import type { Db, Queryable } from '@moot/shared';

/**
 * Database roles for a deployment where the apps never hold schema or provisioning rights:
 *
 * - the provisioning admin (the server's administrator login) creates the roles below and nothing else;
 * - the migrator role owns the schema and runs migrations (only the migration job uses it);
 * - each runtime role (one per app) can read and write rows, and nothing more: no DDL, no ownership,
 *   no role or database attributes, read-only access to schema_migrations.
 *
 * Every step is idempotent, so the migration job can run on every deploy.
 */

export interface RoleLogin {
  user: string;
  password: string;
}

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** User and password from a postgres:// URL. */
export function loginFromUrl(url: string): RoleLogin {
  const u = new URL(url);
  const user = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  if (!ROLE_NAME.test(user)) throw new Error('database role names must be lower-case letters, digits and underscores');
  if (!password) throw new Error(`the URL for role ${user} has no password`);
  return { user, password };
}

/** Database name from a postgres:// URL. */
export function databaseFromUrl(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!ROLE_NAME.test(name)) throw new Error('the database name must be lower-case letters, digits and underscores');
  return name;
}

const ident = (s: string): string => {
  if (!ROLE_NAME.test(s)) throw new Error(`invalid identifier: ${s}`);
  return `"${s}"`;
};
const literal = (s: string): string => `'${s.replace(/'/g, "''")}'`;

async function ensureLoginRole(q: Queryable, role: RoleLogin): Promise<void> {
  const exists = await q.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role.user]);
  if (exists.rowCount === 0) await q.query(`CREATE ROLE ${ident(role.user)} LOGIN`);
  // Password literals cannot be bound parameters in utility statements; the value is quoted here.
  await q.query(`ALTER ROLE ${ident(role.user)} WITH LOGIN PASSWORD ${literal(role.password)}`);
  const attrs = await q.query<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean; rolbypassrls: boolean }>(
    'SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1',
    [role.user]
  );
  const a = attrs.rows[0]!;
  if (a.rolsuper || a.rolcreaterole || a.rolcreatedb || a.rolreplication || a.rolbypassrls) {
    throw new Error(`role ${role.user} has elevated attributes; Moot roles must not be superuser, createrole, createdb, replication or bypassrls`);
  }
}

/**
 * As the provisioning admin, connected to the Moot database: create or update the migrator and runtime roles,
 * let the migrator create objects in the public schema, and hand it any Moot objects the admin still owns
 * (deployments that migrated as the admin before roles existed).
 */
export async function provisionRoles(admin: Db, opts: { database: string; migrator: RoleLogin; runtime: readonly RoleLogin[] }): Promise<void> {
  const users = [opts.migrator.user, ...opts.runtime.map((r) => r.user)];
  if (new Set(users).size !== users.length) throw new Error('the migrator and runtime roles must all be different');
  await admin.transaction(async (tx) => {
    for (const role of [opts.migrator, ...opts.runtime]) {
      await ensureLoginRole(tx, role);
      await tx.query(`GRANT CONNECT ON DATABASE ${ident(opts.database)} TO ${ident(role.user)}`);
    }
    await tx.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    await tx.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${ident(opts.migrator.user)}`);
    for (const role of opts.runtime) {
      await tx.query(`REVOKE CREATE ON SCHEMA public FROM ${ident(role.user)}`);
      await tx.query(`GRANT USAGE ON SCHEMA public TO ${ident(role.user)}`);
    }
    // Objects in public owned by the admin move to the migrator, so later migrations can alter them.
    const owned = await tx.query<{ kind: string; name: string }>(
      `SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END AS kind, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'S') AND pg_get_userbyid(c.relowner) = current_user
         AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))`
    );
    if (owned.rows.length > 0) {
      // Giving an object away needs membership in the new owner (PostgreSQL 16). The admin created the
      // migrator, so it may grant itself that membership; it is revoked again in the same transaction.
      await tx.query(`GRANT ${ident(opts.migrator.user)} TO CURRENT_USER`);
      for (const o of owned.rows) {
        await tx.query(`ALTER ${o.kind} public.${quoteName(o.name)} OWNER TO ${ident(opts.migrator.user)}`);
      }
      await tx.query(`REVOKE ${ident(opts.migrator.user)} FROM CURRENT_USER`);
    }
  });
}

/** Quote any existing relation name (it came from the catalog, so it may not match ROLE_NAME). */
function quoteName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * As the migrator, after migrations: give the runtime roles row access to every table and sequence, now and for
 * tables later migrations create, and keep schema_migrations read-only for them.
 */
export async function grantRuntimeAccess(migrator: Db, runtimeUsers: readonly string[]): Promise<void> {
  if (runtimeUsers.length === 0) return;
  const list = runtimeUsers.map(ident).join(', ');
  await migrator.transaction(async (tx) => {
    await tx.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${list}`);
    await tx.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${list}`);
    await tx.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${list}`);
    await tx.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${list}`);
    await tx.query(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON schema_migrations FROM ${list}`);
  });
}
