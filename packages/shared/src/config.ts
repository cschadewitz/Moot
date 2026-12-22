import type { LogLevel } from './logger.js';

/**
 * Runtime configuration, read from environment variables. See contracts/config.md
 * for the full table. Every component receives the same MootConfig object.
 */
export type ProcessRole = 'all' | 'api' | 'dispatcher';

export interface MootConfig {
  /** postgres:// connection string. */
  databaseUrl: string;
  /** Public origin, no trailing slash, e.g. https://moot.example.com. Used for OAuth issuer and resource URLs. */
  publicBaseUrl: string;
  port: number;
  role: ProcessRole;
  logLevel: LogLevel;
  /** base64 of 32 bytes; key for SecretBox. */
  encryptionKey: string;
  /** Bearer for /admin/v1/*. Admin API is disabled when unset. */
  adminToken: string | null;
  /** Owner password for the OAuth authorize page. */
  ownerSecret: string | null;
  /** HMAC key for owner session cookies and CSRF tokens. */
  sessionSecret: string;
  /** Salt for audit_log.ip_hash. */
  ipHashSalt: string;
  /** Optional GitHub sign-in for the authorize page (design Q14). */
  github: { clientId: string; clientSecret: string; allowedLogin: string } | null;
  /** Agent id that receives owner notifications (design Q10). null = log only. */
  notifyAgentId: string | null;
  /** Retention (design Q11). */
  retention: { bodyDays: number; auditDays: number };
  /**
   * Proxy hops to trust in X-Forwarded-For, or false. MOOT_TRUST_PROXY=true means 1 hop unless
   * MOOT_PROXY_HOPS says otherwise (2 behind Front Door + Container Apps). Pass straight to resolveClientIp.
   */
  trustProxy: false | number;
  /**
   * Azure Front Door profile ID (its X-Azure-FDID header value). When set, the api answers 403 to every request
   * except /healthz and /readyz that does not carry this exact header, so only traffic through that profile is
   * served. Pair it with an origin IP restriction (infra/terraform does both).
   */
  frontDoorId: string | null;
  /** Dev only: allow callbacks/wake URLs that resolve to private addresses. */
  allowPrivateCallbacks: boolean;
  /** Dev only: allow http:// callback and wake URLs. */
  allowHttpCallbacks: boolean;
  /** Run SQL migrations on startup. */
  migrateOnStart: boolean;
  /** Dispatcher poll interval (ms). */
  dispatcherIntervalMs: number;
  /** Seconds after a successful wake with no read before alerting the owner. */
  wakeNoReadAlertSeconds: number;
  /** Source commit of this build (MOOT_BUILD_COMMIT, set by the image), reported at GET /. null when unknown. */
  buildCommit: string | null;
  /**
   * Name of the deployed revision (MOOT_REVISION, else CONTAINER_APP_REVISION, which Azure Container Apps sets),
   * reported by /readyz so a deployment can tell exactly which revision answered. null when unknown.
   */
  revision: string | null;
}

