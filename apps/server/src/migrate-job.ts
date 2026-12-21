import { createDb, databaseFromUrl, grantRuntimeAccess, loginFromUrl, migrate, provisionRoles } from '@moot/db';
import { createLogger, type LogLevel } from '@moot/shared';

/**
 * One-shot migration job (`node apps/server/dist/migrate-job.js`). The apps never migrate in a deployment that
 * uses it; they run as runtime roles with row access only.
 *
 *   DATABASE_URL              the migrator role (owns the schema, runs the migrations)       required
 *   MOOT_DB_ADMIN_URL         the server's admin login, to create or update the roles      optional
 *   MOOT_DB_RUNTIME_URL_<X>   one per app (e.g. _API, _DISPATCHER): the role is created with
 *                             that password and granted row access after the migrations     optional
 *
 * Every step is idempotent. Exit code 0 on success, 1 on failure.
 */
async function main(): Promise<void> {
  const logger = createLogger((process.env.MOOT_LOG_LEVEL ?? 'info') as LogLevel, { service: 'moot', role: 'migrate' });
  const migratorUrl = process.env.DATABASE_URL;
  if (!migratorUrl) throw new Error('DATABASE_URL (the migrator role) is required');
  const adminUrl = process.env.MOOT_DB_ADMIN_URL || null;
  const runtimeUrls = Object.entries(process.env)
    .filter(([k, v]) => k.startsWith('MOOT_DB_RUNTIME_URL_') && !!v)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, v]) => v!);

  const runtime = runtimeUrls.map(loginFromUrl);

  if (adminUrl) {
    // The migrator's role name is only needed to provision it. Without an admin URL the migrator URL is used as
    // given, so a login name that is not a plain role name (some connection poolers qualify it) still works.
    const migrator = loginFromUrl(migratorUrl);
    const admin = createDb(adminUrl, { max: 1 });
    try {
      await provisionRoles(admin, { database: databaseFromUrl(migratorUrl), migrator, runtime });
    } finally {
      await admin.close();
    }
    logger.info('database roles provisioned', { migrator: migrator.user, runtime: runtime.map((r) => r.user) });
  }

  const db = createDb(migratorUrl, { max: 1 });
  try {
    const applied = await migrate(db);
    logger.info('migrations applied', { applied });
    await grantRuntimeAccess(
      db,
      runtime.map((r) => r.user)
    );
    if (runtime.length) logger.info('runtime row access granted', { runtime: runtime.map((r) => r.user) });
  } finally {
    await db.close();
  }
}

main().catch((err: unknown) => {
  // Never print a connection string: pg errors can quote them.
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(JSON.stringify({ level: 'error', msg: 'migration job failed', err: msg.replace(/postgres(ql)?:\/\/\S+/g, '[url]') }) + '\n');
  process.exit(1);
});
