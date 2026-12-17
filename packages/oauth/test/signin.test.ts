import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  advance,
  approve,
  authzParams,
  cookieFrom,
  getAuthorize,
  pkce,
  postAuthorize,
  REDIRECT,
  registerClient,
  setup,
  tokenRequest,
  type Harness
} from './helpers.js';

describe('owner secret lockout', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterAll(async () => {
    await h.t.drop();
  });

  it('locks an IP for 15 minutes after 5 failures in 15 minutes', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const ip = '198.51.100.66';
    for (let i = 1; i <= 4; i++) {
      const res = await postAuthorize(h, { ...params, action: 'login', password: `wrong-${i}` }, undefined, ip);
      expect(res.status).toBe(401);
      expect(cookieFrom(res, 'moot_owner')).toBeNull();
      expect(await res.text()).toContain('not correct');
    }
    const fifth = await postAuthorize(h, { ...params, action: 'login', password: 'wrong-5' }, undefined, ip);
    expect(fifth.status).toBe(429);
    expect(h.audit.filter((e) => e.action === 'oauth.owner_login' && !e.ok).map((e) => e.error)).toEqual([
      'bad_secret',
      'bad_secret',
      'bad_secret',
      'bad_secret',
      'locked_out'
    ]);
    // Even the right secret is refused while locked.
    const locked = await postAuthorize(h, { ...params, action: 'login', password: 'test-owner-secret' }, undefined, ip);
    expect(locked.status).toBe(429);
    expect(cookieFrom(locked, 'moot_owner')).toBeNull();
    expect(await locked.text()).toContain('Too many failed sign-in attempts');
    // Other IPs are unaffected.
    const other = await postAuthorize(h, { ...params, action: 'login', password: 'test-owner-secret' }, undefined, '198.51.100.67');
    expect(other.status).toBe(303);
    // After 15 minutes the lock lifts.
    advance(h, 14 * 60);
    expect((await postAuthorize(h, { ...params, action: 'login', password: 'test-owner-secret' }, undefined, ip)).status).toBe(429);
    advance(h, 61);
    const ok = await postAuthorize(h, { ...params, action: 'login', password: 'test-owner-secret' }, undefined, ip);
    expect(ok.status).toBe(303);
    expect(cookieFrom(ok, 'moot_owner')).toBeTruthy();
    // Audit never contains the secret.
    for (const e of h.audit) expect(JSON.stringify(e)).not.toContain('wrong-');
  });

  it('failures spread over more than 15 minutes do not lock', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const ip = '198.51.100.68';
    for (let i = 0; i < 8; i++) {
      const res = await postAuthorize(h, { ...params, action: 'login', password: 'nope' }, undefined, ip);
      expect(res.status).toBe(401);
      advance(h, 4 * 60);
    }
  });
});

describe('GitHub sign-in', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup({ ownerSecret: null, github: { clientId: 'gh-client', clientSecret: 'gh-secret', allowedLogin: 'Casey-S' } });
  });
  afterAll(async () => {
    await h.t.drop();
  });

  function githubFake(login: string): (url: string, init?: RequestInit) => Response {
    return (url, init) => {
      if (url === 'https://github.com/login/oauth/access_token') {
        const body = new URLSearchParams(String(init?.body));
        expect(init?.method).toBe('POST');
        expect(body.get('client_id')).toBe('gh-client');
        expect(body.get('client_secret')).toBe('gh-secret');
        expect(body.get('redirect_uri')).toBe('http://localhost:8080/oauth/github/callback');
        if (body.get('code') !== 'gh-code') return Response.json({ error: 'bad_verification_code' });
        return Response.json({ access_token: 'gho_faketoken', token_type: 'bearer' });
      }
      if (url === 'https://api.github.com/user') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer gho_faketoken');
        return Response.json({ login, id: 1 });
      }
      return new Response('unexpected', { status: 404 });
    };
  }

  async function startGithub(params: Record<string, string>): Promise<{ state: string; nonceCookie: string }> {
    const page = await getAuthorize(h, params);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Sign in with GitHub');
    expect(html).not.toContain('name="password"');
    const res = await postAuthorize(h, { ...params, action: 'github' });
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(loc.searchParams.get('client_id')).toBe('gh-client');
    expect(loc.searchParams.get('redirect_uri')).toBe('http://localhost:8080/oauth/github/callback');
    const nonceCookie = cookieFrom(res, 'moot_gh')!;
    expect(nonceCookie).toBeTruthy();
    return { state: loc.searchParams.get('state')!, nonceCookie };
  }

  it('signs in the allowed login (case-insensitive) and completes the flow', async () => {
    const { client_id } = await registerClient(h);
    const { verifier, challenge } = pkce();
    const params = authzParams(client_id, challenge);
    const { state, nonceCookie } = await startGithub(params);
    h.setFetch(githubFake('casey-s'));
    const cb = await h.app.request(`/oauth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`, { headers: { cookie: nonceCookie } });
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe(`/oauth/authorize?${new URLSearchParams(params).toString()}`);
    const session = cookieFrom(cb, 'moot_owner')!;
    expect(session).toBeTruthy();
    expect(h.audit.some((e) => e.action === 'oauth.owner_login' && e.target === 'github' && e.ok)).toBe(true);
    for (const e of h.audit) expect(JSON.stringify(e)).not.toContain('gho_');

    const loc = await approve(h, params, session, 'duet');
    const code = loc.searchParams.get('code')!;
    const tr = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id, code_verifier: verifier });
    expect(tr.status).toBe(200);
  });

  it('refuses any other GitHub login', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const { state, nonceCookie } = await startGithub(params);
    h.setFetch(githubFake('someone-else'));
    const cb = await h.app.request(`/oauth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`, { headers: { cookie: nonceCookie } });
    expect(cb.status).toBe(403);
    expect(cookieFrom(cb, 'moot_owner')).toBeNull();
    expect(await cb.text()).toContain('not allowed');
    expect(h.audit.some((e) => e.action === 'oauth.owner_login' && !e.ok && e.error === 'github_login_not_allowed')).toBe(true);
  });

  it('rejects a forged or replayed state and a missing nonce cookie', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const { state, nonceCookie } = await startGithub(params);
    h.setFetch(githubFake('casey-s'));
    const noCookie = await h.app.request(`/oauth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`);
    expect(noCookie.status).toBe(400);
    const forged = await h.app.request(`/oauth/github/callback?code=gh-code&state=${encodeURIComponent(state.slice(0, -2) + 'xx')}`, {
      headers: { cookie: nonceCookie }
    });
    expect(forged.status).toBe(400);
    const other = await startGithub(params);
    const mixed = await h.app.request(`/oauth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`, { headers: { cookie: other.nonceCookie } });
    expect(mixed.status).toBe(400);
    advance(h, 11 * 60);
    const expired = await h.app.request(`/oauth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`, { headers: { cookie: nonceCookie } });
    expect(expired.status).toBe(400);
  });

  it('reports a failed code exchange without a session', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const { state, nonceCookie } = await startGithub(params);
    h.setFetch(githubFake('casey-s'));
    const cb = await h.app.request(`/oauth/github/callback?code=bad-code&state=${encodeURIComponent(state)}`, { headers: { cookie: nonceCookie } });
    expect(cb.status).toBe(502);
    expect(cookieFrom(cb, 'moot_owner')).toBeNull();
  });

  it('owner secret sign-in is refused when only GitHub is configured', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const res = await postAuthorize(h, { ...params, action: 'login', password: 'test-owner-secret' });
    expect(res.status).toBe(400);
    expect(cookieFrom(res, 'moot_owner')).toBeNull();
  });
});
