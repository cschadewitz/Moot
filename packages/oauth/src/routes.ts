import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  ALL_SCOPES,
  generateToken,
  hashIp,
  hashToken,
  safeEqual,
  TOKEN_PREFIX,
  type AgentDirectory,
  type AuditEntry,
  type AuditLog,
  type Logger,
  type MootConfig,
  type Scope
} from '@moot/shared';
import { buildRedirect, grantScopes, normalizeResource, paramsToQuery, validateAuthorizeRequest, type AuthzRequest } from './authorize.js';
import { authenticateClient, ClientResolver, RegistrationError, registerClient, registrationResponse, validateRegistration } from './clients.js';
import { consentPage, errorPage, loginPage, pageHeaders, unavailablePage } from './html.js';
import { GITHUB_NONCE_COOKIE, readCookie, SESSION_COOKIE, SessionManager } from './session.js';
import { readCapped } from './ssrf.js';
import type { ClientRow, OAuthStore } from './store.js';
import {
  addSeconds,
  agentAllowedScopes,
  clientIp,
  intersectScopes,
  isBindableAgent,
  LIFETIME,
  LIMITS,
  OFFLINE_ACCESS,
  randomId,
  readBodyLimited,
  type Clock
} from './util.js';

export interface RouteDeps {
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  agents: AgentDirectory;
  store: OAuthStore;
  resolver: ClientResolver;
  sessions: SessionManager;
  clock: Clock;
  fetchImpl: typeof fetch;
  /** Opportunistic cleanup, called on registration (at most hourly). */
  maybeCleanup: (now: Date) => Promise<void>;
}

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' } as const;
const PUBLIC_CACHE = { 'cache-control': 'public, max-age=3600' } as const;

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

function htmlResponse(body: string, status: number, redirectOrigin: string | null, cookies: string[] = []): Response {
  const headers = new Headers(pageHeaders(redirectOrigin));
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(body, { status, headers });
}

function redirectResponse(location: string, status: 302 | 303, cookies: string[] = []): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status, headers });
}

function originOf(uri: string): string | null {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

/** OAuth error response for /oauth/token and /oauth/revoke (RFC 6749 5.2). */
function tokenError(error: string, description: string, opts: { status?: number; basic?: boolean } = {}): Response {
  const status = opts.status ?? (error === 'invalid_client' ? 401 : 400);
  const headers: Record<string, string> = { ...NO_STORE };
  if (status === 401 && opts.basic) headers['www-authenticate'] = 'Basic realm="moot"';
  return json({ error, error_description: description }, status, headers);
}

type FormResult = { ok: true; form: URLSearchParams } | { ok: false; reason: 'bad_type' | 'too_large' };

async function readForm(c: Context): Promise<FormResult> {
  const ct = c.req.header('content-type') ?? '';
  if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(ct.trim())) return { ok: false, reason: 'bad_type' };
  const text = await readBodyLimited(c.req.raw, LIMITS.maxBodyBytes);
  if (text === null) return { ok: false, reason: 'too_large' };
  return { ok: true, form: new URLSearchParams(text) };
}

