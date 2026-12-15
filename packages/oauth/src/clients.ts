import { hashToken, newOAuthClientId, safeEqual, generateToken, TOKEN_PREFIX, type Logger } from '@moot/shared';
import { SafeFetchError, safeGet } from './ssrf.js';
import type { AuthMethod, ClientRow, OAuthStore } from './store.js';
import { isAllowedRedirectUri, LIFETIME, LIMITS, type Clock } from './util.js';

/** Prefix for generated confidential-client secrets (not in TOKEN_PREFIX; see the contract change request). */
export const CLIENT_SECRET_PREFIX = TOKEN_PREFIX.clientSecret;

const AUTH_METHODS: readonly AuthMethod[] = ['none', 'client_secret_post', 'client_secret_basic'];
const GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;

export class RegistrationError extends Error {
  constructor(
    readonly error: 'invalid_redirect_uri' | 'invalid_client_metadata',
    message: string
  ) {
    super(message);
  }
}

export interface ValidatedRegistration {
  clientName: string | null;
  redirectUris: string[];
  authMethod: AuthMethod;
  grantTypes: string[];
  responseTypes: string[];
  scope: string | null;
  applicationType: string | null;
}

function stringArray(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

/** RFC 7591 client metadata validation. Unknown fields (logo_uri, client_uri, ...) are ignored. */
export function validateRegistration(body: unknown): ValidatedRegistration {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RegistrationError('invalid_client_metadata', 'Body must be a JSON object');
  }
  const b = body as Record<string, unknown>;

  const uris = stringArray(b.redirect_uris);
  if (!uris || uris.length === 0) throw new RegistrationError('invalid_redirect_uri', 'redirect_uris must be a non-empty array of strings');
  if (uris.length > LIMITS.maxRedirectUris) throw new RegistrationError('invalid_redirect_uri', `At most ${LIMITS.maxRedirectUris} redirect_uris are allowed`);
  for (const u of uris) {
    if (!isAllowedRedirectUri(u)) {
      throw new RegistrationError('invalid_redirect_uri', 'Each redirect URI must be https://, http://localhost or http://127.0.0.1, without a fragment');
    }
  }

  let clientName: string | null = null;
  if (b.client_name !== undefined && b.client_name !== null) {
    if (typeof b.client_name !== 'string') throw new RegistrationError('invalid_client_metadata', 'client_name must be a string');
    clientName = b.client_name.trim().slice(0, LIMITS.maxClientNameChars) || null;
  }

  let authMethod: AuthMethod = 'none';
  if (b.token_endpoint_auth_method !== undefined && b.token_endpoint_auth_method !== null) {
    if (!AUTH_METHODS.includes(b.token_endpoint_auth_method as AuthMethod)) {
      throw new RegistrationError('invalid_client_metadata', 'token_endpoint_auth_method must be none, client_secret_post or client_secret_basic');
    }
    authMethod = b.token_endpoint_auth_method as AuthMethod;
  }

  let grantTypes: string[] = [...GRANT_TYPES];
  if (b.grant_types !== undefined && b.grant_types !== null) {
    const g = stringArray(b.grant_types);
    if (!g || g.length === 0 || !g.every((x) => (GRANT_TYPES as readonly string[]).includes(x))) {
      throw new RegistrationError('invalid_client_metadata', 'grant_types may contain only authorization_code and refresh_token');
    }
    if (!g.includes('authorization_code')) throw new RegistrationError('invalid_client_metadata', 'grant_types must include authorization_code');
    // Refresh tokens are always issued (contracts/auth.md), so the stored and echoed metadata always lists both
    // grant types (RFC 7591 lets the server substitute values).
    grantTypes = [...GRANT_TYPES];
  }

  let responseTypes = ['code'];
  if (b.response_types !== undefined && b.response_types !== null) {
    const r = stringArray(b.response_types);
    if (!r || r.length === 0 || !r.every((x) => x === 'code')) {
      throw new RegistrationError('invalid_client_metadata', 'response_types may contain only code');
    }
    responseTypes = ['code'];
  }

  let scope: string | null = null;
  if (b.scope !== undefined && b.scope !== null) {
    if (typeof b.scope !== 'string' || b.scope.length > 1000) throw new RegistrationError('invalid_client_metadata', 'scope must be a string');
    scope = b.scope.trim() || null;
  }

  let applicationType: string | null = null;
  if (b.application_type !== undefined && b.application_type !== null) {
    if (b.application_type !== 'web' && b.application_type !== 'native') {
      throw new RegistrationError('invalid_client_metadata', 'application_type must be web or native');
    }
    applicationType = b.application_type;
  }

  return { clientName, redirectUris: uris, authMethod, grantTypes, responseTypes, scope, applicationType };
}

