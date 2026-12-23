import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  advance,
  approve,
  authzParams,
  cookieFrom,
  csrfFrom,
  form,
  fullGrant,
  getAuthorize,
  login,
  pkce,
  postAuthorize,
  REDIRECT,
  registerClient,
  setup,
  tokenRequest,
  type Harness,
  type TokenResponse
} from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h.t.drop();
});

describe('authorization code flow', () => {
  it('register -> login -> consent -> approve -> token -> verify -> refresh -> reuse -> revoke', async () => {
    const { client_id: clientId } = await registerClient(h, { client_name: 'ChatGPT' });
    const { verifier, challenge } = pkce();
    const params = authzParams(clientId, challenge, { scope: 'moot:read moot:write moot:events offline_access', resource: 'http://localhost:8080/mcp' });

    // 1. GET authorize without a session: login form.
    const loginPage = await getAuthorize(h, params);
    expect(loginPage.status).toBe(200);
    const csp = loginPage.headers.get('content-security-policy')!;
    expect(csp).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com https://chatgpt.example; frame-ancestors 'none'"
    );
    expect(loginPage.headers.get('cache-control')).toBe('no-store');
    const loginHtml = await loginPage.text();
    expect(loginHtml).toContain('name="password"');
    expect(loginHtml).toContain(`value="${clientId}"`);
    expect(loginHtml).not.toMatch(/<script/i);
    expect(loginHtml).not.toContain('Sign in with GitHub');

    // 2. POST owner secret: 303 back to GET authorize with a session cookie.
    const res = await postAuthorize(h, { ...params, action: 'login', password: 'test-owner-secret' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/oauth/authorize?${new URLSearchParams(params).toString()}`);
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('moot_owner='))!;
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/oauth');
    expect(setCookie).not.toContain('Secure'); // issuer is http://localhost
    const cookie = cookieFrom(res, 'moot_owner')!;
    expect(h.audit.some((e) => e.action === 'oauth.owner_login' && e.ok)).toBe(true);

    // 3. Consent page: unbound client shows a select of active agent/service agents only.
    const consent = await getAuthorize(h, params, cookie);
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain('<select');
    expect(html).toContain('value="duet"');
    expect(html).toContain('value="dot"');
    expect(html).toContain('value="orrery"');
    expect(html).not.toContain('value="casey"');
    expect(html).not.toContain('value="moot"');
    expect(html).not.toContain('value="ghost"');
    expect(html).toContain('chatgpt.example');
    expect(html).toContain('moot:events');

    // 4. Approve with agent duet: redirect with code, state, iss.
    const csrf = csrfFrom(html);
    const ok = await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: 'duet' }, cookie);
    expect(ok.status).toBe(302);
    const loc = new URL(ok.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get('state')).toBe('st-123');
    expect(loc.searchParams.get('iss')).toBe('http://localhost:8080');
    const code = loc.searchParams.get('code')!;
    expect(code).toMatch(/^moot_ac_[A-Za-z0-9_-]{43}$/);
    expect(h.audit.some((e) => e.action === 'oauth.authorize' && e.ok && e.agentId === 'duet' && e.target === clientId)).toBe(true);
    const stored = await h.t.db.query('SELECT 1 FROM oauth_codes WHERE code_hash = $1', [code]);
    expect(stored.rowCount).toBe(0); // only the hash is stored

    // 5. Token exchange.
    const tr = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: 'http://localhost:8080/mcp' });
    expect(tr.status).toBe(200);
    expect(tr.headers.get('cache-control')).toBe('no-store');
    const tokens = (await tr.json()) as TokenResponse;
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'moot:read moot:write moot:events' });
    expect(tokens.access_token).toMatch(/^moot_at_/);
    expect(tokens.refresh_token).toMatch(/^moot_rt_/);
    expect(h.audit.some((e) => e.action === 'oauth.token' && e.ok && e.agentId === 'duet')).toBe(true);
    for (const e of h.audit) expect(JSON.stringify(e)).not.toMatch(/moot_(at|rt|ac)_/);

    // 6. Verify principal.
    expect(h.oauth.tokens.canHandle(tokens.access_token)).toBe(true);
    expect(h.oauth.tokens.canHandle('moot_sk_abc')).toBe(false);
    const p = await h.oauth.tokens.verify(tokens.access_token, { ip: null });
    expect(p).toEqual({
      agentId: 'duet',
      agentKind: 'agent',
      canWrite: true,
      authType: 'oauth',
      credentialId: null,
      oauthClientId: clientId,
      scopes: ['moot:read', 'moot:write', 'moot:events']
    });
    expect(h.agents.touched).toContain('duet');
    const list = await h.oauth.clients.listClients({});
    expect(list.find((c) => c.client_id === clientId)).toMatchObject({ agent_id: 'duet', registration: 'dcr', client_name: 'ChatGPT' });
    expect(list.find((c) => c.client_id === clientId)!.last_used_at).not.toBeNull();

    // 7. Refresh rotation, with narrowing.
    const r1 = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, scope: 'moot:read' });
    expect(r1.status).toBe(200);
    const rotated = (await r1.json()) as TokenResponse;
    expect(rotated.scope).toBe('moot:read');
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    expect((await h.oauth.tokens.verify(rotated.access_token, {}))!.scopes).toEqual(['moot:read']);
    // Widening is refused.
    const wide = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: rotated.refresh_token, client_id: clientId, scope: 'moot:read moot:admin' });
    expect(wide.status).toBe(400);
    expect(((await wide.json()) as { error: string }).error).toBe('invalid_scope');
    // The narrowed refresh keeps the original grant for the next rotation.
    const r2 = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: rotated.refresh_token, client_id: clientId });
    expect(r2.status).toBe(200);
    const rotated2 = (await r2.json()) as TokenResponse;
    expect(rotated2.scope).toBe('moot:read moot:write moot:events');
    expect(h.audit.some((e) => e.action === 'oauth.refresh' && e.ok)).toBe(true);

    // 8. Reusing an old refresh token revokes the whole family.
    const reuse = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as { error: string }).error).toBe('invalid_grant');
    expect(h.audit.some((e) => e.action === 'oauth.refresh_reuse' && !e.ok && e.agentId === 'duet')).toBe(true);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    expect(await h.oauth.tokens.verify(rotated2.access_token, {})).toBeNull();
    const after = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: rotated2.refresh_token, client_id: clientId });
    expect(after.status).toBe(400);

    // 9. A new grant for the same (now bound) client, then RFC 7009 revocation.
    const again = await fullGrant(h, { clientId });
    expect((await h.oauth.tokens.verify(again.tokens.access_token, {}))!.agentId).toBe('duet');
    const rv = await h.app.request('/oauth/revoke', form({ token: again.tokens.access_token, client_id: clientId }));
    expect(rv.status).toBe(200);
    expect(await h.oauth.tokens.verify(again.tokens.access_token, {})).toBeNull();
    // Refresh still works after revoking only the access token; revoking the refresh token kills the family.
    const r3 = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: again.tokens.refresh_token, client_id: clientId });
    expect(r3.status).toBe(200);
    const fresh = (await r3.json()) as TokenResponse;
    const rv2 = await h.app.request('/oauth/revoke', form({ token: fresh.refresh_token, token_type_hint: 'refresh_token', client_id: clientId }));
    expect(rv2.status).toBe(200);
    expect(await h.oauth.tokens.verify(fresh.access_token, {})).toBeNull();
    expect(h.audit.some((e) => e.action === 'oauth.revoke' && e.ok)).toBe(true);
    // Unknown tokens: still 200.
    expect((await h.app.request('/oauth/revoke', form({ token: 'moot_at_nope', client_id: clientId }))).status).toBe(200);
    expect((await h.app.request('/oauth/revoke', form({ token: 'whatever' }))).status).toBe(200);
  });

  it('rejects a PKCE mismatch without using up the code', async () => {
    const { client_id } = await registerClient(h);
    const { verifier, challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const cookie = await login(h, params);
    const loc = await approve(h, params, cookie, 'duet');
    const code = loc.searchParams.get('code')!;
    const wrong = pkce().verifier;
    const res = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id, code_verifier: wrong });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    expect(h.audit.some((e) => e.action === 'oauth.token' && e.error === 'pkce_mismatch')).toBe(true);
    // The holder of the real verifier can still redeem it.
    const ok = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id, code_verifier: verifier });
    expect(ok.status).toBe(200);
  });

  it('a second use of a code fails and revokes the tokens issued from it', async () => {
    const { client_id } = await registerClient(h);
    const { verifier, challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const cookie = await login(h, params);
    const code = (await approve(h, params, cookie, 'duet')).searchParams.get('code')!;
    const req = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id, code_verifier: verifier };
    const first = await tokenRequest(h, req);
    expect(first.status).toBe(200);
    const t1 = (await first.json()) as TokenResponse;
    const second = await tokenRequest(h, req);
    expect(second.status).toBe(400);
    expect(((await second.json()) as { error: string }).error).toBe('invalid_grant');
    expect(await h.oauth.tokens.verify(t1.access_token, {})).toBeNull();
    const refresh = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id });
    expect(refresh.status).toBe(400);
  });

  it('requires the token redirect_uri to match the authorization request', async () => {
    const { client_id } = await registerClient(h, { redirect_uris: [REDIRECT, 'https://chatgpt.example/other'] });
    const { verifier, challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const cookie = await login(h, params);
    const code = (await approve(h, params, cookie, 'duet')).searchParams.get('code')!;
    const res = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: 'https://chatgpt.example/other', client_id, code_verifier: verifier });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('shows an error page (no redirect) for an unregistered redirect_uri or unknown client', async () => {
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const bad = await getAuthorize(h, authzParams(client_id, challenge, { redirect_uri: 'https://evil.example/cb' }));
    expect(bad.status).toBe(400);
    expect(bad.headers.get('location')).toBeNull();
    expect(bad.headers.get('content-type')).toContain('text/html');
    expect(bad.headers.get('content-security-policy')).toContain("form-action 'self' https://github.com;");
    expect(await bad.text()).toContain('redirect_uri is not registered');
    const unknown = await getAuthorize(h, authzParams('mcl_01JUNKJUNKJUNKJUNKJUNKJUNK', challenge));
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get('location')).toBeNull();
    const missing = await getAuthorize(h, { response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' });
    expect(missing.status).toBe(400);
  });

  it('redirects other request errors with error, state and iss', async () => {
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const cases: Array<[Record<string, string>, string]> = [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: '' }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ resource: 'https://elsewhere.example/mcp' }, 'invalid_target'],
      [{ resource: 'https://elsewhere.example/mcp?agent=grok' }, 'invalid_target'],
      [{ resource: 'http://localhost:8080/mcp?agent=grok&x=1' }, 'invalid_target'],
      [{ resource: 'http://localhost:8080/mcp?agent=NOT%20AN%20ID' }, 'invalid_target']
    ];
    for (const [extra, error] of cases) {
      const res = await getAuthorize(h, authzParams(client_id, challenge, extra));
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get('location')!);
      expect(loc.origin + loc.pathname).toBe(REDIRECT);
      expect(loc.searchParams.get('error')).toBe(error);
      expect(loc.searchParams.get('state')).toBe('st-123');
      expect(loc.searchParams.get('iss')).toBe('http://localhost:8080');
    }
  });

  it('keeps the agent the resource names as a consent constraint', async () => {
    const resource = 'http://localhost:8080/mcp?agent=duet';
    const boundTo = async (id: string) =>
      (await h.t.db.query<{ agent_id: string | null }>('SELECT agent_id FROM oauth_clients WHERE id = $1', [id])).rows[0]!.agent_id;
    const codes = async (id: string) => (await h.t.db.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [id])).rowCount;
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const params = authzParams(client_id, challenge, { resource });
    const cookie = await login(h, params);
    const html = await (await getAuthorize(h, params, cookie)).text();
    expect(html).toContain('value="duet" selected');
    expect(html).not.toContain('value="orrery"');
    const csrf = csrfFrom(html);

    // Another agent posted on an unbound client: refused, and the client stays unbound.
    const wrong = await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: 'orrery' }, cookie);
    expect(wrong.status).toBe(400);
    expect(await boundTo(client_id)).toBeNull();
    expect(await codes(client_id)).toBe(0);
    expect(h.audit.at(-1)).toMatchObject({ action: 'oauth.authorize', target: client_id, ok: false, error: 'agent_mismatch' });

    const right = await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: 'duet' }, cookie);
    expect(right.status).toBe(302);
    expect(await boundTo(client_id)).toBe('duet');
    expect(await codes(client_id)).toBe(1);

    // The client is now duet's. An address for orrery is refused on the page and on approval; nothing changes.
    const other = { ...params, resource: 'http://localhost:8080/mcp?agent=orrery' };
    const page = await getAuthorize(h, other, cookie);
    expect(page.status).toBe(409);
    expect(await page.text()).toContain('already bound to agent');
    for (const agent of [{}, { agent_id: 'duet' }, { agent_id: 'orrery' }] as Array<Record<string, string>>) {
      expect((await postAuthorize(h, { ...other, action: 'approve', csrf, ...agent }, cookie)).status).toBe(409);
    }
    expect(await boundTo(client_id)).toBe('duet');
    expect(await codes(client_id)).toBe(1);
  });

  it('refuses a resource for an agent that cannot be used', async () => {
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const cookie = await login(h, authzParams(client_id, challenge));
    for (const agent of ['ghost', 'casey', 'nobody']) {
      const r = await getAuthorize(h, authzParams(client_id, challenge, { resource: `http://localhost:8080/mcp?agent=${agent}` }), cookie);
      expect(r.status, agent).toBe(403);
    }
  });

  it("accepts an agent's own MCP address as the resource", async () => {
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const res = await getAuthorize(h, authzParams(client_id, challenge, { resource: 'http://localhost:8080/mcp?agent=grok' }));
    expect(res.status).toBe(200);
  });

  it('deny redirects with access_denied', async () => {
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const cookie = await login(h, params);
    const page = await getAuthorize(h, params, cookie);
    const csrf = csrfFrom(await page.text());
    const res = await postAuthorize(h, { ...params, action: 'deny', csrf }, cookie);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('state')).toBe('st-123');
    expect(loc.searchParams.get('iss')).toBe('http://localhost:8080');
    expect(loc.searchParams.get('code')).toBeNull();
    const row = await h.t.db.query<{ agent_id: string | null }>('SELECT agent_id FROM oauth_clients WHERE id = $1', [client_id]);
    expect(row.rows[0]!.agent_id).toBeNull();
  });

  it('rejects approve without a valid CSRF token or session', async () => {
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const cookie = await login(h, params);
    const noCsrf = await postAuthorize(h, { ...params, action: 'approve', agent_id: 'duet' }, cookie);
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.headers.get('location')).toBeNull();
    const page = await getAuthorize(h, params, cookie);
    const csrf = csrfFrom(await page.text());
    const noSession = await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: 'duet' });
    expect(noSession.status).toBe(401);
    expect(await noSession.text()).toContain('name="password"');
    // The session lasts 15 minutes.
    advance(h, 16 * 60);
    const expired = await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: 'duet' }, cookie);
    expect(expired.status).toBe(401);
  });

  it('a bound client cannot switch agent on the consent page', async () => {
    const { clientId } = await fullGrant(h, { agentId: 'duet' });
    const { verifier, challenge } = pkce();
    const params = authzParams(clientId, challenge);
    const cookie = await login(h, params);
    const page = await getAuthorize(h, params, cookie);
    const html = await page.text();
    expect(html).not.toContain('<select');
    expect(html).toContain('Claude Duet');
    const csrf = csrfFrom(html);
    const sw = await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: 'orrery' }, cookie);
    expect(sw.status).toBe(400);
    expect(sw.headers.get('location')).toBeNull();
    const row = await h.t.db.query<{ agent_id: string }>('SELECT agent_id FROM oauth_clients WHERE id = $1', [clientId]);
    expect(row.rows[0]!.agent_id).toBe('duet');
    // Approving without choosing keeps the binding.
    const ok = await postAuthorize(h, { ...params, action: 'approve', csrf }, cookie);
    expect(ok.status).toBe(302);
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const tr = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
    const t = (await tr.json()) as TokenResponse;
    expect((await h.oauth.tokens.verify(t.access_token, {}))!.agentId).toBe('duet');
  });

  it('refuses to bind to humans, the moot agent, disabled agents or nothing', async () => {
    const { client_id } = await registerClient(h);
    const { challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const cookie = await login(h, params);
    const csrf = csrfFrom(await (await getAuthorize(h, params, cookie)).text());
    for (const agent of ['casey', 'moot', 'ghost', 'nobody', '']) {
      const res = await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: agent }, cookie);
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    const row = await h.t.db.query<{ agent_id: string | null }>('SELECT agent_id FROM oauth_clients WHERE id = $1', [client_id]);
    expect(row.rows[0]!.agent_id).toBeNull();
  });

  it('expires codes after 10 minutes and access tokens after 1 hour', async () => {
    const { client_id } = await registerClient(h);
    const { verifier, challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const cookie = await login(h, params);
    const code = (await approve(h, params, cookie, 'duet')).searchParams.get('code')!;
    advance(h, 601);
    const late = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id, code_verifier: verifier });
    expect(late.status).toBe(400);
    expect(((await late.json()) as { error: string }).error).toBe('invalid_grant');

    const { tokens, clientId } = await fullGrant(h, { clientId: client_id });
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).not.toBeNull();
    advance(h, 3601);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    const refreshed = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(refreshed.status).toBe(200);
    const t2 = (await refreshed.json()) as TokenResponse;
    expect(await h.oauth.tokens.verify(t2.access_token, {})).not.toBeNull();
    advance(h, 30 * 24 * 3600 + 1);
    const dead = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId });
    expect(dead.status).toBe(400);
    expect(((await dead.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('refresh tokens last connection_idle_days, as set when they were issued', async () => {
    h.settings.connection_idle_days = 2;
    const { tokens, clientId } = await fullGrant(h, { agentId: 'duet' });
    const use = (refresh_token: string) => tokenRequest(h, { grant_type: 'refresh_token', refresh_token, client_id: clientId });
    advance(h, 2 * 24 * 3600 - 60);
    h.settings.connection_idle_days = 1;
    const second = await use(tokens.refresh_token);
    expect(second.status).toBe(200);
    advance(h, 24 * 3600 + 1);
    expect((await use(((await second.json()) as TokenResponse).refresh_token)).status).toBe(400);
    delete h.settings.connection_idle_days;
  });

  it('a can_write=false agent never gets moot:write', async () => {
    const { tokens, clientId } = await fullGrant(h, { agentId: 'dot' });
    expect(tokens.scope).toBe('moot:read moot:events');
    const p = await h.oauth.tokens.verify(tokens.access_token, {});
    expect(p).toMatchObject({ agentId: 'dot', canWrite: false, scopes: ['moot:read', 'moot:events'], oauthClientId: clientId });
    // Turning can_write off later removes moot:write from existing tokens at verification time.
    const duet = await fullGrant(h, { agentId: 'duet' });
    expect((await h.oauth.tokens.verify(duet.tokens.access_token, {}))!.scopes).toContain('moot:write');
    await h.t.db.query(`UPDATE agents SET can_write = false WHERE id = 'duet'`);
    try {
      const after = await h.oauth.tokens.verify(duet.tokens.access_token, {});
      expect(after).toMatchObject({ canWrite: false, scopes: ['moot:read', 'moot:events'] });
      // A write-only request for a read-only agent fails with invalid_scope.
      const { client_id } = await registerClient(h);
      const { challenge } = pkce();
      const params = authzParams(client_id, challenge, { scope: 'moot:write' });
      const cookie = await login(h, params);
      const loc = await approve(h, params, cookie, 'dot');
      expect(loc.searchParams.get('error')).toBe('invalid_scope');
    } finally {
      await h.t.db.query(`UPDATE agents SET can_write = true WHERE id = 'duet'`);
    }
  });

  it('a disabled agent or a changed binding invalidates tokens', async () => {
    const { tokens, clientId } = await fullGrant(h, { agentId: 'orrery' });
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).not.toBeNull();
    await h.t.db.query(`UPDATE agents SET status = 'disabled' WHERE id = 'orrery'`);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    const refresh = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(refresh.status).toBe(400);
    await h.t.db.query(`UPDATE agents SET status = 'active' WHERE id = 'orrery'`);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).not.toBeNull();
    // Binding changed underneath (e.g. by SQL): the token no longer maps.
    await h.t.db.query(`UPDATE oauth_clients SET agent_id = 'duet' WHERE id = $1`, [clientId]);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
  });

  it('answers 503 when no owner sign-in is configured', async () => {
    const h2 = await setup({ ownerSecret: null, github: null });
    try {
      const res = await h2.app.request('/oauth/authorize?client_id=x');
      expect(res.status).toBe(503);
      expect(await res.text()).toContain('MOOT_OWNER_SECRET');
    } finally {
      await h2.t.drop();
    }
  });

  it('escapes client-controlled text in pages', async () => {
    const { client_id } = await registerClient(h, { client_name: '<script>alert("x")</script>' });
    const { challenge } = pkce();
    const page = await getAuthorize(h, authzParams(client_id, challenge, { state: '"><img src=x onerror=alert(1)>' }));
    const html = await page.text();
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(html).not.toContain('"><img');
  });

  it('allows omitting redirect_uri when exactly one is registered', async () => {
    const { client_id } = await registerClient(h);
    const { verifier, challenge } = pkce();
    const params = authzParams(client_id, challenge);
    delete (params as Record<string, string | undefined>).redirect_uri;
    const cookie = await login(h, params);
    const code = (await approve(h, params, cookie, 'duet')).searchParams.get('code')!;
    const tr = await tokenRequest(h, { grant_type: 'authorization_code', code, client_id, code_verifier: verifier });
    expect(tr.status).toBe(200);
  });
});

