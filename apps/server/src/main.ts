import { serve } from '@hono/node-server';
import { createDb, migrate, waitForMigrations } from '@moot/db';
import { createLogger, loadConfig } from '@moot/shared';
import { buildApp, buildHealthApp, dispatcherStartTarget, VERSION } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, { service: 'moot', role: config.role });
  const db = createDb(config.databaseUrl);
  const runHttpApi = config.role === 'all' || config.role === 'api';
  const runDispatcher = config.role === 'all' || config.role === 'dispatcher';

  // Listen at once, so liveness probes pass while the schema is not ready yet: /healthz answers 200, everything
  // else (including /readyz) 503 until migrations are in place. Then the full app takes over.
  let handler: (req: Request) => Response | Promise<Response> = (req) =>
    new URL(req.url).pathname === '/healthz'
      ? Response.json({ ok: true, starting: true })
      : Response.json({ error: { code: 'starting', message: 'Waiting for database migrations' } }, { status: 503 });
  const server = serve({ fetch: (req) => handler(req), port: config.port }, (info) => {
    logger.info('listening', { port: info.port, version: VERSION, commit: config.buildCommit, revision: config.revision, api: runHttpApi, dispatcher: runDispatcher });
  });

  if (config.migrateOnStart) {
    const applied = await migrate(db);
    if (applied.length) logger.info('migrations applied', { applied });
  } else {
    // Another process applies migrations (the migration job, or the api role in older setups); wait for it so
    // this process never runs on a missing or older schema. Unreachable databases are retried the same way.
    await waitForMigrations(db, { onWait: (pending) => logger.info('waiting for migrations', { pending: pending.length }) });
  }

  const { app, core, oauth, delivery } = buildApp({ db, config, logger });
  const ready = runHttpApi ? app : buildHealthApp(db, config.buildCommit, config.revision);
  handler = (req) => ready.fetch(req);
  logger.info('ready', { version: VERSION, commit: config.buildCommit, revision: config.revision, api: runHttpApi, dispatcher: runDispatcher });

  let maintenanceTimer: NodeJS.Timeout | undefined;
  if (runDispatcher) {
    delivery.dispatcher.start();
    // One audit row per dispatcher start, as a smoke signal a deployment can check through the admin API:
    // the new dispatcher reached the database with its own role and is running this build and revision.
    core.audit
      .record({ agentId: null, action: 'dispatcher.started', target: dispatcherStartTarget(VERSION, config), ok: true })
      .catch((err: unknown) => logger.error('could not record dispatcher start', { err: String(err) }));
    let lastOAuthCleanup = 0;
    const tick = (): void => {
      core.maintenance.runOnce().catch((err: unknown) => logger.error('maintenance failed', { err: String(err) }));
      if (Date.now() - lastOAuthCleanup > 3_600_000) {
        lastOAuthCleanup = Date.now();
        oauth.cleanup().catch((err: unknown) => logger.error('oauth cleanup failed', { err: String(err) }));
      }
    };
    tick();
    maintenanceTimer = setInterval(tick, 60_000);
  }

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (runDispatcher) await delivery.dispatcher.stop();
    await db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  process.stderr.write(JSON.stringify({ level: 'error', msg: 'fatal', err: err instanceof Error ? err.stack : String(err) }) + '\n');
  process.exit(1);
});
