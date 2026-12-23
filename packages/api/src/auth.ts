/**
 * Bearer authentication for /mcp and /v1/*, admin-token authentication for /admin/v1/*
 * (contracts/http-api.md "Authentication", contracts/auth.md).
 */
import {
  AGENT_ID_RE,
  MootError,
  safeEqual,
  TOKEN_PREFIX,
  type AuditEntry,
  type AuditLog,
  type Channel,
  type Logger,
  type MootConfig,
  type Principal,
  type Scope,
  type TokenVerifier
} from '@moot/shared';
import { errorLogFields, INTERNAL_ERROR, jsonResponse, mootErrorResponse } from './http.js';
import type { AuthFailureLimiter } from './limiter.js';

export type AuthChannel = 'mcp' | 'rest' | 'admin';

export interface AuthDeps {
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  verifiers: TokenVerifier[];
  limiter: AuthFailureLimiter;
}

/** Tokens are ~51 characters; anything far longer is rejected without calling a verifier. */
const MAX_TOKEN_CHARS = 1024;

export const UNAUTHORIZED_BODY = { error: { code: 'unauthorized', message: 'Missing or invalid credentials' } } as const;

/** RFC 9728 protected resource metadata URL for the MCP endpoint, or for one agent's own address of it. */
export function resourceMetadataUrl(config: MootConfig, agentId?: string): string {
  const query = agentId !== undefined && AGENT_ID_RE.test(agentId) ? `?agent=${agentId}` : '';
  return `${config.publicBaseUrl}/.well-known/oauth-protected-resource/mcp${query}`;
}

function stripBearer(value: string): string {
  const v = value.trim();
  const m = /^bearer\s+(.*)$/i.exec(v);
  return (m ? m[1]! : v).trim();
}

/**
 * Raw token from `Authorization: Bearer <token>`, else `x-api-key`, else `x-auth-token`
 * (Claude static-header connectors allow only these names). A "Bearer " prefix in the
 * fallback headers is tolerated.
 */
export function extractToken(headers: Headers): string | null {
  const authz = headers.get('authorization');
  if (authz) {
    const m = /^bearer\s+(\S+)\s*$/i.exec(authz.trim());
    if (m) return m[1]!;
  }
  for (const name of ['x-api-key', 'x-auth-token']) {
    const v = headers.get(name);
    if (v) {
      const t = stripBearer(v);
      if (t && !/\s/.test(t)) return t;
    }
  }
  return null;
}

/** Audit target for a failed token: the prefix shape only, never token material. */
export function tokenShape(token: string | null): string {
  if (!token) return 'none';
  for (const prefix of Object.values(TOKEN_PREFIX)) if (token.startsWith(prefix)) return prefix;
  return 'other';
}

export function hasScope(principal: Principal, scope: Scope): boolean {
  return principal.scopes.includes(scope);
}

/**
 * Write tools/endpoints called by an agent with can_write = false. Such an agent can never gain moot:write,
 * so it gets this error instead of an insufficient_scope step-up challenge.
 */
export function readOnlyAgentError(principal: Principal): MootError {
  return new MootError(
    'read_only_agent',
    `Agent ${principal.agentId} is read-only: it cannot post or ack. Track progress with read_messages since_seq instead.`
  );
}

export function unauthorizedResponse(config: MootConfig, channel: AuthChannel, agentId?: string): Response {
  const challenge =
    channel === 'mcp'
      ? `Bearer resource_metadata="${resourceMetadataUrl(config, agentId)}"`
      : channel === 'admin'
        ? 'Bearer realm="moot-admin"'
        : 'Bearer realm="moot"';
  return jsonResponse(401, UNAUTHORIZED_BODY, { 'www-authenticate': challenge });
}

export function authRateLimitedResponse(seconds: number): Response {
  return mootErrorResponse(
    new MootError('rate_limited', 'Too many failed authentication attempts from this address; try again later', { retryAfter: seconds })
  );
}

