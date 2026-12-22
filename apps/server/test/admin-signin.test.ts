/** The admin pages behind the owner sign-in, through the whole composed app. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { silentLogger, testConfig, type MootConfig } from '@moot/shared';
import { buildApp, type MootApp } from '../src/app.js';

const ORIGIN = 'http://localhost:8080';
const cookieOf = (res: Response, name: string): string => {
  const c = res.headers.getSetCookie().find((v) => v.startsWith(`${name}=`));
  if (!c) throw new Error(`no ${name} cookie`);
  return c.split(';')[0]!;
};

describe('admin pages sign-in', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb('moot_admin_signin');
  });
  afterAll(async () => {
    await t?.drop();
  });

  const build = (over: Partial<MootConfig> = {}, fetchImpl?: typeof fetch): MootApp =>
    buildApp({ db: t.db, config: testConfig(over), logger: silentLogger, ...(fetchImpl ? { fetchImpl } : {}) });
  const get = (a: MootApp, path: string, headers: Record<string, string> = {}) => a.app.request(`${ORIGIN}${path}`, { headers });
  const post = (a: MootApp, path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    a.app.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, ...headers },
      body: new URLSearchParams(fields).toString()
    });

  it('opens /admin/agents after signing in with the password, until sign-out', async () => {
    const a = build();
    const signedOut = await get(a, '/admin/agents');
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get('location')).toBe('/admin/login?next=%2Fadmin%2Fagents');
    expect(await (await get(a, '/admin/login?next=%2Fadmin%2Fagents')).text()).toContain('name="password"');

    const wrong = await post(a, '/admin/login', { password: 'wrong', next: '/admin/agents' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.getSetCookie()).toEqual([]);

    const ok = await post(a, '/admin/login', { password: 'test-owner-secret', next: '/admin/agents' });
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe('/admin/agents');
    const cookie = cookieOf(ok, 'moot_admin');
    const page = await get(a, '/admin/agents', { cookie });
    expect(page.status).toBe(200);

    // Signing out needs the token from the page.
    expect((await post(a, '/admin/logout', {}, { cookie })).status).toBe(403);
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
    const out = await post(a, '/admin/logout', { csrf }, { cookie });
    expect(out.status).toBe(303);
    expect(out.headers.getSetCookie()[0]).toMatch(/^moot_admin=; Path=\/admin; .*Max-Age=0/);
  });

  it('refuses an agent token, and the session does not open the admin API', async () => {
    const a = build();
    await a.core.admin.createAgent({ ip: null }, { id: 'duet', display_name: 'Duet', provider: 'test', kind: 'agent' });
    const { token } = await a.core.admin.issueCredential({ ip: null }, 'duet', { label: 'test' });
    const bearer = { authorization: `Bearer ${token}` };
    expect((await get(a, '/v1/me', bearer)).status).toBe(200);
    for (const headers of [bearer, { cookie: `moot_admin=${token}` }]) {
      const res = await get(a, '/admin/agents', headers);
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toMatch(/^\/admin\/login/);
    }

    const cookie = cookieOf(await post(a, '/admin/login', { password: 'test-owner-secret' }), 'moot_admin');
    expect((await get(a, '/admin/v1/agents', { cookie })).status).toBe(401);
  });

  it('signs in through GitHub and ends password sessions once GitHub is configured', async () => {
    const byPassword = cookieOf(await post(build(), '/admin/login', { password: 'test-owner-secret' }), 'moot_admin');
    const fetchImpl = (async (url: string | URL | Request) =>
      String(url).includes('access_token') ? Response.json({ access_token: 'gho_faketoken' }) : Response.json({ login: 'OWNER' })) as typeof fetch;
    const a = build({ github: { clientId: 'id', clientSecret: 'secret', allowedLogin: 'owner' } }, fetchImpl);
    expect((await get(a, '/admin/agents', { cookie: byPassword })).status).toBe(303);
    const page = await (await get(a, '/admin/login')).text();
    expect(page).toContain('Sign in with GitHub');
    expect(page).not.toContain('name="password"');

    const start = await post(a, '/admin/login', { password: 'test-owner-secret', next: '/admin/agents' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await get(a, `/oauth/github/callback?code=c&state=${encodeURIComponent(state)}`, { cookie: cookieOf(start, 'moot_gh') });
    expect(cb.headers.get('location')).toBe('/admin/agents');
    expect((await get(a, '/admin/agents', { cookie: cookieOf(cb, 'moot_admin') })).status).toBe(200);
  });
});
