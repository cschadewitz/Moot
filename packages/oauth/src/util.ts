import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { ALL_SCOPES, resolveClientIp, type Agent, type AuditEntry, type AuditLog, type Logger, type MootConfig, type Scope } from '@moot/shared';

/** Lifetimes from contracts/auth.md. Refresh tokens last connection_idle_days (contracts/settings.md). */
export const LIFETIME = {
  accessTokenSeconds: 3600,
  codeSeconds: 600,
  sessionSeconds: 900,
  githubStateSeconds: 600,
  adminSessionSeconds: 12 * 3600,
  cimdCacheSeconds: 3600,
  unboundClientSeconds: 24 * 3600
} as const;

export const LIMITS = {
  /** DCR registrations per IP per hour. */
  registrationsPerHour: 20,
  /** Owner-secret failures per IP per window before lockout. */
  loginFailures: 5,
  loginWindowSeconds: 15 * 60,
  lockoutSeconds: 15 * 60,
  /** Max form / JSON body accepted by the OAuth endpoints. */
  maxBodyBytes: 64 * 1024,
  maxRedirectUris: 10,
  maxUriLength: 2000,
  maxClientNameChars: 200,
  maxStateChars: 2048,
  /** CIMD fetch. */
  cimdTimeoutMs: 5000,
  cimdMaxBytes: 64 * 1024,
  /** CIMD document fetches per IP per hour (unauthenticated callers can trigger them). */
  cimdFetchesPerHour: 30,
  /** GitHub sign-in calls. */
  githubTimeoutMs: 10000
} as const;

/** `offline_access` is advertised (OpenAI's guide) and accepted, but refresh tokens are always issued anyway. */
export const OFFLINE_ACCESS = 'offline_access';

export type Clock = () => Date;

export const addSeconds = (d: Date, s: number): Date => new Date(d.getTime() + s * 1000);

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}

export function isMootScope(s: string): s is Scope {
  return (ALL_SCOPES as readonly string[]).includes(s);
}

/** A `scope` request parameter (RFC 6749 section 3.3), parsed strictly. */
export type ScopeRequest =
  /** Absent or blank: the server applies its default. */
  | { kind: 'omitted' }
  /** Moot scopes named, in canonical order. Empty when only offline_access was named. */
  | { kind: 'ok'; scopes: Scope[]; offlineAccess: boolean }
  /** At least one name is neither a Moot scope nor offline_access: the whole request is invalid_scope. */
  | { kind: 'invalid'; unknown: string[] };

export function parseScopeParam(raw: string | null | undefined): ScopeRequest {
  if (raw === null || raw === undefined || raw.trim() === '') return { kind: 'omitted' };
  const parts = [...new Set(raw.split(' ').filter((p) => p.length > 0))];
  const unknown = parts.filter((p) => p !== OFFLINE_ACCESS && !isMootScope(p));
  if (unknown.length > 0) return { kind: 'invalid', unknown: unknown.slice(0, 5).map((u) => u.slice(0, 64)) };
  return { kind: 'ok', scopes: ALL_SCOPES.filter((s) => parts.includes(s)), offlineAccess: parts.includes(OFFLINE_ACCESS) };
}

/**
 * Space-separated scope string -> Moot scopes in canonical order, other values ignored. Only for a client's
 * registered `scope` metadata, which may also list scopes Moot does not use. Request parameters go through
 * parseScopeParam, which rejects unknown names.
 */
export function parseScopes(raw: string | null | undefined): Scope[] {
  if (!raw) return [];
  const parts = new Set(raw.split(' ').filter((p) => p.length > 0));
  return ALL_SCOPES.filter((s) => parts.has(s));
}

/** Intersection in canonical order. */
export function intersectScopes(a: readonly Scope[], b: readonly Scope[]): Scope[] {
  return ALL_SCOPES.filter((s) => a.includes(s) && b.includes(s));
}

/** Scopes an agent allows: moot:write is removed when can_write = false. */
export function agentAllowedScopes(agent: Pick<Agent, 'canWrite'>): Scope[] {
  return agent.canWrite ? [...ALL_SCOPES] : ALL_SCOPES.filter((s) => s !== 'moot:write');
}

/** Agents an OAuth client may be bound to: active, kind agent or service, never the system agent. */
export function isBindableAgent(agent: Agent | null): agent is Agent {
  return !!agent && agent.status === 'active' && (agent.kind === 'agent' || agent.kind === 'service') && agent.id !== 'moot';
}

/** Records audit entries; a failing audit log is logged and never fails the request. */
export function bestEffortAudit(log: AuditLog, logger: Logger): (e: AuditEntry) => Promise<void> {
  return async (e) => {
    try {
      await log.record(e);
    } catch (err) {
      logger.warn('audit failed', { action: e.action, err: err instanceof Error ? err.message : String(err) });
    }
  };
}

/** Client IP for rate limiting and audit (raw; the audit log hashes it, throttle keys are hashed here). */
export function clientIp(c: Context, config: MootConfig): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const remote = env?.incoming?.socket?.remoteAddress ?? null;
  return resolveClientIp({ get: (n: string) => c.req.header(n) }, remote, config.trustProxy);
}

/** Read a request body as text, refusing anything over the limit. Returns null when too large. */
export async function readBodyLimited(req: Request, maxBytes: number): Promise<string | null> {
  const len = req.headers.get('content-length');
  if (len !== null && Number(len) > maxBytes) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** True if the issuer is a local http origin (owner cookies then omit Secure). */
export function isLocalHttpIssuer(issuer: string): boolean {
  try {
    const u = new URL(issuer);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/** Redirect URI rules for DCR and CIMD: https://, or http://localhost / http://127.0.0.1 on any port. No fragment, no userinfo. */
export function isAllowedRedirectUri(s: unknown): s is string {
  if (typeof s !== 'string' || s.length === 0 || s.length > LIMITS.maxUriLength) return false;
  if (s.includes('#')) return false;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return u.hostname.length > 0;
  if (u.protocol === 'http:') return u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  return false;
}

export function toIso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return new Date(v as string | Date).toISOString();
}
