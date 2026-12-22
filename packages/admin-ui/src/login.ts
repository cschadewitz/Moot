import type { Hono } from 'hono';
import { html } from './html.js';
import { layout } from './layout.js';
import { clientIp, errorPage, readForm, redirect, respond, safeAdminPath, type AdminUiDeps } from './shell.js';

/** /admin/login and /admin/logout. The sign-in itself belongs to OwnerAuth (@moot/oauth). */
export function registerLogin(routes: Hono, deps: AdminUiDeps): void {
  const { config, owner } = deps;

  function loginPage(status: number, next: string, error: string | null): Response {
    const field = html`<input type="hidden" name="next" value="${next}">`;
    const body =
      owner.method() === 'github'
        ? html`<form method="post" action="/admin/login">${field}<button class="primary">Sign in with GitHub</button></form>`
        : html`<form method="post" action="/admin/login">${field}
<label for="password">Owner password</label>
<input type="password" id="password" name="password" autocomplete="current-password" required autofocus>
<p><button class="primary">Sign in</button></p></form>`;
    return respond(status, layout({ title: 'Sign in', nav: null, body, notice: error === null ? null : { kind: 'error', text: error } }));
  }

  routes.get('/admin/login', (c) => {
    if (owner.method() === null) return c.notFound();
    const next = safeAdminPath(c.req.query('next')) ?? '/admin';
    return owner.session(c.req.header('cookie')) ? redirect(next) : loginPage(200, next, null);
  });

  routes.post('/admin/login', async (c) => {
    const method = owner.method();
    if (method === null) return c.notFound();
    const form = await readForm(c, config);
    if (!form) return loginPage(400, '/admin', 'The form could not be read. Try again.');
    const next = safeAdminPath(form.get('next')) ?? '/admin';
    if (method === 'github') {
      const start = owner.startGithubSignIn(next);
      return start ? redirect(start.location, start.setCookies) : loginPage(400, next, 'GitHub sign-in is not available.');
    }
    const r = await owner.signInWithPassword({ password: form.get('password') ?? '', ip: clientIp(c, config) });
    return r.ok ? redirect(next, r.setCookies) : loginPage(r.status, next, r.message);
  });

  routes.post('/admin/logout', async (c) => {
    if (owner.method() === null) return c.notFound();
    const cookie = c.req.header('cookie');
    const form = await readForm(c, config);
    if (owner.session(cookie) && !owner.checkCsrf(cookie, form?.get('csrf'))) {
      return errorPage(403, 'Form rejected', 'Go back, reload the page and sign out again.');
    }
    return redirect('/admin/login', owner.signOut());
  });
}
