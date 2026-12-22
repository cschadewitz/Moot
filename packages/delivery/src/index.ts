/**
 * @moot/delivery: MCP Events (events/list|subscribe|unsubscribe, callback verification, SSRF-safe fetch)
 * and the wake dispatcher (outbox, debounce, caps, retries, adapters, monitors).
 * See contracts/events-and-wake.md.
 */
import {
  createSecretBox,
  type AgentDirectory,
  type AuditLog,
  type Db,
  type EventsService,
  type Logger,
  type MootConfig,
  type Notifier,
  type SettingsService,
  type WakeDispatcher
} from '@moot/shared';
import { createWakeDispatcher } from './dispatcher.js';
import { createEventsService } from './events.js';
import { createSender } from './outbound.js';
import type { ResolvedAddress } from './safe-fetch.js';

export interface DeliveryDeps {
  db: Db;
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  agents: AgentDirectory;
  notifier: Notifier;
  settings: SettingsService;
  /** Test hook: replaces the SSRF-safe fetch. */
  fetchImpl?: typeof fetch;
}

export interface DeliveryModule {
  events: EventsService;
  dispatcher: WakeDispatcher;
}

/** Optional knobs, mainly for tests. Not part of the composition contract. */
export interface DeliveryOptions {
  /** Clock for TTLs, verification cache, rotation windows and the dispatcher loop (runOnce(now) overrides it). */
  now?: () => Date;
  /** Outbound timeout in ms (default 10 000). */
  timeoutMs?: number;
  /** DNS resolver used by the SSRF check (default node:dns). */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Per-agent dispatcher lease in ms (default 120 000). */
  leaseMs?: number;
  /** How long dispatcher.stop() waits for an in-flight pass before aborting its requests (default 5 000). */
  stopGraceMs?: number;
}

export function createDelivery(deps: DeliveryDeps, options: DeliveryOptions = {}): DeliveryModule {
  const now = options.now ?? (() => new Date());
  const box = createSecretBox(deps.config.encryptionKey);
  const send = createSender({
    config: deps.config,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.resolve ? { resolve: options.resolve } : {})
  });
  const events = createEventsService({
    db: deps.db,
    config: deps.config,
    logger: deps.logger,
    audit: deps.audit,
    agents: deps.agents,
    box,
    send,
    now,
    resolveHosts: !deps.fetchImpl,
    ...(options.resolve ? { resolve: options.resolve } : {})
  });
  const dispatcher = createWakeDispatcher({
    db: deps.db,
    config: deps.config,
    logger: deps.logger,
    audit: deps.audit,
    agents: deps.agents,
    notifier: deps.notifier,
    settings: deps.settings,
    box,
    send,
    now,
    ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {})
  });
  return { events, dispatcher };
}

export {
  safeFetch,
  createSafeFetch,
  checkCallbackUrl,
  resolveCallbackHost,
  isBlockedAddress,
  isSafeFetchError,
  SafeFetchError,
  MAX_CALLBACK_URL_LENGTH,
  DEFAULT_MAX_RESPONSE_BYTES,
  type SafeFetchOptions,
  type SafeFetchInit,
  type SafeFetchReason,
  type ResolvedAddress,
  type UrlPolicy
} from './safe-fetch.js';
export { MESSAGE_CREATED_DESCRIPTOR, subscriptionId, grantedTtlMs, type VerificationFailureReason } from './events.js';
export { claudeFireText, eventBody, slackNudgeBody, webhookBody, WEBHOOK_HINT, type WakeItem } from './adapters.js';
export { BACKOFF_MS, MAX_ATTEMPTS, classify, parseRetryAfter, type Verdict } from './retry.js';
export { CLAUDE_FIRE_HEADERS } from './dispatcher.js';
export { DELIVERY_VERSION, USER_AGENT, MESSAGE_CREATED_EVENT } from './constants.js';
