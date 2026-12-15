import { serve } from '@hono/node-server';
import { createDb, migrate, waitForMigrations } from '@moot/db';
import { createLogger, loadConfig } from '@moot/shared';
import { buildApp, buildHealthApp, VERSION } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, { service: 'moot', role: config.role });
  const db = createDb(config.databaseUrl);

  if (config.migrateOnStart) {
    const applied = await migrate(db);
    if (applied.length) logger.info('migrations applied', { applied });
  } else {
    // The api role migrates; wait for it so a fresh deploy's dispatcher never runs on a missing schema.
    await waitForMigrations(db, { onWait: (pending) => logger.info('waiting for migrations', { pending: pending.length }) });
  }

  const { app, core, oauth, delivery } = buildApp({ db, config, logger });
  const runHttpApi = config.role === 'all' || config.role === 'api';
  const runDispatcher = config.role === 'all' || config.role === 'dispatcher';

  const server = serve({ fetch: runHttpApi ? app.fetch : buildHealthApp(db).fetch, port: config.port }, (info) => {
    logger.info('listening', { port: info.port, version: VERSION, api: runHttpApi, dispatcher: runDispatcher });
  });

  let maintenanceTimer: NodeJS.Timeout | undefined;
  if (runDispatcher) {
    delivery.dispatcher.start();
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
