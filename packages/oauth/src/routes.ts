import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  AGENT_ID_RE,
  ALL_SCOPES,
  generateToken,
  hashIp,
  hashToken,
  safeEqual,
  TOKEN_PREFIX,
  type AgentDirectory,
  type AuditLog,
  type Logger,
  type MootConfig,
  type Queryable,
  type Scope,
  type SettingsService
} from '@moot/shared';
import { buildRedirect, grantScopes, normalizeResource, paramsToQuery, validateAuthorizeRequest, type AuthzRequest } from './authorize.js';
import { authenticateClient, ClientResolver, RegistrationError, registerClient, registrationResponse, validateRegistration } from './clients.js';
import { consentPage, errorPage, loginPage, pageHeaders, unavailablePage } from './html.js';
import { adminReturnPath, githubAuthorizeUrl, githubCallbackUrl, type PasswordCheck } from './owner.js';
import { GITHUB_NONCE_COOKIE, readCookie, SESSION_COOKIE, SessionManager } from './session.js';
import { readCapped } from './ssrf.js';
import { clientAgents, type ClientRow, type OAuthStore } from './store.js';
import {
  addSeconds,
  agentAllowedScopes,
  bestEffortAudit,
  clientIp,
  intersectScopes,
  isBindableAgent,
  LIFETIME,
  LIMITS,
  OFFLINE_ACCESS,
  parseScopeParam,
  randomId,
  readBodyLimited,
  type Clock
} from './util.js';

export interface RouteDeps {
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  agents: AgentDirectory;
  settings: Pick<SettingsService, 'get'>;
  store: OAuthStore;
  resolver: ClientResolver;
  sessions: SessionManager;
  checkPassword: PasswordCheck;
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
  const { config, logger, store, resolver, sessions, clock, agents, settings } = d;
  const issuer = config.publicBaseUrl;
  const resource = `${issuer}/mcp`;
  const githubCallback = githubCallbackUrl(config);
  const signInConfigured = (): boolean => !!config.ownerSecret || !!config.github;
  const throttleKey = (ip: string | null): string => hashIp(ip ?? 'unknown', config.ipHashSalt)!;

  const audit = bestEffortAudit(d.audit, logger);

  const app = new Hono();

  // -------------------------------------------------------------------------
  // Metadata (RFC 9728, RFC 8414)
  // -------------------------------------------------------------------------

  /** An agent's own address (`/mcp?agent=<id>`) has metadata naming that address, so the client asks to be approved for that agent. */
  const protectedResourceMetadata = (agent?: string): Response =>
    json(
      { resource: agent !== undefined && AGENT_ID_RE.test(agent) ? `${resource}?agent=${agent}` : resource, authorization_servers: [issuer], scopes_supported: [...ALL_SCOPES], bearer_methods_supported: ['header'], resource_name: 'Moot' },
      200,
      PUBLIC_CACHE
    );
  app.get('/.well-known/oauth-protected-resource', () => protectedResourceMetadata());
  app.get('/.well-known/oauth-protected-resource/mcp', (c) => protectedResourceMetadata(c.req.query('agent')));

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

  /**
   * When the resource names an agent, the reason this client cannot be approved for it, as a page; else null.
   * Checked before the consent form is shown and again before anything is written.
   */
  const requestedAgentProblem = async (req: AuthzRequest): Promise<Response | null> => {
    const wanted = req.requestedAgent;
    if (wanted === null) return null;
    if (!isBindableAgent(await agents.get(wanted))) {
      return htmlResponse(
        errorPage('Agent unavailable', `The address you are connecting is for agent "${wanted}", which does not exist, is disabled or cannot be used with OAuth.`),
        403,
        null
      );
    }
    return null;
  };

  /** The agent this request can only be for because the client is bound to it. An agent's own address names its agent itself. */
  const boundAgent = (req: AuthzRequest): string | null =>
    req.requestedAgent === null || req.requestedAgent === req.client.agent_id ? req.client.agent_id : null;

  const renderConsent = async (req: AuthzRequest, session: string, status: number, error: string | null): Promise<Response> => {
    const problem = await requestedAgentProblem(req);
    if (problem) return problem;
    const boundId = boundAgent(req);
    const boundRow = boundId ? await agents.get(boundId) : null;
    const bound = boundId ? { id: boundId, displayName: boundRow?.displayName ?? boundId } : null;
    const otherAgents = req.requestedAgent === null ? [] : clientAgents(req.client).filter((id) => id !== req.requestedAgent);
    const choices = bound ? [] : (await agents.list()).filter((a) => isBindableAgent(a) && (req.requestedAgent === null || a.id === req.requestedAgent));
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
        agentFixed: req.requestedAgent !== null,
        otherAgents: await Promise.all(otherAgents.map(async (id) => ({ id, displayName: (await agents.get(id))?.displayName ?? id }))),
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
      const r = await d.checkPassword({ password: form.get('password') ?? '', ip, target: 'owner_secret' });
      if (!r.ok) return renderLogin(req, r.status, r.message);
      const s = sessions.create(now);
      return redirectResponse(`/oauth/authorize?${paramsToQuery(req.params)}`, 303, [s.setCookie]);
    }