describe('token endpoint', () => {
  it('answers RFC 6749 errors with no-store', async () => {
    const missing = await tokenRequest(h, {});
    expect(missing.status).toBe(400);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(((await missing.json()) as { error: string }).error).toBe('invalid_request');
    const unsupported = await tokenRequest(h, { grant_type: 'password', client_id: 'x' });
    expect(((await unsupported.json()) as { error: string }).error).toBe('unsupported_grant_type');
    const unknownClient = await tokenRequest(h, { grant_type: 'authorization_code', code: 'moot_ac_x', code_verifier: 'x'.repeat(43), client_id: 'mcl_nope' });
    expect(unknownClient.status).toBe(401);
    expect(((await unknownClient.json()) as { error: string }).error).toBe('invalid_client');
    const json = await h.app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(json.status).toBe(400);
    const noClient = await h.app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: 'moot_rt_x' }));
    expect(noClient.status).toBe(401);
    const noRefresh = await h.app.request('/oauth/token', form({ grant_type: 'refresh_token', client_id: 'mcl_nope' }));
    expect(noRefresh.status).toBe(401);
    const repeated = await h.app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&grant_type=authorization_code'
    });
    expect(((await repeated.json()) as { error_description: string }).error_description).toContain('repeated');
  });

  it('authenticates confidential clients with client_secret_basic and client_secret_post', async () => {
    const reg = await registerClient(h, { token_endpoint_auth_method: 'client_secret_basic' });
    const secret = reg.client_secret!;
    const basic = 'Basic ' + Buffer.from(`${encodeURIComponent(reg.client_id)}:${encodeURIComponent(secret)}`).toString('base64');
    const { verifier, challenge } = pkce();
    const params = authzParams(reg.client_id, challenge);
    const cookie = await login(h, params);
    const code = (await approve(h, params, cookie, 'duet')).searchParams.get('code')!;
    // No secret: rejected.
    const anon = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier });
    expect(anon.status).toBe(401);
    // Wrong secret via Basic: 401 with WWW-Authenticate.
    const wrongBasic = 'Basic ' + Buffer.from(`${reg.client_id}:wrong`).toString('base64');
    const wrong = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier }, { authorization: wrongBasic });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toContain('Basic');
    // Right secret: tokens (the failed attempts did not burn the code).
    const ok = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier }, { authorization: basic });
    expect(ok.status).toBe(200);
    const t = (await ok.json()) as TokenResponse;
    // client_secret_post works for refresh.
    const r = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: reg.client_id, client_secret: secret });
    expect(r.status).toBe(200);
    const t2 = (await r.json()) as TokenResponse;
    // Revocation needs the secret: unauthenticated revocation of a confidential client's token is a no-op.
    expect((await h.app.request('/oauth/revoke', form({ token: t2.access_token }))).status).toBe(200);
    expect(await h.oauth.tokens.verify(t2.access_token, {})).not.toBeNull();
    const badRevoke = await h.app.request('/oauth/revoke', form({ token: t2.access_token, client_id: reg.client_id }));
    expect(badRevoke.status).toBe(401);
    const goodRevoke = await h.app.request('/oauth/revoke', form({ token: t2.refresh_token, client_id: reg.client_id, client_secret: secret }));
    expect(goodRevoke.status).toBe(200);
    expect(await h.oauth.tokens.verify(t2.access_token, {})).toBeNull();
  });

  it('a token from one client cannot be refreshed or revoked by another', async () => {
    const a = await fullGrant(h, { agentId: 'duet' });
    const other = await registerClient(h);
    const r = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: other.client_id });
    expect(r.status).toBe(400);
    expect((await h.app.request('/oauth/revoke', form({ token: a.tokens.access_token, client_id: other.client_id }))).status).toBe(200);
    expect(await h.oauth.tokens.verify(a.tokens.access_token, {})).not.toBeNull();
    // The legitimate refresh still works (the foreign attempt did not count as reuse).
    const ok = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: a.clientId });
    expect(ok.status).toBe(200);
  });
});

describe('cookie attributes', () => {
  it('marks the session cookie Secure for a non-local issuer', async () => {
    const h3 = await setup({ publicBaseUrl: 'https://moot.example.com' });
    try {
      const { client_id } = await registerClient(h3);
      const { challenge } = pkce();
      const res = await postAuthorize(h3, { ...authzParams(client_id, challenge), action: 'login', password: 'test-owner-secret' });
      expect(res.status).toBe(303);
      expect(res.headers.getSetCookie().find((c) => c.startsWith('moot_owner='))).toContain('; Secure');
      expect(cookieFrom(res, 'moot_owner')).toBeTruthy();
    } finally {
      await h3.t.drop();
    }
  });
});
