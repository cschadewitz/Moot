import { MootError } from '@moot/shared';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { html } from '../src/html.js';
import { pageRouter, safeAdminPath, type AdminUiDeps } from '../src/shell.js';
import { testConfig, silentLogger } from '@moot/shared';
import { COOKIE, CSRF, fakeOwner, PASSWORD, ui } from './helpers.js';

describe('html', () => {
  it('escapes values, keeps Html, joins arrays and drops empty values', () => {
    const evil = `<img src=x onerror="a('b')">`;
    expect(html`<p title="${evil}">${evil}${null}${false}${[html`<b>${1}</b>`, '&']}</p>`.text).toBe(
      '<p title="&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;">&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;<b>1</b>&amp;</p>'
    );
  });
});

describe('sign-in', () => {
  it('answers 404 everywhere when no sign-in is configured', async () => {
    const { get, post } = ui({ owner: fakeOwner(null) });
    for (const p of ['/admin', '/admin/login', '/admin/agents', '/admin/style.css']) expect((await get(p)).status).toBe(404);
    for (const p of ['/admin/login', '/admin/logout']) expect((await post(p)).status).toBe(404);
  });

  it('sends a signed-out visitor to sign in and back again', async () => {
    const { get, post } = ui();
    const r = await get('/admin/health?x=1', { signedOut: true });
    expect(r.headers.get('location')).toBe('/admin/login?next=%2Fadmin%2Fhealth%3Fx%3D1');
    const wrong = await post('/admin/login', { password: 'no', next: '/admin/health' }, { signedOut: true });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain('That password is not correct.');
    const ok = await post('/admin/login', { password: PASSWORD, next: '/admin/health' }, { signedOut: true });
    expect([ok.status, ok.headers.get('location')]).toEqual([303, '/admin/health']);
    expect(ok.headers.get('set-cookie')).toContain(COOKIE);
  });

  it('starts GitHub sign-in when that is the method', async () => {
    const { get, post } = ui({ owner: fakeOwner('github') });
    const page = await (await get('/admin/login', { signedOut: true })).text();
    expect(page).toContain('Sign in with GitHub');
    expect(page).not.toContain('type="password"');
    const r = await post('/admin/login', { next: '/admin/stats' }, { signedOut: true });
    expect(r.headers.get('location')).toBe('https://github.com/login/oauth/authorize?state=%2Fadmin%2Fstats');
  });

  it('only returns to admin pages', () => {
    expect(safeAdminPath('/admin/threads?kind=group')).toBe('/admin/threads?kind=group');
    for (const bad of ['//evil.example', 'https://evil.example/admin', '/admin/../oauth/authorize', '/administrator', '/admin\\@evil.example', '/admin/v1/agents', '/admin/login', '']) {
      expect(safeAdminPath(bad), bad).toBeNull();
    }
  });

  it('signs out only with the CSRF token', async () => {
    const { post } = ui();
    expect((await post('/admin/logout', { csrf: 'wrong' })).status).toBe(403);
    const r = await post('/admin/logout');
    expect([r.status, r.headers.get('location')]).toEqual([303, '/admin/login']);
    expect(r.headers.get('set-cookie')).toContain('Max-Age=0');
  });
});

describe('pageRouter', () => {
  function setup() {
    const calls: string[] = [];
    const deps = { config: testConfig(), logger: silentLogger, owner: fakeOwner() } as AdminUiDeps;
    const app = new Hono();
    const router = pageRouter(app, deps, 'agents');
    router.get('/admin/thing', async () => ({ title: 'A <b>thing</b>', body: html`<p>body</p>` }));
    router.post('/admin/thing', async ({ form, actx }) => {
      calls.push(`${actx.actor} ${form.get('v')}`);
      if (form.get('v') === 'bad') throw new MootError('invalid_request', 'v is bad');
      if (form.get('v') === 'crash') throw new Error('secret detail');
      return { to: '/admin/thing', notice: 'Saved.' };
    });
    const send = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
      app.request('http://localhost:8080/admin/thing', {
        method: 'POST',
        headers: { cookie: COOKIE, 'content-type': 'application/x-www-form-urlencoded', referer: 'http://localhost:8080/admin/thing?ok=old', ...headers },
        body: new URLSearchParams(fields).toString()
      });
    return { app, calls, send };
  }

  it('renders the page with its notice, escaped, under a strict policy', async () => {
    const { app } = setup();
    const r = await app.request('http://localhost:8080/admin/thing?ok=%3Cscript%3E', { headers: { cookie: COOKIE } });
    const text = await r.text();
    expect(text).toContain('<h1>A &lt;b&gt;thing&lt;/b&gt;</h1>');
    expect(text).toContain('&lt;script&gt;');
    expect(text).toContain('aria-current="page"');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('runs a form only with a session, the CSRF token and this origin', async () => {
    const { send, calls } = setup();
    expect((await send({ csrf: CSRF, v: '1' }, { cookie: '' })).status).toBe(401);
    expect((await send({ v: '1' })).status).toBe(403);
    expect((await send({ csrf: CSRF, v: '1' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await send({ csrf: CSRF, v: '1' }, { 'content-type': 'text/plain' })).status).toBe(403);
    expect(calls).toEqual([]);
    const ok = await send({ csrf: CSRF, v: '1' }, { origin: 'http://localhost:8080' });
    expect([ok.status, ok.headers.get('location')]).toEqual([303, '/admin/thing?ok=Saved.']);
    expect(calls).toEqual(['owner:password 1']);
  });

  it('returns errors to the page the form came from, without internal details', async () => {
    const { send } = setup();
    expect((await send({ csrf: CSRF, v: 'bad' })).headers.get('location')).toBe('/admin/thing?error=v+is+bad');
    const crash = (await send({ csrf: CSRF, v: 'crash' })).headers.get('location');
    expect(crash).toContain('/admin/thing?error=Something+went+wrong');
    expect(crash).not.toContain('secret');
    expect((await send({ csrf: CSRF, v: 'bad' }, { referer: 'https://evil.example/admin/x' })).headers.get('location')).toBe('/admin?error=v+is+bad');
  });
});
