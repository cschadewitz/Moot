import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger, type MootConfig, type OwnerAuth } from '@moot/shared';
import { createOAuth } from '../src/index.js';
import { adminReturnPath } from '../src/owner.js';
import { SessionManager } from '../src/session.js';
import { advance, authzParams, cookieFrom, DEFAULT_IP, getAuthorize, login, pkce, postAuthorize, registerClient, setup, type Harness } from './helpers.js';

const PASSWORD = 'test-owner-secret';
const GITHUB = { clientId: 'gh-client', clientSecret: 'gh-secret', allowedLogin: 'Casey-S' };

/** "name=value" from Set-Cookie headers. */
const pair = (setCookies: string[], name: string): string => setCookies.find((c) => c.startsWith(`${name}=`))!.split(';')[0]!;

/** The same database and clock with other settings, as after a restart. */
function reconfigured(h: Harness, overrides: Partial<MootConfig>): OwnerAuth {
  return createOAuth({
    db: h.t.db,
    config: { ...h.config, ...overrides },
    logger: silentLogger,
    audit: { record: async () => {} },
    agents: h.agents,
    clock: () => h.clock.now
  }).owner;
}

async function signIn(h: Harness): Promise<string> {
  const r = await h.oauth.owner.signInWithPassword({ password: PASSWORD, ip: DEFAULT_IP });
  if (!r.ok) throw new Error(r.message);
  return pair(r.setCookies, 'moot_admin');
}

describe('admin return path', () => {
  it('keeps paths under /admin', () => {
    for (const p of ['/admin', '/admin/agents', '/admin/threads/thr_1?ok=a%20b', '/admin?x=1']) expect(adminReturnPath(p)).toBe(p);
    expect(adminReturnPath('/admin/a/../agents')).toBe('/admin/agents');
  });

  it('falls back to /admin for anything else', () => {
    for (const p of [
      '',
      '/',
      'admin',
      '/administrator',
      '/oauth/authorize',
      'https://evil.example/admin',
      '//evil.example/admin',
      '/admin/..//evil.example',
      '/admin/../oauth/authorize',
      '/admin/%2e%2e//evil.example',
      '/admin/%2E%2E/v1/me',
      '/admin\\..\\evil',
      '/\\evil.example/admin',
      '/admin/\r\nset-cookie: a=b',
      '/admin/\tx',
      ' /admin/agents',
      '/admin/v1/agents',
      '/admin/login',
      '/admin/x/../logout',
      `/admin/${'a'.repeat(2001)}`,
      `/admin/${'\u4e00'.repeat(1000)}`
    ]) {
      expect(adminReturnPath(p), JSON.stringify(p)).toBe('/admin');
    }
  });
});

describe('sign-in method', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterAll(async () => {
    await h?.t.drop();
  });

  it('is GitHub when configured, else the password, else none', async () => {
    expect(h.oauth.owner.method()).toBe('password');
    expect(h.oauth.owner.startGithubSignIn('/admin')).toBeNull();

    const github = reconfigured(h, { github: GITHUB });
    expect(github.method()).toBe('github');
    // The right password does not help once GitHub is configured.
    expect(await github.signInWithPassword({ password: PASSWORD, ip: DEFAULT_IP })).toMatchObject({ ok: false, status: 400 });

    const none = reconfigured(h, { ownerSecret: null });
    expect(none.method()).toBeNull();
    expect(none.startGithubSignIn('/admin')).toBeNull();
    for (const password of ['', 'null', PASSWORD]) {
      expect(await none.signInWithPassword({ password, ip: DEFAULT_IP })).toMatchObject({ ok: false, status: 400 });
    }
  });

  it('ends a session when its method is no longer the current one', async () => {
    const cookie = await signIn(h);
    expect(h.oauth.owner.session(cookie)).not.toBeNull();
    expect(reconfigured(h, { github: GITHUB }).session(cookie)).toBeNull();
    expect(reconfigured(h, { ownerSecret: null }).session(cookie)).toBeNull();

    const sessions = new SessionManager({ ...h.config, github: GITHUB });
    const byGithub = pair([sessions.createAdmin('github', h.clock.now)], 'moot_admin');
    expect(reconfigured(h, { github: GITHUB }).session(byGithub)).toMatchObject({ method: 'github' });
    expect(h.oauth.owner.session(byGithub)).toBeNull();
  });

  it('ends a session when the owner behind the same method changes', async () => {
    const byPassword = await signIn(h);
    expect(reconfigured(h, {}).session(byPassword)).not.toBeNull();
    expect(reconfigured(h, { ownerSecret: 'a-new-password' }).session(byPassword)).toBeNull();

    const byGithub = pair([new SessionManager({ ...h.config, github: GITHUB }).createAdmin('github', h.clock.now)], 'moot_admin');
    expect(reconfigured(h, { github: { ...GITHUB, allowedLogin: 'casey-s' }, ownerSecret: 'a-new-password' }).session(byGithub)).not.toBeNull();
    for (const change of [{ allowedLogin: 'someone-else' }, { clientId: 'other-app' }, { clientSecret: 'new-secret' }]) {
      expect(reconfigured(h, { github: { ...GITHUB, ...change } }).session(byGithub), JSON.stringify(change)).toBeNull();
    }
  });

  it('ends authorize-page sessions on any owner change', () => {
    const config = { ...h.config, github: GITHUB };
    const { value } = new SessionManager(config).create(h.clock.now);
    expect(new SessionManager(config).verify(value, h.clock.now)).toBe(value);
    for (const change of [{ ownerSecret: 'a-new-password' }, { ownerSecret: null }, { github: null }, { github: { ...GITHUB, allowedLogin: 'someone-else' } }]) {
      expect(new SessionManager({ ...config, ...change }).verify(value, h.clock.now), JSON.stringify(change)).toBeNull();
    }
  });
});

