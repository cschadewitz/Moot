/**
 * Moot as a Cloudflare Worker: the same composition as apps/server (buildApp), adapted to the Workers model.
 *
 * - fetch: the Hono app (MCP, REST, admin, OAuth, ingest, health). The app is composed lazily once per isolate,
 *   so in-memory limiters (per-IP auth failures, OAuth rate limits) live as long as the isolate, while database
 *   connections never outlive a request (see db.ts).
 * - scheduled (cron, every minute): one wake dispatcher pass, the maintenance pass (retention purge at most daily,
 *   pending alerts), and OAuth cleanup in the first minute of each hour.
 * - After a request that posted a message (REST, MCP post_message, ingest), one dispatcher pass runs in
 *   ctx.waitUntil so wakes do not wait for the next cron minute. Leases in the dispatcher make concurrent passes safe.
 * - Migrations are bundled (moot:migrations) and applied once per isolate before the first request is served, with
 *   the same advisory-locked runner as @moot/db. MOOT_MIGRATE_ON_START=false only checks that none are pending.
 * - Client IP: Cloudflare's CF-Connecting-IP header, handed to the app as the socket's remote address (the shape
 *   @hono/node-server gives), so audit IP hashes and the per-IP limiter see the real client.
 * - Outbound HTTP (wakes, MCP Events callbacks, CIMD documents, GitHub sign-in) uses the Workers fetch. The static
 *   URL checks (scheme, credentials, length, IP-literal ranges) still run; the pinned-DNS check of the Node build
 *   does not, because Workers cannot pin a connection to a resolved address. Cloudflare's network does not route
 *   Worker subrequests to private address space.
 */
import type { Migration } from '@moot/db';
import { migrateFrom, pendingFrom } from '@moot/db';
// @moot/server's package entry is its Node main (it starts a server); app.js is the side-effect-free composition.
import { buildApp, type MootApp } from '@moot/server/dist/app.js';
import { consoleSink, createLogger, type Db, type Logger } from '@moot/shared';
import { loadWorkerSettings, type WorkerSettings } from './config.js';
import { createWorkerDb } from './db.js';
import { errMessage, jsonError, mayPostMessage } from './requests.js';
import type { ExecutionContext, ScheduledController, WorkerEnv, WorkerHandlers } from './types.js';

export interface WorkerOptions {
  /** SQL migrations to apply (the bundle passes packages/db/migrations). */
  migrations: readonly Migration[];
  /** Outbound transport (default: the global fetch). */
  fetchImpl?: typeof fetch;
}

interface State extends MootApp {
  db: Db;
  logger: Logger;
  settings: WorkerSettings;
}

export function createWorker(opts: WorkerOptions): WorkerHandlers {
  let state: State | null = null;
  let schemaReady = false;
  const migrationNames = opts.migrations.map((m) => m.name);
  // Wrapped: workerd rejects fetch called with a `this` other than the global scope ("Illegal invocation").
  const fetchImpl: typeof fetch = opts.fetchImpl ?? ((input, init) => fetch(input, init));

  /** Compose once per isolate. Does no I/O, so a failed attempt (bad config) is simply retried next time. */
  function getState(env: WorkerEnv): State {
    if (state) return state;
    const settings = loadWorkerSettings(env);
    const logger = createLogger(settings.config.logLevel, { service: 'moot', runtime: 'workers' }, consoleSink);
    const db = createWorkerDb(settings.databaseUrl);
    const app = buildApp({ db, config: settings.config, logger, fetchImpl });
    state = { ...app, db, logger, settings };
    return state;
  }

  /**
   * Apply bundled migrations once per isolate. Concurrent first requests may both run this; the runner is
   * advisory-locked and idempotent, and no promise is shared between requests (Workers forbids cross-request I/O).
   */
  async function ensureSchema(s: State): Promise<void> {
    if (schemaReady) return;
    const pending = await pendingFrom(s.db, migrationNames);
    if (pending.length > 0) {
      if (!s.settings.config.migrateOnStart) {
        throw new Error(`migrations not applied: ${pending.join(', ')} (MOOT_MIGRATE_ON_START=false)`);
      }
      const applied = await migrateFrom(s.db, opts.migrations);
      if (applied.length) s.logger.info('migrations applied', { applied });
    }
    schemaReady = true;
  }

  function configError(e: unknown): void {
    // No logger yet (the log level is part of the config). The message names a variable, never a value.
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'configuration error', err: errMessage(e), service: 'moot' }));
  }

  return {
    async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
      let s: State;
      try {
        s = getState(env);
      } catch (e) {
        configError(e);
        return jsonError(500, 'internal', 'Server is not configured');
      }
      if (new URL(request.url).pathname !== '/healthz') {
        try {
          await ensureSchema(s);
        } catch (e) {
          s.logger.error('database not ready', { err: errMessage(e) });
          return jsonError(503, 'unavailable', 'Database is not ready');
        }
      }
      const posted = s.settings.dispatchAfterPost && (await mayPostMessage(request));
      // CF-Connecting-IP is set by Cloudflare's edge (a client-sent value is overwritten), so it is the client IP.
      const incoming = { socket: { remoteAddress: request.headers.get('cf-connecting-ip') } };
      const res = await s.app.fetch(request, { ...env, incoming }, ctx);
      if (posted && res.status >= 200 && res.status < 300) {
        ctx.waitUntil(
          s.delivery.dispatcher.runOnce().then(
            (stats) => s.logger.debug('dispatcher pass after post', { ...stats }),
            (e: unknown) => s.logger.error('dispatcher pass after post failed', { err: errMessage(e) })
          )
        );
      }
      return res;
    },

    async scheduled(controller: ScheduledController, env: WorkerEnv): Promise<void> {
      let s: State;
      try {
        s = getState(env);
      } catch (e) {
        configError(e);
        throw e;
      }
      await ensureSchema(s);
      const failed: string[] = [];
      const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await fn();
        } catch (e) {
          failed.push(name);
          s.logger.error('cron step failed', { step: name, err: errMessage(e) });
          return undefined;
        }
      };
      const stats = await step('wake_dispatcher', () => s.delivery.dispatcher.runOnce());
      await step('maintenance', () => s.core.maintenance.runOnce());
      // Hourly, like the Node dispatcher; keyed on the schedule so it holds across isolates.
      const scheduled = new Date(controller.scheduledTime ?? Date.now());
      if (scheduled.getUTCMinutes() === 0) await step('oauth_cleanup', () => s.oauth.cleanup());
      s.logger.debug('cron pass', { cron: controller.cron, ...(stats ?? {}) });
      if (failed.length) throw new Error(`cron steps failed: ${failed.join(', ')}`);
    }
  };
}