export function insufficientScopeChallenge(config: MootConfig, channel: AuthChannel, scope: Scope, agentId?: string): string {
  return channel === 'mcp'
    ? `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUrl(config, agentId)}"`
    : `Bearer realm="moot", error="insufficient_scope", scope="${scope}"`;
}

async function safeAudit(deps: { audit: AuditLog; logger: Logger }, entry: AuditEntry): Promise<void> {
  try {
    await deps.audit.record(entry);
  } catch (err) {
    deps.logger.warn('audit record failed', { action: entry.action, ...errorLogFields(err) });
  }
}

export async function auditInsufficientScope(
  deps: { audit: AuditLog; logger: Logger },
  principal: Principal,
  scope: Scope,
  ip: string | null,
  channel: Channel
): Promise<void> {
  await safeAudit(deps, {
    agentId: principal.agentId,
    action: 'auth.insufficient_scope',
    target: scope,
    ok: false,
    error: 'insufficient_scope',
    ip,
    channel
  });
}

export type AuthRejection = { ok: false; response: Response };
export type AuthOutcome = { ok: true; principal: Principal } | AuthRejection;

/** Records one failure: audit `auth.failed`, count toward the per-IP limiter, uniform 401 (or 429 once blocked). */
async function fail(deps: AuthDeps, channel: AuthChannel, ip: string | null, target: string, agentId?: string): Promise<AuthRejection> {
  await safeAudit(deps, { agentId: null, action: 'auth.failed', target, ok: false, error: 'unauthorized', ip, channel });
  const blocked = deps.limiter.recordFailure(ip);
  if (blocked > 0) {
    deps.logger.warn('auth failure limit reached; blocking client address', { channel, blockSeconds: blocked });
    return { ok: false, response: authRateLimitedResponse(blocked) };
  }
  return { ok: false, response: unauthorizedResponse(deps.config, channel, agentId) };
}

/**
 * Bearer authentication for /mcp and /v1/*: first verifier whose canHandle(token) is true decides.
 * `agentId` is the agent named in the address, used only to point the 401 at that address's metadata.
 */
export async function authenticate(deps: AuthDeps, headers: Headers, ip: string | null, channel: 'mcp' | 'rest', agentId?: string): Promise<AuthOutcome> {
  const retry = deps.limiter.retryAfter(ip);
  if (retry > 0) return { ok: false, response: authRateLimitedResponse(retry) };
  const token = extractToken(headers);
  let principal: Principal | null = null;
  if (token && token.length <= MAX_TOKEN_CHARS) {
    try {
      const verifier = deps.verifiers.find((v) => v.canHandle(token));
      if (verifier) principal = await verifier.verify(token, { ip });
    } catch (err) {
      const fields = errorLogFields(err);
      // Belt and braces: never let a verifier error message carry the token into the logs.
      if (typeof fields.err === 'string') fields.err = fields.err.split(token).join('[redacted]');
      deps.logger.error('token verifier failed', { channel, ...fields });
      return { ok: false, response: mootErrorResponse(INTERNAL_ERROR()) };
    }
  }
  if (principal) return { ok: true, principal };
  return fail(deps, channel, ip, tokenShape(token), agentId);
}

/**
 * Admin authentication. When the admin API is disabled (MOOT_ADMIN_TOKEN unset) every admin route answers 404.
 * Only `Authorization: Bearer <MOOT_ADMIN_TOKEN>` is accepted, compared in constant time; failures count toward
 * the per-IP limiter like bearer failures.
 */
export async function authenticateAdmin(
  deps: AuthDeps,
  headers: Headers,
  ip: string | null
): Promise<{ ok: true } | AuthRejection> {
  const expected = deps.config.adminToken;
  if (!expected) return { ok: false, response: jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } }) };
  const retry = deps.limiter.retryAfter(ip);
  if (retry > 0) return { ok: false, response: authRateLimitedResponse(retry) };
  const authz = headers.get('authorization');
  const m = authz ? /^bearer\s+(\S+)\s*$/i.exec(authz.trim()) : null;
  if (m && safeEqual(m[1]!, expected)) return { ok: true };
  return fail(deps, 'admin', ip, m ? 'admin_token' : 'none');
}
