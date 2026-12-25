/**
 * Sign-in guard, form handling and responses for the admin pages (contracts/admin-ui.md).
 * Pages register through `PageRouter`, so none of them can forget the session or CSRF check.
 */
import {
  isMootError,
  resolveClientIp,
  type AdminContext,
  type ApprovalAdmin,
  type CoreAdmin,
  type HealthService,
  type KeyAdmin,
  type Logger,
  type MootConfig,
  type OAuthClientAdmin,
  type OwnerAuth,
  type OwnerSession,
  type SettingsService,
  type StatsService
} from '@moot/shared';
import type { Context, Hono } from 'hono';
import { html, type Html } from './html.js';
import { layout, type NavId } from './layout.js';

export interface AdminUiDeps {
  config: MootConfig;
  logger: Logger;
  owner: OwnerAuth;
  core: CoreAdmin;
  oauth: OAuthClientAdmin;
  settings: SettingsService;
  stats: StatsService;
  health: HealthService;
  approvals: ApprovalAdmin;
  keys: KeyAdmin;
}

const MAX_FORM_BYTES = 128 * 1024;

export interface PageRequest {
  c: Context;
  session: OwnerSession;
  /** Pass to every service call. */
  actx: AdminContext;
  /** Path parameter. */
  param(name: string): string;
  /** Query parameter, or undefined when absent or empty. */
  query(name: string): string | undefined;
}
export interface FormRequest extends PageRequest {
  form: URLSearchParams;
}

export interface PageResult {
  title: string;
  body: Html;
  status?: number;
  /** Load /admin/mentions.js, the only script there is. Every other page allows none. */
  mentions?: boolean;
}
/** After a form: go to `to` (a path under /admin) and show `notice` there once. */
export interface FormResult {
  to: string;
  notice?: string;
}

export interface PageRouter {
  get(path: string, handler: (r: PageRequest) => Promise<PageResult>): void;
  /**
   * A form post. A MootError goes back to `errorTo` (default: the page that sent the form) with its message.
   */
  post(path: string, handler: (r: FormRequest) => Promise<FormResult>, opts?: { errorTo?: (r: FormRequest) => string }): void;
}

/** One admin page (or group of pages) under a navigation entry. */
export interface AdminPage {
  nav: NavId;
  css?: string;
  register(router: PageRouter, deps: AdminUiDeps): void;
}

export function headers(extra: Record<string, string> = {}): Headers {
  return new Headers({
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy':
      "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'cache-control': 'no-store',
    ...extra
  });
}

export function respond(status: number, page: Html, script = false): Response {
  const h = headers();
  if (script) h.set('content-security-policy', `${h.get('content-security-policy')!}; script-src 'self'`);
  return new Response(page.text, { status, headers: h });
}

export function redirect(location: string, setCookies: readonly string[] = []): Response {
  const h = headers({ location });
  for (const v of setCookies) h.append('set-cookie', v);
  return new Response(null, { status: 303, headers: h });
}

/** A path on the admin pages, or null: never redirect anywhere else. */
export function safeAdminPath(v: string | null | undefined): string | null {
  if (!v || v.length > 2000 || !/^\/admin(?:[/?][^\\\s]*)?$/.test(v)) return null;
  const u = new URL(v, 'http://moot.invalid');
  return u.origin === 'http://moot.invalid' && /^\/admin(\/|$)/.test(u.pathname) && !/^\/admin\/(v1|login|logout)(\/|$)/.test(u.pathname)
    ? u.pathname + u.search
    : null;
}

function withNotice(path: string, kind: 'ok' | 'error', text: string): string {
  const u = new URL(path, 'http://moot.invalid');
  u.searchParams.delete('ok');
  u.searchParams.delete('error');
  u.searchParams.set(kind, text.slice(0, 500));
  return u.pathname + u.search;
}

export function clientIp(c: Context, config: MootConfig): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return resolveClientIp(c.req.raw.headers, env?.incoming?.socket?.remoteAddress ?? null, config.trustProxy);
}