    if (action === 'github') {
      if (!config.github) return renderLogin(req, 400, 'GitHub sign-in is not enabled on this server.');
      const { state, setCookie } = sessions.githubState({ surface: 'authorize', query: paramsToQuery(req.params) }, now);
      return redirectResponse(githubAuthorizeUrl(config.github.clientId, githubCallback, state), 303, [setCookie]);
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
      await audit({ agentId: req.requestedAgent ?? req.client.agent_id, action: 'oauth.authorize', target: req.client.id, ok: false, error: 'access_denied', ip });
      return authzErrorRedirect(req, 'access_denied', 'The owner denied the request');
    }

    // Approve: resolve the agent identity for this client.
    const problem = await requestedAgentProblem(req);
    if (problem) {
      await audit({ agentId: req.client.agent_id, action: 'oauth.authorize', target: req.client.id, ok: false, error: 'agent_mismatch', ip });
      return problem;
    }
    const posted = form.get('agent_id') || null;
    const bound = boundAgent(req);
    let agentId: string;
    if (bound) {
      if (posted && posted !== bound) {
        return htmlResponse(
          errorPage(
            'Agent binding cannot change here',
            `This client is bound to agent "${bound}". Only an admin can change the binding (moot admin oauth), which revokes the client's tokens.`
          ),
          400,
          null
        );
      }
      agentId = bound;
    } else {
      if (!posted) return renderConsent(req, session, 400, 'Choose the agent this client acts as.');
      agentId = posted;
    }
    if (req.requestedAgent !== null && agentId !== req.requestedAgent) {
      await audit({ agentId: null, action: 'oauth.authorize', target: req.client.id, ok: false, error: 'agent_mismatch', ip });
      return renderConsent(req, session, 400, `The address you are connecting is for agent "${req.requestedAgent}". Choose that agent.`);
    }
    const agent = await agents.get(agentId);
    if (!isBindableAgent(agent)) {
      if (bound) {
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
    if (!(await store.bindOnApprove(req.client.id, agent.id, now, req.requestedAgent !== null && bound === null))) {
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
    const signIn = sessions.checkGithubState(c.req.query('state'), readCookie(c.req.header('cookie'), GITHUB_NONCE_COOKIE), now);
    if (signIn === null) {
      return htmlResponse(errorPage('Sign-in failed', 'The GitHub sign-in state is invalid or expired. Start the sign-in again.'), 400, null);
    }
    const admin = signIn.surface === 'admin';
    const target = admin ? 'admin:github' : 'github';
    if (c.req.query('error')) {
      return htmlResponse(errorPage('Sign-in cancelled', 'GitHub sign-in was cancelled.'), 403, null, [sessions.clearGithubNonce()]);
    }
    const code = c.req.query('code');
    if (!code) return htmlResponse(errorPage('Sign-in failed', 'GitHub did not return a code.'), 400, null, [sessions.clearGithubNonce()]);
    const result = await githubLogin(code);
    if ('error' in result) {
      logger.warn('github sign-in failed', { reason: result.error });
      await audit({ agentId: null, action: 'oauth.owner_login', target, ok: false, error: result.error, ip });
      return htmlResponse(errorPage('Sign-in failed', 'GitHub sign-in did not complete. Try again.'), 502, null, [sessions.clearGithubNonce()]);
    }
    if (result.login.toLowerCase() !== config.github.allowedLogin.toLowerCase()) {
      await audit({ agentId: null, action: 'oauth.owner_login', target, ok: false, error: 'github_login_not_allowed', ip });
      return htmlResponse(
        errorPage('Not allowed', `This GitHub account is not allowed to ${admin ? 'open the admin pages' : 'approve clients'} on this Moot server.`),
        403,
        null,
        [sessions.clearGithubNonce()]
      );
    }
    await audit({ agentId: null, action: 'oauth.owner_login', target, ok: true, ip });
    // The signed state decides which one surface gets a session.
    if (signIn.surface === 'admin') {
      return redirectResponse(adminReturnPath(signIn.returnTo), 303, [sessions.createAdmin('github', now), sessions.clearGithubNonce()]);
    }
    return redirectResponse(`/oauth/authorize?${signIn.query}`, 303, [sessions.create(now).setCookie, sessions.clearGithubNonce()]);
  });

  // -------------------------------------------------------------------------
  // Token endpoint
  // -------------------------------------------------------------------------

  /** Result of one token request's transaction. Side effects outside the database (audit, logs) happen after it. */
  type TokenOutcome =
    | { kind: 'ok'; access: string; refresh: string; scopes: Scope[]; agentId: string }
    | { kind: 'error'; error: string; description: string; auditError?: string; agentId?: string }
    | { kind: 'replay'; agentId: string; revoked: number };

  const fail = (error: string, description: string, auditAs?: { error: string; agentId: string }): TokenOutcome => ({
    kind: 'error',
    error,
    description,
    ...(auditAs ? { auditError: auditAs.error, agentId: auditAs.agentId } : {})
  });

  /** Write an access and a refresh token. Only inside a transaction that holds the family row lock. */
  const writeTokens = async (
    tx: Queryable,
    p: { client: ClientRow; agentId: string; familyId: string; accessScopes: Scope[]; refreshScopes: Scope[]; resource: string | null; now: Date }
  ): Promise<{ access: string; refresh: string }> => {
    const access = generateToken(TOKEN_PREFIX.access);
    const refresh = generateToken(TOKEN_PREFIX.refresh);
    const { connection_idle_days } = await settings.get(tx);
    const base = { clientId: p.client.id, agentId: p.agentId, familyId: p.familyId, resource: p.resource, now: p.now };
    await store.insertToken(tx, { ...base, tokenHash: hashToken(access), kind: 'access', scopes: p.accessScopes, expiresAt: addSeconds(p.now, LIFETIME.accessTokenSeconds) });
    await store.insertToken(tx, { ...base, tokenHash: hashToken(refresh), kind: 'refresh', scopes: p.refreshScopes, expiresAt: addSeconds(p.now, connection_idle_days * 24 * 3600) });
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
      if (!code.startsWith(TOKEN_PREFIX.code)) return tokenError('invalid_grant', 'Invalid authorization code');
      const codeHash = hashToken(code);
      const givenRedirect = form.get('redirect_uri');

      // One transaction: the code row is locked, so two redemptions of the same code are serialized, and the code
      // is marked used in the same commit that writes the tokens.
      const outcome = await store.raw.transaction(async (tx): Promise<TokenOutcome> => {
        const allowed = await store.lockClientAgents(tx, client.id);
        const row = await store.getCodeForUpdate(tx, codeHash);
        if (allowed === undefined || !row || row.client_id !== client.id) return fail('invalid_grant', 'Invalid authorization code');
        // Proof of possession comes first: a request without the right redirect_uri and code_verifier changes
        // nothing, so it can neither use up an unused code nor revoke the grant of a used one.
        if (row.redirect_uri_explicit ? givenRedirect !== row.redirect_uri : givenRedirect !== null && givenRedirect !== row.redirect_uri) {
          return fail('invalid_grant', 'redirect_uri does not match the authorization request');
        }
        if (!VERIFIER_RE.test(verifier) || !safeEqual(pkceS256(verifier), row.code_challenge)) {
          return fail('invalid_grant', 'PKCE verification failed', { error: 'pkce_mismatch', agentId: row.agent_id });
        }
        if (row.used_at) {
          // Replay of a used code: revoke everything issued from it (RFC 6749 section 4.1.2).
          const revoked = await store.revokeFamily(row.family_id, now, tx);
          return { kind: 'replay', agentId: row.agent_id, revoked };
        }
        if (new Date(row.expires_at).getTime() <= now.getTime()) return fail('invalid_grant', 'Authorization code expired');
        const family = await store.lockFamily(tx, row.family_id);
        if (!family || family.revoked_at) return fail('invalid_grant', 'The authorization was revoked');
        if (!allowed.includes(row.agent_id)) return fail('invalid_grant', 'The client may no longer act as this agent');
        const agent = await store.getIssuingAgent(tx, row.agent_id);
        if (!agent || agent.status !== 'active') return fail('invalid_grant', 'The agent is not available');
        const accessScopes = intersectScopes(row.scopes, agentAllowedScopes(agent));
        if (accessScopes.length === 0) return fail('invalid_scope', 'No granted scope is available to this agent');
        await store.markCodeUsed(tx, codeHash, now);
        const t = await writeTokens(tx, {
          client,
          agentId: agent.id,
          familyId: row.family_id,
          accessScopes,
          refreshScopes: row.scopes,
          resource: row.resource ?? (resourceParam !== null ? resource : null),
          now
        });
        return { kind: 'ok', ...t, scopes: accessScopes, agentId: agent.id };
      });

      if (outcome.kind === 'replay') {
        logger.warn('authorization code replayed', { client_id: client.id, tokens_revoked: outcome.revoked });
        await audit({ agentId: outcome.agentId, action: 'oauth.token', target: client.id, ok: false, error: 'code_reuse', ip });
        return tokenError('invalid_grant', 'Authorization code was already used');
      }
      if (outcome.kind === 'error') {
        if (outcome.auditError) await audit({ agentId: outcome.agentId ?? null, action: 'oauth.token', target: client.id, ok: false, error: outcome.auditError, ip });
        return tokenError(outcome.error, outcome.description);
      }
      await store.touchClient(client.id, now);
      await audit({ agentId: outcome.agentId, action: 'oauth.token', target: client.id, ok: true, ip });
      return tokenSuccess(outcome, outcome.scopes);
    }

    // refresh_token
    const refresh = form.get('refresh_token');
    if (!refresh) return tokenError('invalid_request', 'refresh_token is required');
    if (!refresh.startsWith(TOKEN_PREFIX.refresh)) return tokenError('invalid_grant', 'Invalid refresh token');
    const refreshHash = hashToken(refresh);
    const peek = await store.getToken(refreshHash);
    if (!peek || peek.kind !== 'refresh' || peek.client_id !== client.id) return tokenError('invalid_grant', 'Invalid refresh token');
    const scopeReq = parseScopeParam(form.get('scope'));
    if (scopeReq.kind === 'invalid') return tokenError('invalid_scope', `Unknown scope: ${scopeReq.unknown.join(' ')}`);

    // One transaction holding the family row: rotation, reuse detection and revocation of this grant are serialized.
    const outcome = await store.raw.transaction(async (tx): Promise<TokenOutcome> => {
      const allowed = await store.lockClientAgents(tx, client.id);
      if (allowed === undefined) return fail('invalid_grant', 'Invalid refresh token');
      const family = await store.lockFamily(tx, peek.family_id);
      const row = await store.getToken(refreshHash, tx); // read again under the lock
      if (!family || !row) return fail('invalid_grant', 'Invalid refresh token');
      if (family.revoked_at || row.rotated_at || row.revoked_at) {
        // A retired refresh token was presented again: treat it as stolen and revoke the whole grant.
        const revoked = await store.revokeFamily(row.family_id, now, tx);
        return { kind: 'replay', agentId: row.agent_id, revoked };
      }
      if (new Date(row.expires_at).getTime() <= now.getTime()) return fail('invalid_grant', 'Refresh token expired');
      if (!allowed.includes(row.agent_id)) return fail('invalid_grant', 'The client may no longer act as this agent');
      const agent = await store.getIssuingAgent(tx, row.agent_id);
      if (!agent || agent.status !== 'active') return fail('invalid_grant', 'The agent is not available');

      let wanted: Scope[] = row.scopes;
      if (scopeReq.kind === 'ok' && scopeReq.scopes.length > 0) {
        if (scopeReq.scopes.some((s) => !row.scopes.includes(s))) return fail('invalid_scope', 'scope may narrow the grant, never widen it');
        wanted = intersectScopes(row.scopes, scopeReq.scopes);
      }
      const accessScopes = intersectScopes(wanted, agentAllowedScopes(agent));
      if (accessScopes.length === 0) return fail('invalid_scope', 'No requested scope is available to this agent');
      if (!(await store.rotateRefresh(tx, refreshHash, now))) return fail('invalid_grant', 'Invalid refresh token');
      const t = await writeTokens(tx, {
        client,
        agentId: agent.id,
        familyId: row.family_id,
        accessScopes,
        refreshScopes: row.scopes,
        resource: row.resource,
        now
      });
      return { kind: 'ok', ...t, scopes: accessScopes, agentId: agent.id };
    });

    if (outcome.kind === 'replay') {
      logger.warn('refresh token reuse; family revoked', { client_id: client.id, tokens_revoked: outcome.revoked });
      await audit({ agentId: outcome.agentId, action: 'oauth.refresh_reuse', target: client.id, ok: false, error: 'refresh_reuse', ip });
      return tokenError('invalid_grant', 'Refresh token is no longer valid');
    }
    if (outcome.kind === 'error') return tokenError(outcome.error, outcome.description);
    await store.touchClient(client.id, now);
    await audit({ agentId: outcome.agentId, action: 'oauth.refresh', target: client.id, ok: true, ip });
    return tokenSuccess(outcome, outcome.scopes);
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
