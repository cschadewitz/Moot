import { silentLogger, testConfig, type OwnerAuth, type OwnerSession } from '@moot/shared';
import { Hono } from 'hono';
import { createAdminUi, type AdminUiDeps } from '../src/index.js';

export const COOKIE = 'moot_admin=signed-in';
export const CSRF = 'csrf-token';
export const PASSWORD = 'correct horse';

/** Owner sign-in with one fixed session: requests carrying COOKIE are signed in. */
export function fakeOwner(method: 'github' | 'password' | null = 'password'): OwnerAuth {
  const session = (cookie: string | null | undefined): OwnerSession | null =>
    method !== null && (cookie ?? '').includes(COOKIE) ? { method, csrf: CSRF, expiresAt: '2030-01-01T00:00:00.000Z' } : null;
  return {
    method: () => method,
    signInWithPassword: async ({ password }) =>
      password === PASSWORD ? { ok: true, setCookies: [`${COOKIE}; Path=/admin`] } : { ok: false, status: 401, message: 'That password is not correct.' },
    startGithubSignIn: (returnTo) => ({ location: `https://github.com/login/oauth/authorize?state=${encodeURIComponent(returnTo)}`, setCookies: ['moot_gh=n'] }),
    session,
    checkCsrf: (cookie, token) => session(cookie) !== null && token === CSRF,
    signOut: () => ['moot_admin=; Path=/admin; Max-Age=0']
  };
}

/** The admin pages with fake services: pass only the methods the test uses. */
export function ui(over: { [K in 'core' | 'oauth' | 'settings' | 'stats' | 'health' | 'keys' | 'approvals']?: Partial<AdminUiDeps[K]> } & { owner?: OwnerAuth } = {}): {
  app: Hono;
  get(path: string, init?: { signedOut?: boolean }): Promise<Response>;
  post(path: string, fields?: Record<string, string>, init?: { signedOut?: boolean; headers?: Record<string, string> }): Promise<Response>;
} {
  const deps = {
    config: testConfig(),
    logger: silentLogger,
    owner: over.owner ?? fakeOwner(),
    core: over.core ?? {},
    oauth: over.oauth ?? {},
    settings: over.settings ?? {},
    stats: over.stats ?? {},
    health: over.health ?? {},
    approvals: over.approvals ?? {},
    keys: over.keys ?? {}
  } as AdminUiDeps;
  const app = new Hono();
  app.route('/', createAdminUi(deps).routes);
  const cookie = (signedOut?: boolean): Record<string, string> => (signedOut ? {} : { cookie: COOKIE });
  return {
    app,
    get: async (path, init) => app.request(`http://localhost:8080${path}`, { headers: cookie(init?.signedOut) }),
    /** Sends the CSRF token unless `fields` has its own. */
    post: async (path, fields = {}, init) =>
      app.request(`http://localhost:8080${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...cookie(init?.signedOut), ...init?.headers },
        body: new URLSearchParams({ csrf: CSRF, ...fields }).toString()
      })
  };
}