/** The form's fields, or null when it is not a small urlencoded form from this site. */
export async function readForm(c: Context, config: MootConfig): Promise<URLSearchParams | null> {
  const origin = c.req.header('origin');
  if (origin !== undefined && origin !== new URL(config.publicBaseUrl).origin) return null;
  if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(c.req.header('content-type') ?? '')) return null;
  if (Number(c.req.header('content-length') ?? 0) > MAX_FORM_BYTES) return null;
  const bytes = await c.req.raw.arrayBuffer();
  return bytes.byteLength > MAX_FORM_BYTES ? null : new URLSearchParams(new TextDecoder().decode(bytes));
}

export function errorPage(status: number, title: string, text: string, csrf?: string): Response {
  return respond(status, layout({ title, nav: null, body: textBody(text), ...(csrf !== undefined ? { csrf } : {}) }));
}
const textBody = (text: string): Html => html`<p>${text}</p>`;

export function pageRouter(routes: Hono, deps: AdminUiDeps, nav: NavId): PageRouter {
  const { config, logger, owner } = deps;

  function request(c: Context, session: OwnerSession): PageRequest {
    return {
      c,
      session,
      actx: { ip: clientIp(c, config), actor: `owner:${session.method}` },
      param: (name) => c.req.param(name) ?? '',
      query: (name) => c.req.query(name) || undefined
    };
  }
  function logUnexpected(c: Context, e: unknown): void {
    logger.error('admin page failed', { path: c.req.path, err: e instanceof Error ? e.message : String(e) });
  }

  return {
    get(path, handler) {
      routes.get(path, async (c) => {
        if (owner.method() === null) return c.notFound();
        const session = owner.session(c.req.header('cookie'));
        if (!session) {
          const u = new URL(c.req.url);
          return redirect(`/admin/login?next=${encodeURIComponent(u.pathname + u.search)}`);
        }
        const r = request(c, session);
        try {
          const p = await handler(r);
          const ok = r.query('ok');
          const error = r.query('error');
          const notice = error ? { kind: 'error' as const, text: error } : ok ? { kind: 'ok' as const, text: ok } : null;
          return respond(p.status ?? 200, layout({ title: p.title, nav, body: p.body, notice, csrf: session.csrf, mentions: p.mentions ?? false }), p.mentions);
        } catch (e) {
          if (isMootError(e)) return errorPage(e.httpStatus, e.code === 'not_found' ? 'Not found' : 'Something is missing', e.message, session.csrf);
          logUnexpected(c, e);
          return errorPage(500, 'Something went wrong', 'The page could not be loaded. Try again.', session.csrf);
        }
      });
    },

    post(path, handler, opts) {
      routes.post(path, async (c) => {
        if (owner.method() === null) return c.notFound();
        const cookie = c.req.header('cookie');
        const session = owner.session(cookie);
        if (!session) return errorPage(401, 'Signed out', 'Your sign-in ended. Go back, reload the page and sign in again.');
        const form = await readForm(c, config);
        if (!form || !owner.checkCsrf(cookie, form.get('csrf'))) {
          return errorPage(403, 'Form rejected', 'The form is out of date. Go back, reload the page and try again.', session.csrf);
        }
        const r: FormRequest = { ...request(c, session), form };
        const back = (): string => {
          if (opts?.errorTo) return opts.errorTo(r);
          const ref = c.req.header('referer');
          const u = ref && URL.canParse(ref) ? new URL(ref) : null;
          return safeAdminPath(u && u.origin === new URL(config.publicBaseUrl).origin ? u.pathname + u.search : null) ?? '/admin';
        };
        try {
          const done = await handler(r);
          return redirect(done.notice ? withNotice(done.to, 'ok', done.notice) : done.to);
        } catch (e) {
          if (isMootError(e)) return redirect(withNotice(back(), 'error', e.message));
          logUnexpected(c, e);
          return redirect(withNotice(back(), 'error', 'Something went wrong. Nothing was reported as saved; check and try again.'));
        }
      });
    }
  };
}
