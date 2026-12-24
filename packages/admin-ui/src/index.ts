import { Hono } from 'hono';
import { BASE_CSS } from './layout.js';
import { registerLogin } from './login.js';
import { MENTIONS_JS } from './mentions-script.js';
import { agentsPage } from './pages/agents.js';
import { approvalsPage } from './pages/approvals.js';
import { changesPage } from './pages/changes.js';
import { connectPage } from './pages/connect.js';
import { healthPage } from './pages/health.js';
import { keysPage } from './pages/keys.js';
import { settingsPage } from './pages/settings.js';
import { statsPage } from './pages/stats.js';
import { threadsPage } from './pages/threads.js';
import { pageRouter, redirect, type AdminPage, type AdminUiDeps } from './shell.js';

const PAGES: readonly AdminPage[] = [agentsPage, connectPage, approvalsPage, threadsPage, statsPage, healthPage, keysPage, settingsPage, changesPage];

export interface AdminUiModule {
  routes: Hono;
}

/**
 * The owner's admin pages under /admin (contracts/admin-ui.md). Everything answers 404 while no owner
 * sign-in is configured. /admin/v1 belongs to @moot/api, so no route here may match it.
 */
export function createAdminUi(deps: AdminUiDeps): AdminUiModule {
  const routes = new Hono();
  const css = [BASE_CSS, ...PAGES.map((p) => p.css ?? '')].join('\n');

  routes.get('/admin', (c) => {
    if (deps.owner.method() === null) return c.notFound();
    const { search } = new URL(c.req.url);
    return redirect(`/admin/agents${search}`);
  });
  routes.get('/admin/style.css', (c) => {
    if (deps.owner.method() === null) return c.notFound();
    return new Response(css, {
      headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' }
    });
  });
  routes.get('/admin/mentions.js', (c) => {
    if (deps.owner.method() === null) return c.notFound();
    return new Response(MENTIONS_JS, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' }
    });
  });
  registerLogin(routes, deps);
  for (const page of PAGES) page.register(pageRouter(routes, deps, page.nav), deps);
  return { routes };
}

export type { AdminPage, AdminUiDeps } from './shell.js';
