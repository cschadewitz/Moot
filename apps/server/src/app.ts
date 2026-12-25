import { Hono } from 'hono';
import { createAdminUi } from '@moot/admin-ui';
import { createApi } from '@moot/api';
import { createCore, type Core } from '@moot/core';
import { createDelivery, type DeliveryModule } from '@moot/delivery';
import { createIngest } from '@moot/ingest';
import { createOAuth, type OAuthModule } from '@moot/oauth';
import type { Db, Logger, MootConfig } from '@moot/shared';

export const VERSION = '0.1.0';

/** Target of the dispatcher.started audit row: <version>[+<commit>][@<revision>]. */
export function dispatcherStartTarget(version: string, config: Pick<MootConfig, 'buildCommit' | 'revision'>): string {
  return `${version}${config.buildCommit ? `+${config.buildCommit}` : ''}${config.revision ? `@${config.revision}` : ''}`;
}

export interface MootApp {
  app: Hono;
  core: Core;
  oauth: OAuthModule;
  delivery: DeliveryModule;
}

/**
 * Wire every component into one Hono app (composition contract: contracts/README.md).
 * fetchImpl replaces the node:http(s) transports of delivery (wakes, event callbacks) and oauth (CIMD documents,
 * GitHub sign-in); the static URL checks still run. Node leaves it unset; the Workers entry passes global fetch.
 */
export function buildApp(deps: { db: Db; config: MootConfig; logger: Logger; fetchImpl?: typeof fetch }): MootApp {
  const { db, config, logger } = deps;
  const core = createCore({ db, config, logger: logger.child({ component: 'core' }) });
  const oauth = createOAuth({
    db,
    config,
    logger: logger.child({ component: 'oauth' }),
    audit: core.audit,
    agents: core.agents,
    settings: core.settings,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
  });
  const delivery = createDelivery({
    db,
    config,
    logger: logger.child({ component: 'delivery' }),
    audit: core.audit,
    agents: core.agents,
    notifier: core.notifier,
    settings: core.settings,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
  });
  const ingest = createIngest({
    db,
    config,
    logger: logger.child({ component: 'ingest' }),
    audit: core.audit,
    agents: core.agents,
    messages: core.messages
  });
  const api = createApi({
    config,
    logger: logger.child({ component: 'api' }),
    audit: core.audit,
    messages: core.messages,
    approvals: core.approvals,
    identity: core.identity,
    signing: core.signing,
    events: delivery.events,
    verifiers: [core.staticTokens, oauth.tokens],
    admin: { core: core.admin, oauth: oauth.clients, ingest: ingest.sources, settings: core.settings, stats: core.stats, health: core.health, keys: core.keys }
  });
  const adminUi = createAdminUi({
    config,
    logger: logger.child({ component: 'admin-ui' }),
    owner: oauth.owner,
    core: core.admin,
    oauth: oauth.clients,
    settings: core.settings,
    stats: core.stats,
    health: core.health,
    approvals: core.approvalAdmin,
    keys: core.keys
  });

  const app = new Hono();
  if (config.frontDoorId) {
    // Behind Azure Front Door: serve only requests that came through our own profile. The platform's probes
    // call /healthz and /readyz directly.
    const expected = config.frontDoorId;
    app.use('*', async (c, next) => {
      if (c.req.path === '/healthz' || c.req.path === '/readyz') return next();
      if ((c.req.header('x-azure-fdid') ?? '').trim().toLowerCase() !== expected) {
        return c.json({ error: { code: 'forbidden', message: 'Forbidden' } }, 403);
      }
      return next();
    });
  }
  const commit = config.buildCommit ? { commit: config.buildCommit } : {};
  const build = { ...commit, ...(config.revision ? { revision: config.revision } : {}) };
  app.get('/', (c) => c.json({ name: 'moot', version: VERSION, ...commit, mcp: `${config.publicBaseUrl}/mcp` }));
  app.get('/healthz', (c) => c.json({ ok: true }));
  // The commit and revision let a deployment check that the revision answering is the new one, not the
  // previous revision that keeps serving until the new one is ready.
  app.get('/readyz', async (c) => {
    try {
      await db.query('SELECT 1');
      return c.json({ ok: true, ...build });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  app.route('/', oauth.routes);
  app.route('/', api.routes);
  app.route('/', adminUi.routes);
  app.route('/', ingest.routes);
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Not found' } }, 404));
  app.onError((err, c) => {
    logger.error('unhandled error', { err: err instanceof Error ? err.message : String(err), path: c.req.path });
    return c.json({ error: { code: 'internal', message: 'Internal error' } }, 500);
  });
  return { app, core, oauth, delivery };
}

/** Health-only app for the dispatcher role. */
export function buildHealthApp(db: Db, buildCommit: string | null = null, revision: string | null = null): Hono {
  const app = new Hono();
  const build = { ...(buildCommit ? { commit: buildCommit } : {}), ...(revision ? { revision } : {}) };
  app.get('/healthz', (c) => c.json({ ok: true, role: 'dispatcher', ...build }));
  app.get('/readyz', async (c) => {
    try {
      await db.query('SELECT 1');
      return c.json({ ok: true, ...build });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  return app;
}