/** Registers a validated DCR client. Returns the row and the plaintext secret (shown once) for confidential clients. */
export async function registerClient(store: OAuthStore, v: ValidatedRegistration, ipHash: string | null, now: Date): Promise<{ row: ClientRow; secret: string | null }> {
  const secret = v.authMethod === 'none' ? null : generateToken(CLIENT_SECRET_PREFIX);
  const row = await store.insertDcrClient({
    id: newOAuthClientId(),
    clientName: v.clientName,
    redirectUris: v.redirectUris,
    authMethod: v.authMethod,
    secretHash: secret ? hashToken(secret) : null,
    grantTypes: v.grantTypes,
    responseTypes: v.responseTypes,
    scope: v.scope,
    applicationType: v.applicationType,
    ipHash,
    now
  });
  return { row, secret };
}

/** RFC 7591 registration response. */
export function registrationResponse(row: ClientRow, secret: string | null): Record<string, unknown> {
  const out: Record<string, unknown> = {
    client_id: row.id,
    client_id_issued_at: Math.floor(new Date(row.created_at).getTime() / 1000),
    redirect_uris: row.redirect_uris,
    token_endpoint_auth_method: row.token_endpoint_auth_method,
    grant_types: row.grant_types,
    response_types: row.response_types
  };
  if (row.client_name !== null) out.client_name = row.client_name;
  if (row.scope !== null) out.scope = row.scope;
  if (row.application_type !== null) out.application_type = row.application_type;
  if (secret) {
    out.client_secret = secret;
    out.client_secret_expires_at = 0;
  }
  return out;
}

// ---------------------------------------------------------------------------
// CIMD (Client ID Metadata Documents)
// ---------------------------------------------------------------------------

/** A client_id that is an https URL with a path, no fragment, no userinfo and no dot segments. */
export function isCimdClientId(id: string): boolean {
  if (!id.startsWith('https://') || id.length > LIMITS.maxUriLength || id.includes('#')) return false;
  let u: URL;
  try {
    u = new URL(id);
  } catch {
    return false;
  }
  if (u.username || u.password || u.pathname === '/' || u.pathname === '') return false;
  const rawPath = id.slice(id.indexOf('/', 'https://'.length));
  if (rawPath.split(/[/?]/).some((seg) => seg === '.' || seg === '..')) return false;
  return true;
}

export class ClientResolver {
  constructor(
    private readonly store: OAuthStore,
    private readonly opts: { allowPrivate: boolean; fetchImpl?: typeof fetch | undefined; logger: Logger; clock: Clock }
  ) {}

  /**
   * Look up a client. A CIMD client_id is fetched when unknown or (with refresh) when the cached document
   * is older than 1 h. Returns null for unknown clients and for CIMD documents that fail validation.
   */
  async resolve(clientId: string, opts: { refresh: boolean; fetchKey?: string | null }): Promise<ClientRow | null> {
    if (!clientId || clientId.length > LIMITS.maxUriLength) return null;
    const row = await this.store.getClient(clientId);
    if (!isCimdClientId(clientId)) return row;
    if (row && row.registration !== 'cimd') return row;
    const now = this.opts.clock();
    const fresh = row?.metadata_fetched_at && now.getTime() - new Date(row.metadata_fetched_at).getTime() < LIFETIME.cimdCacheSeconds * 1000;
    if (row && (fresh || !opts.refresh)) return row;
    if (opts.fetchKey) {
      const recent = await this.store.throttleEvents('cimd_fetch', opts.fetchKey, new Date(now.getTime() - 3600_000));
      if (recent.length >= LIMITS.cimdFetchesPerHour) {
        this.opts.logger.warn('cimd fetch rate limited', { client_id: clientId });
        return null;
      }
      await this.store.addThrottleEvent('cimd_fetch', opts.fetchKey, now);
    }
    const doc = await this.fetchDocument(clientId);
    if (!doc) return null;
    return this.store.upsertCimdClient({ id: clientId, clientName: doc.clientName, redirectUris: doc.redirectUris, now });
  }

