import type { Hono } from 'hono';
import type { AgentDirectory, AuditLog, Db, Logger, MootConfig, OAuthClientAdmin, OwnerAuth, SettingsService, TokenVerifier } from '@moot/shared';
import { createOAuthClientAdmin } from './admin.js';
import { ClientResolver } from './clients.js';
import { createOwnerAuth, createPasswordCheck } from './owner.js';
import { createRoutes } from './routes.js';
import { SessionManager } from './session.js';
import { OAuthStore, type CleanupResult } from './store.js';
import { bestEffortAudit, LIFETIME, type Clock } from './util.js';
import { createOAuthTokenVerifier } from './verifier.js';

export interface OAuthDeps {
  db: Db;
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  agents: AgentDirectory;
  settings: Pick<SettingsService, 'get'>;
  /** Test hook: replaces the transport for CIMD document fetches and GitHub sign-in calls (URL/address checks still apply). */
  fetchImpl?: typeof fetch;
  /** Test hook: injectable clock for expiries, lockouts and rate limits. */
  clock?: () => Date;
}

export interface OAuthModule {
  routes: Hono;
  tokens: TokenVerifier;
  clients: OAuthClientAdmin;
  /** Owner sign-in for the admin page. */
  owner: OwnerAuth;
  /**
   * Delete unbound clients that never completed an authorization (after 24 h), codes a day past expiry,
   * expired tokens, and stale rate-limit rows. Also runs opportunistically (at most hourly) on registration;
   * the dispatcher's maintenance loop may call it too.
   */
  cleanup(now?: Date): Promise<CleanupResult>;
}

export type { CleanupResult } from './store.js';

export function createOAuth(deps: OAuthDeps): OAuthModule {
  const clock: Clock = deps.clock ?? (() => new Date());
  const logger = deps.logger;
  const store = new OAuthStore(deps.db);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const resolver = new ClientResolver(store, {
    allowPrivate: deps.config.allowPrivateCallbacks,
    fetchImpl: deps.fetchImpl,
    logger,
    clock
  });
  const sessions = new SessionManager(deps.config.sessionSecret, deps.config.publicBaseUrl);
  const checkPassword = createPasswordCheck({ config: deps.config, store, audit: bestEffortAudit(deps.audit, logger), clock });

  const cleanup = (now: Date = clock()): Promise<CleanupResult> => store.cleanup(now, LIFETIME.unboundClientSeconds);
  let lastCleanup = -Infinity;
  const maybeCleanup = async (now: Date): Promise<void> => {
    if (now.getTime() - lastCleanup < 3600_000) return;
    lastCleanup = now.getTime();
    try {
      await cleanup(now);
    } catch (e) {
      logger.warn('oauth cleanup failed', { err: e instanceof Error ? e.message : String(e) });
    }
  };

  const routes = createRoutes({
    config: deps.config,
    logger,
    audit: deps.audit,
    agents: deps.agents,
    settings: deps.settings,
    store,
    resolver,
    sessions,
    checkPassword,
    clock,
    fetchImpl,
    maybeCleanup
  });
  return {
    routes,
    tokens: createOAuthTokenVerifier({ store, agents: deps.agents, logger, clock }),
    clients: createOAuthClientAdmin({ store, agents: deps.agents, audit: deps.audit, clock }),
    owner: createOwnerAuth({ config: deps.config, sessions, checkPassword, clock }),
    cleanup
  };
}