describe('admin session', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterAll(async () => {
    await h?.t.drop();
  });

  it('sets a host-only cookie for /admin and audits the sign-in', async () => {
    const r = await h.oauth.owner.signInWithPassword({ password: PASSWORD, ip: DEFAULT_IP });
    expect(r.ok && r.setCookies).toHaveLength(1);
    const setCookie = r.ok ? r.setCookies[0]! : '';
    expect(setCookie).toMatch(/^moot_admin=[\w.-]+; Path=\/admin; HttpOnly; SameSite=Lax; Max-Age=43200$/);
    expect(h.audit.at(-1)).toMatchObject({ action: 'oauth.owner_login', target: 'admin:password', ok: true, ip: DEFAULT_IP });
    expect(h.oauth.owner.signOut()).toEqual(['moot_admin=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0']);
  });

  it('marks the cookies Secure on a public origin', async () => {
    const pub = { publicBaseUrl: 'https://moot.example.com' };
    const r = await reconfigured(h, pub).signInWithPassword({ password: PASSWORD, ip: DEFAULT_IP });
    expect(r.ok && r.setCookies[0]).toMatch(/; Secure$/);
    expect(reconfigured(h, pub).signOut()[0]).toMatch(/; Secure$/);
    expect(reconfigured(h, { ...pub, github: GITHUB }).startGithubSignIn('/admin')!.setCookies[0]).toMatch(/; Path=\/oauth; .*; Secure$/);
  });

  it('lasts 12 hours', async () => {
    const cookie = await signIn(h);
    const s = h.oauth.owner.session(`other=1; ${cookie}`)!;
    expect(s).toMatchObject({ method: 'password', expiresAt: new Date(h.clock.now.getTime() + 12 * 3600_000).toISOString() });
    advance(h, 12 * 3600 - 1);
    expect(h.oauth.owner.session(cookie)).not.toBeNull();
    advance(h, 1);
    expect(h.oauth.owner.session(cookie)).toBeNull();
    expect(h.oauth.owner.checkCsrf(cookie, s.csrf)).toBe(false);
  });

  it('refuses missing, altered and foreign cookies', async () => {
    const cookie = await signIn(h);
    const [body, mac] = cookie.slice('moot_admin='.length).split('.') as [string, string];
    const longer = Buffer.from(JSON.stringify({ exp: 9999999999, sid: 'x', method: 'password' })).toString('base64url');
    for (const c of [null, undefined, '', 'moot_admin=', 'moot_admin=x', `moot_admin=${body}`, `moot_admin=${body}.`, `moot_admin=${longer}.${mac}`]) {
      expect(h.oauth.owner.session(c)).toBeNull();
    }
    expect(reconfigured(h, { sessionSecret: 'another-secret' }).session(cookie)).toBeNull();
  });

  it('is not interchangeable with the authorize page session, in either direction', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const ownerCookie = await login(h, params);
    expect(h.oauth.owner.session(ownerCookie)).toBeNull();
    expect(h.oauth.owner.session(ownerCookie.replace('moot_owner=', 'moot_admin='))).toBeNull();

    const adminCookie = await signIn(h);
    for (const c of [adminCookie, adminCookie.replace('moot_admin=', 'moot_owner=')]) {
      expect(await (await getAuthorize(h, params, c)).text()).toContain('name="password"');
      expect((await postAuthorize(h, { ...params, action: 'approve', agent_id: 'duet', csrf: 'x' }, c)).status).toBe(401);
    }
  });

  it('ties CSRF tokens to one session', async () => {
    const a = await signIn(h);
    const b = await signIn(h);
    const { owner } = h.oauth;
    const csrf = owner.session(a)!.csrf;
    expect(owner.checkCsrf(a, csrf)).toBe(true);
    expect(owner.checkCsrf(b, csrf)).toBe(false);
    expect(owner.checkCsrf(null, csrf)).toBe(false);
    for (const t of [null, undefined, '', 'x', `${csrf}x`]) expect(owner.checkCsrf(a, t)).toBe(false);
    // The authorize page's tokens use another label.
    const sessions = new SessionManager({ ...h.config, github: GITHUB });
    expect(owner.checkCsrf(a, sessions.csrfToken(a.slice('moot_admin='.length), ''))).toBe(false);
  });
});