  private async fetchDocument(url: string): Promise<{ clientName: string | null; redirectUris: string[] } | null> {
    let body: string;
    try {
      const res = await safeGet(url, {
        allowPrivate: this.opts.allowPrivate,
        timeoutMs: LIMITS.cimdTimeoutMs,
        maxBytes: LIMITS.cimdMaxBytes,
        fetchImpl: this.opts.fetchImpl
      });
      if (res.status !== 200) {
        this.opts.logger.warn('cimd fetch failed', { client_id: url, status: res.status });
        return null;
      }
      body = res.body;
    } catch (e) {
      this.opts.logger.warn('cimd fetch failed', { client_id: url, reason: e instanceof SafeFetchError ? e.message : 'error' });
      return null;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(body);
    } catch {
      this.opts.logger.warn('cimd document is not JSON', { client_id: url });
      return null;
    }
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return null;
    const d = doc as Record<string, unknown>;
    if (d.client_id !== url) {
      this.opts.logger.warn('cimd client_id mismatch', { client_id: url });
      return null;
    }
    if (d.client_secret !== undefined) return null;
    if (d.token_endpoint_auth_method !== undefined && d.token_endpoint_auth_method !== 'none') {
      this.opts.logger.warn('cimd unsupported token_endpoint_auth_method', { client_id: url });
      return null;
    }
    const uris = stringArray(d.redirect_uris);
    if (!uris || uris.length === 0 || uris.length > LIMITS.maxRedirectUris || !uris.every((u) => isAllowedRedirectUri(u))) {
      this.opts.logger.warn('cimd invalid redirect_uris', { client_id: url });
      return null;
    }
    const clientName = typeof d.client_name === 'string' ? d.client_name.trim().slice(0, LIMITS.maxClientNameChars) || null : null;
    return { clientName, redirectUris: uris };
  }
}

// ---------------------------------------------------------------------------
// Token-endpoint client authentication (RFC 6749 2.3)
// ---------------------------------------------------------------------------

export type ClientAuthResult =
  | { ok: true; client: ClientRow; authenticated: boolean }
  | { ok: false; error: 'invalid_client' | 'invalid_request'; description: string; basic: boolean }
  | { ok: 'anonymous' };

function decodeBasic(header: string): { id: string; secret: string } | null {
  const m = /^Basic\s+([A-Za-z0-9+/=._~-]+)\s*$/i.exec(header);
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return null;
  try {
    // RFC 6749 2.3.1: both parts are application/x-www-form-urlencoded.
    const dec = (s: string): string => decodeURIComponent(s.replace(/\+/g, ' '));
    return { id: dec(decoded.slice(0, colon)), secret: dec(decoded.slice(colon + 1)) };
  } catch {
    return null;
  }
}

/**
 * Identify and authenticate the client at /oauth/token or /oauth/revoke.
 * Confidential clients must present their secret (basic or post); public clients send client_id and rely on PKCE.
 * With allowAnonymous (revocation), a request with no client identification returns { ok: 'anonymous' }.
 */
export async function authenticateClient(
  resolver: ClientResolver,
  form: URLSearchParams,
  authorization: string | undefined,
  allowAnonymous: boolean,
  fetchKey: string | null = null
): Promise<ClientAuthResult> {
  let basic: { id: string; secret: string } | null = null;
  if (authorization && /^Basic\s/i.test(authorization)) {
    basic = decodeBasic(authorization);
    if (!basic) return { ok: false, error: 'invalid_client', description: 'Malformed Basic credentials', basic: true };
  }
  const bodyId = form.get('client_id') || null;
  const bodySecret = form.get('client_secret') || null;
  if (basic && bodySecret) return { ok: false, error: 'invalid_request', description: 'Use one client authentication method', basic: true };
  if (basic && bodyId && bodyId !== basic.id) return { ok: false, error: 'invalid_request', description: 'client_id does not match the Basic credentials', basic: true };

  const clientId = basic?.id || bodyId;
  const secret = (basic?.secret || bodySecret) ?? null;
  if (!clientId) {
    if (allowAnonymous) return { ok: 'anonymous' };
    return { ok: false, error: 'invalid_client', description: 'Client identification is required', basic: !!basic };
  }
  const client = await resolver.resolve(clientId, { refresh: false, fetchKey });
  if (!client) return { ok: false, error: 'invalid_client', description: 'Unknown client', basic: !!basic };

  if (client.token_endpoint_auth_method === 'none') {
    if (secret) return { ok: false, error: 'invalid_client', description: 'This client is public and has no secret', basic: !!basic };
    return { ok: true, client, authenticated: false };
  }
  if (!secret || !client.client_secret_hash || !safeEqual(hashToken(secret), client.client_secret_hash)) {
    return { ok: false, error: 'invalid_client', description: 'Client authentication failed', basic: !!basic };
  }
  return { ok: true, client, authenticated: true };
}
