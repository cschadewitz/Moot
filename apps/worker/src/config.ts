/**
 * MootConfig from Worker bindings instead of process.env.
 *
 * Plain-text vars and secrets use the same names as the Node environment variables (contracts/config.md), so
 * loadConfig from @moot/shared does the parsing and validation. Differences on Workers:
 * - DATABASE_URL defaults to the Hyperdrive binding's connection string (set DATABASE_URL only to bypass Hyperdrive).
 * - MOOT_ROLE, PORT and MOOT_DISPATCHER_INTERVAL_MS have no effect: one Worker serves HTTP and a cron trigger runs
 *   the dispatcher.
 * - Leave MOOT_TRUST_PROXY unset: the client IP comes from Cloudflare's CF-Connecting-IP header (see worker.ts).
 *
 * Worker-only vars:
 * - MOOT_DISPATCH_AFTER_POST (default true): after a request that posted a message, run one dispatcher pass in
 *   ctx.waitUntil so wakes leave within seconds instead of at the next cron minute.
 */
import { loadConfig, type MootConfig } from '@moot/shared';
import type { WorkerEnv } from './types.js';

export interface WorkerSettings {
  config: MootConfig;
  /** Connection string the Db uses (Hyperdrive's unless DATABASE_URL is set). */
  databaseUrl: string;
  dispatchAfterPost: boolean;
}

/** The string-valued bindings (vars and secrets); other bindings (Hyperdrive, KV, ...) are skipped. */
export function stringBindings(env: WorkerEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

function flag(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export function loadWorkerSettings(env: WorkerEnv): WorkerSettings {
  const vars = stringBindings(env);
  const databaseUrl = vars.DATABASE_URL || env.HYPERDRIVE?.connectionString;
  if (!databaseUrl) throw new Error('Missing database: bind Hyperdrive as HYPERDRIVE (or set DATABASE_URL)');
  const config = loadConfig({ ...vars, DATABASE_URL: databaseUrl, MOOT_ROLE: 'all' });
  return { config, databaseUrl, dispatchAfterPost: flag(vars.MOOT_DISPATCH_AFTER_POST, true) };
}