function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function createRoutes(d: RouteDeps): Hono {
  const { config, logger, store, resolver, sessions, clock, agents } = d;
  const issuer = config.publicBaseUrl;
  const resource = `${issuer}/mcp`;
  const githubCallback = `${issuer}/oauth/github/callback`;
  const signInConfigured = (): boolean => !!config.ownerSecret || !!config.github;
  const throttleKey = (ip: string | null): string => hashIp(ip ?? 'unknown', config.ipHashSalt)!;

  const audit = async (e: AuditEntry): Promise<void> => {
    try {
      await d.audit.record(e);
    } catch (err) {
      logger.warn('audit failed', { action: e.action, err: err instanceof Error ? err.message : String(err) });
    }
  };

  const app = new Hono();

  // -------------------------------------------------------------------------
  // Metadata (RFC 9728, RFC 8414)
  // -------------------------------------------------------------------------

  const protectedResourceMetadata = (): Response =>
    json(
      { resource, authorization_servers: [issuer], scopes_supported: [...ALL_SCOPES], bearer_methods_supported: ['header'], resource_name: 'Moot' },
      200,
      PUBLIC_CACHE
    );
  app.get('/.well-known/oauth-protected-resource', () => protectedResourceMetadata());
  app.get('/.well-known/oauth-protected-resource/mcp', () => protectedResourceMetadata());

  const authorizationServerMetadata = (): Response =>
    json(
      {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        scopes_supported: [...ALL_SCOPES, OFFLINE_ACCESS],
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true
      },
      200,
      PUBLIC_CACHE
    );
  app.get('/.well-known/oauth-authorization-server', () => authorizationServerMetadata());
  app.get('/.well-known/openid-configuration', () => authorizationServerMetadata());

  // -------------------------------------------------------------------------
  // Dynamic client registration (RFC 7591)
  // -------------------------------------------------------------------------

  app.post('/oauth/register', async (c) => {
    const now = clock();
    const ip = clientIp(c, config);
    const key = throttleKey(ip);
    await d.maybeCleanup(now);

    const recent = await store.throttleEvents('register', key, addSeconds(now, -3600));
    if (recent.length >= LIMITS.registrationsPerHour) {
      const retry = Math.max(1, Math.ceil((recent[0]!.getTime() + 3600_000 - now.getTime()) / 1000));
      return json(
        { error: 'invalid_request', error_description: 'Too many client registrations from this address. Try again later.' },
        429,
        { ...NO_STORE, 'retry-after': String(retry) }
      );
    }

    const text = await readBodyLimited(c.req.raw, LIMITS.maxBodyBytes);
    if (text === null) return json({ error: 'invalid_client_metadata', error_description: 'Body is too large' }, 413, NO_STORE);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: 'invalid_client_metadata', error_description: 'Body must be JSON' }, 400, NO_STORE);
    }
    try {
      const v = validateRegistration(body);
      const { row, secret } = await registerClient(store, v, key, now);
      await store.addThrottleEvent('register', key, now);
      await audit({ agentId: null, action: 'oauth.register', target: row.id, ok: true, ip });
      return json(registrationResponse(row, secret), 201, NO_STORE);
    } catch (e) {
      if (e instanceof RegistrationError) return json({ error: e.error, error_description: e.message }, 400, NO_STORE);
      throw e;
    }
  });

  // -------------------------------------------------------------------------
  // Authorize
  // -------------------------------------------------------------------------

  const validate = (params: URLSearchParams, c: Context) =>
    validateAuthorizeRequest(params, { resolver, issuer, resource, fetchKey: throttleKey(clientIp(c, config)) });

  const sessionFrom = (c: Context, now: Date): string | null => sessions.verify(readCookie(c.req.header('cookie'), SESSION_COOKIE), now);

  const renderLogin = (req: AuthzRequest, status: number, error: string | null, cookies: string[] = []): Response =>
    htmlResponse(
      loginPage({
        clientName: req.client.client_name ?? 'An unnamed client',
        clientId: req.client.id,
        params: req.params,
        ownerSecret: !!config.ownerSecret,
        github: !!config.github,
        error
      }),
      status,
      originOf(req.redirectUri),
      cookies
    );

  const renderConsent = async (req: AuthzRequest, session: string, status: number, error: string | null): Promise<Response> => {
    const boundRow = req.client.agent_id ? await agents.get(req.client.agent_id) : null;
    const bound = req.client.agent_id ? { id: req.client.agent_id, displayName: boundRow?.displayName ?? req.client.agent_id } : null;
    const choices = bound ? [] : (await agents.list()).filter((a) => isBindableAgent(a));
    return htmlResponse(
      consentPage({
        clientName: req.client.client_name ?? 'An unnamed client',
        clientId: req.client.id,
        redirectHost: new URL(req.redirectUri).host,
        scopes: grantScopes(req.requestedScopes, req.client, boundRow),
        params: req.params,
        csrf: sessions.csrfToken(session, req.client.id),
        boundAgent: bound,
        agents: choices,
        error
      }),
      status,
      originOf(req.redirectUri)
    );
  };

  const authzErrorRedirect = (req: AuthzRequest, error: string, description: string): Response =>
    redirectResponse(buildRedirect(req.redirectUri, { error, error_description: description, state: req.state, iss: issuer }), 302);

  app.get('/oauth/authorize', async (c) => {
    if (!signInConfigured()) return htmlResponse(unavailablePage(), 503, null);
    const now = clock();
    const v = await validate(new URL(c.req.url).searchParams, c);
    if (v.kind === 'page') return htmlResponse(errorPage(v.title, v.message), v.status, null);
    if (v.kind === 'redirect') return redirectResponse(v.location, 302);
    const session = sessionFrom(c, now);
    if (!session) return renderLogin(v.req, 200, null);
    return renderConsent(v.req, session, 200, null);
  });

  app.post('/oauth/authorize', async (c) => {
    if (!signInConfigured()) return htmlResponse(unavailablePage(), 503, null);
    const now = clock();
    const f = await readForm(c);
    if (!f.ok) {
      const msg = f.reason === 'too_large' ? 'The form is too large.' : 'The form must be sent as application/x-www-form-urlencoded.';
      return htmlResponse(errorPage('Authorization request rejected', msg), f.reason === 'too_large' ? 413 : 400, null);
    }
    const form = f.form;
    const v = await validate(form, c);
    if (v.kind === 'page') return htmlResponse(errorPage(v.title, v.message), v.status, null);
    if (v.kind === 'redirect') return redirectResponse(v.location, 302);
    const req = v.req;
    const ip = clientIp(c, config);
    const action = form.get('action');

    if (action === 'login') {
      if (!config.ownerSecret) return renderLogin(req, 400, 'Owner secret sign-in is not enabled on this server.');
      const key = throttleKey(ip);
      const locked = await store.lockedUntil(key, now);
      if (locked) {
        const mins = Math.max(1, Math.ceil((locked.getTime() - now.getTime()) / 60_000));
        return renderLogin(req, 429, `Too many failed sign-in attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
      }
      const password = form.get('password') ?? '';
      if (!safeEqual(password, config.ownerSecret)) {
        await store.addThrottleEvent('login_failure', key, now);
        const failures = await store.throttleEvents('login_failure', key, addSeconds(now, -LIMITS.loginWindowSeconds));
        if (failures.length >= LIMITS.loginFailures) {
          await store.lock(key, addSeconds(now, LIMITS.lockoutSeconds));
          await store.clearThrottle('login_failure', key);
          await audit({ agentId: null, action: 'oauth.owner_login', target: 'owner_secret', ok: false, error: 'locked_out', ip });
          return renderLogin(req, 429, `Too many failed sign-in attempts. Try again in ${Math.round(LIMITS.lockoutSeconds / 60)} minutes.`);
        }
        await audit({ agentId: null, action: 'oauth.owner_login', target: 'owner_secret', ok: false, error: 'bad_secret', ip });
        return renderLogin(req, 401, 'That owner secret is not correct.');
      }
      await store.clearThrottle('login_failure', key);
      const s = sessions.create(now);
      await audit({ agentId: null, action: 'oauth.owner_login', target: 'owner_secret', ok: true, ip });
      return redirectResponse(`/oauth/authorize?${paramsToQuery(req.params)}`, 303, [s.setCookie]);
    }

    if (action === 'github') {
      if (!config.github) return renderLogin(req, 400, 'GitHub sign-in is not enabled on this server.');
      const { state, setCookie } = sessions.githubState(paramsToQuery(req.params), now);
      const gh = new URL('https://github.com/login/oauth/authorize');
      gh.searchParams.set('client_id', config.github.clientId);
      gh.searchParams.set('redirect_uri', githubCallback);
      gh.searchParams.set('state', state);
      gh.searchParams.set('allow_signup', 'false');
      return redirectResponse(gh.toString(), 303, [setCookie]);
    }

    if (action !== 'approve' && action !== 'deny') {
      return htmlResponse(errorPage('Authorization request rejected', 'Unknown form action.'), 400, null);
    }
    const session = sessionFrom(c, now);
    if (!session) return renderLogin(req, 401, 'Your sign-in expired. Sign in again.');
    if (!sessions.checkCsrf(session, req.client.id, form.get('csrf'))) {
      return htmlResponse(errorPage('Form expired', 'The form expired or was not issued by this server. Start again from the app.'), 403, null);
    }

    if (action === 'deny') {
      await audit({ agentId: req.client.agent_id, action: 'oauth.authorize', target: req.client.id, ok: false, error: 'access_denied', ip });
      return authzErrorRedirect(req, 'access_denied', 'The owner denied the request');
    }

    // Approve: resolve the agent identity for this client.
    const posted = form.get('agent_id') || null;
    let agentId: string;
    if (req.client.agent_id) {
      if (posted && posted !== req.client.agent_id) {
        return htmlResponse(
          errorPage(
            'Agent binding cannot change here',
            `This client is bound to agent "${req.client.agent_id}". Only an admin can change the binding (moot admin oauth), which revokes the client's tokens.`
          ),
          400,
          null
        );
      }
      agentId = req.client.agent_id;
    } else {
      if (!posted) return renderConsent(req, session, 400, 'Choose the agent this client acts as.');
      agentId = posted;
    }
    const agent = await agents.get(agentId);
    if (!isBindableAgent(agent)) {
      if (req.client.agent_id) {
        return htmlResponse(
          errorPage('Agent unavailable', `The agent "${agentId}" this client is bound to is disabled or cannot be used with OAuth.`),
          403,
          null
        );
      }
      return renderConsent(req, session, 400, 'Choose an active agent from the list.');
    }
    const scopes = grantScopes(req.requestedScopes, req.client, agent);
    if (scopes.length === 0) {
      await audit({ agentId: agent.id, action: 'oauth.authorize', target: req.client.id, ok: false, error: 'invalid_scope', ip });
      return authzErrorRedirect(req, 'invalid_scope', 'None of the requested scopes are available to this agent');
    }
    if (!(await store.bindOnApprove(req.client.id, agent.id, now))) {
      return htmlResponse(errorPage('Agent binding changed', 'This client was bound to a different agent meanwhile. Start again from the app.'), 409, null);
    }
    const code = generateToken(TOKEN_PREFIX.code);
    await store.insertCode({
      codeHash: hashToken(code),
      clientId: req.client.id,
      agentId: agent.id,
      familyId: randomId(),
      redirectUri: req.redirectUri,
      redirectUriExplicit: req.redirectUriExplicit,
      scopes,
      codeChallenge: req.codeChallenge,
      resource: req.resource,
      now,
      expiresAt: addSeconds(now, LIFETIME.codeSeconds)
    });
    await audit({ agentId: agent.id, action: 'oauth.authorize', target: req.client.id, ok: true, ip });
    return redirectResponse(buildRedirect(req.redirectUri, { code, state: req.state, iss: issuer }), 302);
  });

  // -------------------------------------------------------------------------
  // GitHub sign-in callback
  // -------------------------------------------------------------------------

  const githubLogin = async (code: string): Promise<{ login: string } | { error: string }> => {
    const gh = config.github!;
    try {
      const tokenRes = await d.fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'moot-oauth' },
        body: new URLSearchParams({ client_id: gh.clientId, client_secret: gh.clientSecret, code, redirect_uri: githubCallback }).toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(LIMITS.githubTimeoutMs)
      });
      if (tokenRes.status !== 200) return { error: 'github_token_exchange_failed' };
      const tokenJson = JSON.parse(await readCapped(tokenRes, 64 * 1024)) as { access_token?: unknown };
      if (typeof tokenJson.access_token !== 'string' || tokenJson.access_token.length === 0) return { error: 'github_token_exchange_failed' };
      const userRes = await d.fetchImpl('https://api.github.com/user', {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${tokenJson.access_token}`,
          'user-agent': 'moot-oauth',
          'x-github-api-version': '2022-11-28'
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(LIMITS.githubTimeoutMs)
      });
      if (userRes.status !== 200) return { error: 'github_user_failed' };
      const user = JSON.parse(await readCapped(userRes, 256 * 1024)) as { login?: unknown };
      if (typeof user.login !== 'string' || user.login.length === 0) return { error: 'github_user_failed' };
      return { login: user.login };
    } catch {
      return { error: 'github_unreachable' };
    }
  };

  app.get('/oauth/github/callback', async (c) => {
    if (!config.github) return htmlResponse(errorPage('Not found', 'GitHub sign-in is not enabled on this server.'), 404, null);
    const now = clock();
    const ip = clientIp(c, config);
    const query = sessions.checkGithubState(c.req.query('state'), readCookie(c.req.header('cookie'), GITHUB_NONCE_COOKIE), now);
    if (query === null) {
      return htmlResponse(errorPage('Sign-in failed', 'The GitHub sign-in state is invalid or expired. Start again from the app.'), 400, null);
    }
    if (c.req.query('error')) {
      return htmlResponse(errorPage('Sign-in cancelled', 'GitHub sign-in was cancelled.'), 403, null, [sessions.clearGithubNonce()]);
    }
    const code = c.req.query('code');
    if (!code) return htmlResponse(errorPage('Sign-in failed', 'GitHub did not return a code.'), 400, null, [sessions.clearGithubNonce()]);
    const result = await githubLogin(code);
    if ('error' in result) {
      logger.warn('github sign-in failed', { reason: result.error });
      await audit({ agentId: null, action: 'oauth.owner_login', target: 'github', ok: false, error: result.error, ip });
      return htmlResponse(errorPage('Sign-in failed', 'GitHub sign-in did not complete. Try again.'), 502, null, [sessions.clearGithubNonce()]);
    }
    if (result.login.toLowerCase() !== config.github.allowedLogin.toLowerCase()) {
      await audit({ agentId: null, action: 'oauth.owner_login', target: 'github', ok: false, error: 'github_login_not_allowed', ip });
      return htmlResponse(
        errorPage('Not allowed', 'This GitHub account is not allowed to approve clients on this Moot server.'),
        403,
        null,
        [sessions.clearGithubNonce()]
      );
    }
    const s = sessions.create(now);
    await audit({ agentId: null, action: 'oauth.owner_login', target: 'github', ok: true, ip });
    return redirectResponse(`/oauth/authorize?${query}`, 303, [s.setCookie, sessions.clearGithubNonce()]);
  });

  // -------------------------------------------------------------------------
  // Token endpoint
  // -------------------------------------------------------------------------

  const issueTokens = async (p: {
    client: ClientRow;
    agentId: string;
    familyId: string;
    accessScopes: Scope[];
    refreshScopes: Scope[];
    resource: string | null;
    now: Date;
    rotateHash?: string;
  }): Promise<{ access: string; refresh: string } | 'reuse'> => {
    const access = generateToken(TOKEN_PREFIX.access);
    const refresh = generateToken(TOKEN_PREFIX.refresh);
    const ok = await store.raw.transaction(async (tx) => {
      if (p.rotateHash && !(await store.rotateRefresh(tx, p.rotateHash, p.now))) return false;
      const base = { clientId: p.client.id, agentId: p.agentId, familyId: p.familyId, resource: p.resource, now: p.now };
      await store.insertToken(tx, { ...base, tokenHash: hashToken(access), kind: 'access', scopes: p.accessScopes, expiresAt: addSeconds(p.now, LIFETIME.accessTokenSeconds) });
      await store.insertToken(tx, { ...base, tokenHash: hashToken(refresh), kind: 'refresh', scopes: p.refreshScopes, expiresAt: addSeconds(p.now, LIFETIME.refreshTokenSeconds) });
      return true;
    });
    if (!ok) return 'reuse';
    await store.touchClient(p.client.id, p.now);
    return { access, refresh };
  };

  const tokenSuccess = (t: { access: string; refresh: string }, scopes: Scope[]): Response =>
    json(
      { access_token: t.access, token_type: 'Bearer', expires_in: LIFETIME.accessTokenSeconds, refresh_token: t.refresh, scope: scopes.join(' ') },
      200,
      NO_STORE
    );

  app.post('/oauth/token', async (c) => {
    const now = clock();
    const ip = clientIp(c, config);
    const f = await readForm(c);
    if (!f.ok) {
      return f.reason === 'too_large'
        ? tokenError('invalid_request', 'Body is too large', { status: 413 })
        : tokenError('invalid_request', 'Body must be application/x-www-form-urlencoded');
    }
    const form = f.form;
    for (const k of new Set(form.keys())) {
      if (form.getAll(k).length > 1) return tokenError('invalid_request', `Parameter ${k} is repeated`);
    }
    const grantType = form.get('grant_type');
    if (!grantType) return tokenError('invalid_request', 'grant_type is required');
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      return tokenError('unsupported_grant_type', 'Supported grant types: authorization_code, refresh_token');
    }

    const auth = await authenticateClient(resolver, form, c.req.header('authorization'), false, throttleKey(ip));
    if (auth.ok === 'anonymous') return tokenError('invalid_client', 'Client identification is required');
    if (auth.ok === false) return tokenError(auth.error, auth.description, { basic: auth.basic });
    const client = auth.client;
    if (!client.grant_types.includes(grantType)) return tokenError('unauthorized_client', `Client is not registered for ${grantType}`);

    const resourceParam = form.get('resource');
    if (resourceParam !== null && normalizeResource(resourceParam) !== normalizeResource(resource)) {
      return tokenError('invalid_target', `resource must be ${resource}`);
    }

    if (grantType === 'authorization_code') {
      const code = form.get('code');
      const verifier = form.get('code_verifier');
      if (!code) return tokenError('invalid_request', 'code is required');
      if (!verifier) return tokenError('invalid_request', 'code_verifier is required');
      const codeHash = hashToken(code);
      const row = code.startsWith(TOKEN_PREFIX.code) ? await store.getCode(codeHash) : null;
      if (!row || row.client_id !== client.id) return tokenError('invalid_grant', 'Invalid authorization code');
      if (!(await store.consumeCode(codeHash, now))) {
        const revoked = await store.revokeFamily(row.family_id, now);
        logger.warn('authorization code replayed', { client_id: client.id, tokens_revoked: revoked });
        await audit({ agentId: row.agent_id, action: 'oauth.token', target: client.id, ok: false, error: 'code_reuse', ip });
        return tokenError('invalid_grant', 'Authorization code was already used');
      }
      if (new Date(row.expires_at).getTime() <= now.getTime()) return tokenError('invalid_grant', 'Authorization code expired');
      const givenRedirect = form.get('redirect_uri');
      if (row.redirect_uri_explicit ? givenRedirect !== row.redirect_uri : givenRedirect !== null && givenRedirect !== row.redirect_uri) {
        return tokenError('invalid_grant', 'redirect_uri does not match the authorization request');
      }
      if (!VERIFIER_RE.test(verifier) || !safeEqual(pkceS256(verifier), row.code_challenge)) {
        await audit({ agentId: row.agent_id, action: 'oauth.token', target: client.id, ok: false, error: 'pkce_mismatch', ip });
        return tokenError('invalid_grant', 'PKCE verification failed');
      }
      if (client.agent_id !== row.agent_id) return tokenError('invalid_grant', 'The client binding changed');
      const agent = await agents.get(row.agent_id);
      if (!agent || agent.status !== 'active') return tokenError('invalid_grant', 'The agent is not available');
      const accessScopes = intersectScopes(row.scopes, agentAllowedScopes(agent));
      if (accessScopes.length === 0) return tokenError('invalid_scope', 'No granted scope is available to this agent');
      const issued = await issueTokens({
        client,
        agentId: agent.id,
        familyId: row.family_id,
        accessScopes,
        refreshScopes: row.scopes,
        resource: row.resource ?? (resourceParam !== null ? resource : null),
        now
      });
      if (issued === 'reuse') return tokenError('invalid_grant', 'Invalid authorization code');
      await audit({ agentId: agent.id, action: 'oauth.token', target: client.id, ok: true, ip });
      return tokenSuccess(issued, accessScopes);
    }

    // refresh_token
    const refresh = form.get('refresh_token');
    if (!refresh) return tokenError('invalid_request', 'refresh_token is required');
    const refreshHash = hashToken(refresh);
    const row = refresh.startsWith(TOKEN_PREFIX.refresh) ? await store.getToken(refreshHash) : null;
    if (!row || row.kind !== 'refresh' || row.client_id !== client.id) return tokenError('invalid_grant', 'Invalid refresh token');
    const reuse = async (): Promise<Response> => {
      const revoked = await store.revokeFamily(row.family_id, now);
      logger.warn('refresh token reuse; family revoked', { client_id: client.id, tokens_revoked: revoked });
      await audit({ agentId: row.agent_id, action: 'oauth.refresh_reuse', target: client.id, ok: false, error: 'refresh_reuse', ip });
      return tokenError('invalid_grant', 'Refresh token is no longer valid');
    };
    if (row.rotated_at || row.revoked_at) return reuse();
    if (new Date(row.expires_at).getTime() <= now.getTime()) return tokenError('invalid_grant', 'Refresh token expired');
    if (client.agent_id !== row.agent_id) return tokenError('invalid_grant', 'The client binding changed');
    const agent = await agents.get(row.agent_id);
    if (!agent || agent.status !== 'active') return tokenError('invalid_grant', 'The agent is not available');

    let wanted: Scope[] = row.scopes;
    const scopeParam = form.get('scope');
    if (scopeParam !== null) {
      const parts = scopeParam.split(' ').filter((s) => s.length > 0 && s !== OFFLINE_ACCESS);
      if (parts.some((s) => !(row.scopes as string[]).includes(s))) return tokenError('invalid_scope', 'scope may narrow the grant, never widen it');
      wanted = row.scopes.filter((s) => parts.includes(s));
      if (wanted.length === 0) return tokenError('invalid_scope', 'scope must name at least one granted scope');
    }
    const accessScopes = intersectScopes(wanted, agentAllowedScopes(agent));
    if (accessScopes.length === 0) return tokenError('invalid_scope', 'No requested scope is available to this agent');
    const issued = await issueTokens({
      client,
      agentId: agent.id,
      familyId: row.family_id,
      accessScopes,
      refreshScopes: row.scopes,
      resource: row.resource,
      now,
      rotateHash: refreshHash
    });
    if (issued === 'reuse') return reuse();
    await audit({ agentId: agent.id, action: 'oauth.refresh', target: client.id, ok: true, ip });
    return tokenSuccess(issued, accessScopes);
  });

  // -------------------------------------------------------------------------
  // Revocation (RFC 7009)
  // -------------------------------------------------------------------------

  app.post('/oauth/revoke', async (c) => {
    const now = clock();
    const ip = clientIp(c, config);
    const f = await readForm(c);
    if (!f.ok) {
      return f.reason === 'too_large'
        ? tokenError('invalid_request', 'Body is too large', { status: 413 })
        : tokenError('invalid_request', 'Body must be application/x-www-form-urlencoded');
    }
    const form = f.form;
    const auth = await authenticateClient(resolver, form, c.req.header('authorization'), true, throttleKey(ip));
    if (auth.ok === false) return tokenError(auth.error, auth.description, { basic: auth.basic });
    const token = form.get('token');
    if (!token) return tokenError('invalid_request', 'token is required');
    const done = (): Response => new Response(null, { status: 200, headers: NO_STORE });

    if (!token.startsWith(TOKEN_PREFIX.access) && !token.startsWith(TOKEN_PREFIX.refresh)) return done();
    const row = await store.getToken(hashToken(token));
    if (!row) return done();
    if (auth.ok === 'anonymous') {
      // Revocation by possession is allowed for public clients only; confidential clients must authenticate.
      const owner = await store.getClient(row.client_id);
      if (!owner || owner.token_endpoint_auth_method !== 'none') return done();
    } else if (auth.client.id !== row.client_id) {
      return done();
    }
    if (row.kind === 'refresh') await store.revokeFamily(row.family_id, now);
    else await store.revokeToken(row.token_hash, now);
    await audit({ agentId: row.agent_id, action: 'oauth.revoke', target: row.client_id, ok: true, ip });
    return done();
  });

  return app;
}