describe('admin password lockout', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterAll(async () => {
    await h?.t.drop();
  });
  const attempt = (password: string, ip: string) => h.oauth.owner.signInWithPassword({ password, ip });

  it('counts failures together with the authorize page and locks both', async () => {
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const ip = '198.51.100.80';
    for (let i = 0; i < 2; i++) expect(await attempt('wrong', ip)).toMatchObject({ ok: false, status: 401 });
    for (let i = 0; i < 2; i++) expect((await postAuthorize(h, { ...params, action: 'login', password: 'wrong' }, undefined, ip)).status).toBe(401);
    expect(await attempt('wrong', ip)).toMatchObject({ ok: false, status: 429, message: expect.stringContaining('15 minutes') });
    expect(h.audit.filter((e) => e.ip === ip).map((e) => [e.target, e.error])).toEqual([
      ['admin:password', 'bad_secret'],
      ['admin:password', 'bad_secret'],
      ['owner_secret', 'bad_secret'],
      ['owner_secret', 'bad_secret'],
      ['admin:password', 'locked_out']
    ]);
    // The right password is refused on both while locked; another address is not affected.
    expect(await attempt(PASSWORD, ip)).toMatchObject({ ok: false, status: 429 });
    expect((await postAuthorize(h, { ...params, action: 'login', password: PASSWORD }, undefined, ip)).status).toBe(429);
    expect((await attempt(PASSWORD, '198.51.100.81')).ok).toBe(true);
    // Once it lifts, the full number of tries is available again.
    advance(h, 15 * 60);
    for (let i = 0; i < 4; i++) expect(await attempt('wrong', ip)).toMatchObject({ status: 401 });
    expect((await attempt(PASSWORD, ip)).ok).toBe(true);
    // A success clears the count.
    expect(await attempt('wrong', ip)).toMatchObject({ status: 401 });
  });

  it('gives attempts sent at the same time no more tries than the limit', async () => {
    const ip = '198.51.100.82';
    const results = await Promise.all(Array.from({ length: 20 }, () => attempt('wrong', ip)));
    expect(results.filter((r) => !r.ok && r.status === 401).length).toBeLessThan(5);
    expect(await attempt(PASSWORD, ip)).toMatchObject({ ok: false, status: 429 });
  });
});