function req(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (v === undefined || v === '') throw new Error(`Missing required environment variable ${name}`);
  return v;
}
function opt(env: NodeJS.ProcessEnv, name: string): string | null {
  const v = env[name];
  return v === undefined || v === '' ? null : v;
}
function bool(env: NodeJS.ProcessEnv, name: string, dflt: boolean): boolean {
  const v = env[name];
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}
function int(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
  const v = env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function randomSecret(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function buildCommit(env: NodeJS.ProcessEnv): string | null {
  const v = opt(env, 'MOOT_BUILD_COMMIT');
  return v !== null && /^[0-9a-f]{7,40}$/i.test(v) ? v.toLowerCase() : null;
}

function revision(env: NodeJS.ProcessEnv): string | null {
  const v = opt(env, 'MOOT_REVISION') ?? opt(env, 'CONTAINER_APP_REVISION');
  return v !== null && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v) ? v : null;
}

function frontDoorId(env: NodeJS.ProcessEnv): string | null {
  const v = opt(env, 'MOOT_FRONT_DOOR_ID');
  if (v === null) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw new Error('MOOT_FRONT_DOOR_ID must be a GUID');
  return v.toLowerCase();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MootConfig {
  const role = (env.MOOT_ROLE ?? 'all') as ProcessRole;
  if (!['all', 'api', 'dispatcher'].includes(role)) throw new Error('MOOT_ROLE must be all, api or dispatcher');
  const ghId = opt(env, 'MOOT_GITHUB_CLIENT_ID');
  const ghSecret = opt(env, 'MOOT_GITHUB_CLIENT_SECRET');
  const ghLogin = opt(env, 'MOOT_OWNER_GITHUB_LOGIN');
  const publicBaseUrl = req(env, 'PUBLIC_BASE_URL').replace(/\/+$/, '');
  // The session secret signs owner sign-in cookies, which only the api serves. A dispatcher-only process may run
  // without it (least privilege); it then gets a random per-process value that nothing outside it ever sees.
  const sessionSecret = role === 'dispatcher' ? (opt(env, 'MOOT_SESSION_SECRET') ?? randomSecret()) : req(env, 'MOOT_SESSION_SECRET');
  return {
    databaseUrl: req(env, 'DATABASE_URL'),
    publicBaseUrl,
    port: int(env, 'PORT', 8080),
    role,
    logLevel: (env.MOOT_LOG_LEVEL ?? 'info') as LogLevel,
    encryptionKey: req(env, 'MOOT_ENCRYPTION_KEY'),
    adminToken: opt(env, 'MOOT_ADMIN_TOKEN'),
    ownerSecret: opt(env, 'MOOT_OWNER_SECRET'),
    sessionSecret,
    ipHashSalt: opt(env, 'MOOT_IP_HASH_SALT') ?? sessionSecret,
    github: ghId && ghSecret && ghLogin ? { clientId: ghId, clientSecret: ghSecret, allowedLogin: ghLogin } : null,
    notifyAgentId: opt(env, 'MOOT_NOTIFY_AGENT'),
    retention: { bodyDays: int(env, 'MOOT_RETENTION_BODY_DAYS', 30), auditDays: int(env, 'MOOT_RETENTION_AUDIT_DAYS', 180) },
    trustProxy: bool(env, 'MOOT_TRUST_PROXY', false) ? Math.max(1, int(env, 'MOOT_PROXY_HOPS', 1)) : false,
    frontDoorId: frontDoorId(env),
    allowPrivateCallbacks: bool(env, 'MOOT_ALLOW_PRIVATE_CALLBACKS', false),
    allowHttpCallbacks: bool(env, 'MOOT_ALLOW_HTTP_CALLBACKS', false),
    migrateOnStart: bool(env, 'MOOT_MIGRATE_ON_START', true),
    dispatcherIntervalMs: int(env, 'MOOT_DISPATCHER_INTERVAL_MS', 2000),
    wakeNoReadAlertSeconds: int(env, 'MOOT_WAKE_NO_READ_ALERT_SECONDS', 7200),
    buildCommit: buildCommit(env),
    revision: revision(env)
  };
}

/** Config for unit tests. Override fields as needed. */
export function testConfig(overrides: Partial<MootConfig> = {}): MootConfig {
  return {
    databaseUrl: process.env.MOOT_TEST_DATABASE_URL ?? 'postgres://moot:moot@127.0.0.1:5432/moot',
    publicBaseUrl: 'http://localhost:8080',
    port: 8080,
    role: 'all',
    logLevel: 'error',
    encryptionKey: Buffer.alloc(32, 7).toString('base64'),
    adminToken: 'test-admin-token',
    ownerSecret: 'test-owner-secret',
    sessionSecret: 'test-session-secret',
    ipHashSalt: 'test-salt',
    github: null,
    notifyAgentId: null,
    retention: { bodyDays: 30, auditDays: 180 },
    trustProxy: false,
    frontDoorId: null,
    allowPrivateCallbacks: true,
    allowHttpCallbacks: true,
    migrateOnStart: true,
    dispatcherIntervalMs: 200,
    wakeNoReadAlertSeconds: 7200,
    buildCommit: null,
    revision: null,
    ...overrides
  };
}