describe('admin GitHub sign-in', () => {
  let h: Harness;
  let login: string;
  beforeAll(async () => {
    h = await setup({ github: GITHUB });
    h.setFetch((url) =>
      url === 'https://github.com/login/oauth/access_token'
        ? Response.json({ access_token: 'gho_faketoken' })
        : url === 'https://api.github.com/user'
          ? Response.json({ login })
          : new Response('unexpected', { status: 404 })
    );
  });
  afterAll(async () => {
    await h?.t.drop();
  });

  function start(returnTo = '/admin/agents?q=1'): { state: string; nonce: string } {
    const r = h.oauth.owner.startGithubSignIn(returnTo)!;
    const u = new URL(r.location);
    expect(u.origin + u.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: 'gh-client',
      redirect_uri: 'http://localhost:8080/oauth/github/callback',
      allow_signup: 'false'
    });
    expect(r.setCookies).toHaveLength(1);
    // Set under /admin/login, read by the callback.
    expect(r.setCookies[0]).toMatch(/^moot_gh=[\w-]+; Path=\/oauth; HttpOnly; SameSite=Lax; Max-Age=600$/);
    return { state: u.searchParams.get('state')!, nonce: pair(r.setCookies, 'moot_gh') };
  }
  const callback = (state: string, cookie?: string, query = 'code=gh-code'): Promise<Response> =>
    Promise.resolve(h.app.request(`/oauth/github/callback?${query}&state=${encodeURIComponent(state)}`, { headers: cookie ? { cookie } : {} }));

  it('signs in to the admin pages only and returns to the page', async () => {
    login = 'casey-s';
    const { state, nonce } = start();
    const res = await callback(state, nonce);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/agents?q=1');
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies.find((c) => c.startsWith('moot_admin='))).toMatch(/; Path=\/admin; HttpOnly; SameSite=Lax; Max-Age=43200$/);
    expect(cookies).toContain('moot_gh=; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=0');
    expect(h.oauth.owner.session(cookieFrom(res, 'moot_admin'))).toMatchObject({ method: 'github' });
    expect(h.audit.at(-1)).toMatchObject({ action: 'oauth.owner_login', target: 'admin:github', ok: true });
  });

  it('gives no admin session for a state made by the authorize page', async () => {
    login = 'casey-s';
    const { client_id } = await registerClient(h);
    const params = authzParams(client_id, pkce().challenge);
    const res = await postAuthorize(h, { ...params, action: 'github' });
    const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
    const cb = await callback(state, cookieFrom(res, 'moot_gh')!);
    expect(cb.headers.get('location')).toMatch(/^\/oauth\/authorize\?/);
    expect(cookieFrom(cb, 'moot_owner')).toBeTruthy();
    expect(cookieFrom(cb, 'moot_admin')).toBeNull();
  });

  it('refuses a state with a changed surface, another nonce, no nonce, or past its expiry', async () => {
    login = 'casey-s';
    const { state, nonce } = start();
    const [body, mac] = state.split('.') as [string, string];
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
    const swapped = Buffer.from(JSON.stringify({ ...payload, t: { surface: 'authorize', query: '' } })).toString('base64url');
    const before = h.fetchCalls.length;
    for (const [s, c] of [
      [`${swapped}.${mac}`, nonce],
      [state, start().nonce],
      [state, 'moot_gh='],
      [state, undefined],
      // Another signed value is not a state.
      [pair([new SessionManager({ ...h.config, github: GITHUB }).createAdmin('github', h.clock.now)], 'moot_admin').slice(11), nonce]
    ] as const) {
      const res = await callback(s, c);
      expect(res.status).toBe(400);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    advance(h, 601);
    expect((await callback(state, nonce)).status).toBe(400);
    expect(h.fetchCalls.length).toBe(before);
  });

  it('checks the return path at the start and again in the callback', async () => {
    login = 'casey-s';
    const outside = start('//evil.example/admin');
    expect((await callback(outside.state, outside.nonce)).headers.get('location')).toBe('/admin');

    const sessions = new SessionManager({ ...h.config, github: GITHUB });
    const signed = sessions.githubState({ surface: 'admin', returnTo: 'https://evil.example/' }, h.clock.now);
    expect((await callback(signed.state, pair([signed.setCookie], 'moot_gh'))).headers.get('location')).toBe('/admin');
  });

  it('gives no session to another account, on cancel or on a failed exchange, and clears the nonce', async () => {
    login = 'someone-else';
    const other = start();
    const denied = await callback(other.state, other.nonce);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain('not allowed to open the admin pages');
    expect(h.audit.at(-1)).toMatchObject({ target: 'admin:github', ok: false, error: 'github_login_not_allowed' });

    const cancel = start();
    const cancelled = await callback(cancel.state, cancel.nonce, 'error=access_denied');
    expect(cancelled.status).toBe(403);

    login = '';
    const fail = start();
    const failed = await callback(fail.state, fail.nonce);
    expect(failed.status).toBe(502);
    expect(h.audit.at(-1)).toMatchObject({ target: 'admin:github', ok: false, error: 'github_user_failed' });
    for (const r of [denied, cancelled, failed]) expect(r.headers.getSetCookie()).toEqual(['moot_gh=; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=0']);
  });
});
