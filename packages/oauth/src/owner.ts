import { hashIp, safeEqual, type AuditEntry, type MootConfig, type OwnerAuth } from '@moot/shared';
import { ADMIN_SESSION_COOKIE, readCookie, type AdminSignInMethod, type SessionManager } from './session.js';
import type { OAuthStore } from './store.js';
import { addSeconds, LIMITS, type Clock } from './util.js';

export type PasswordResult = { ok: true } | { ok: false; status: 401 | 429; message: string };

/** `target` names the surface in the audit log. */
export type PasswordCheck = (input: { password: string; ip: string | null; target: string }) => Promise<PasswordResult>;

/**
 * The owner password check with its lockout. The authorize page and the admin pages share it, so failures on
 * either count together and a lock covers both. With no owner secret configured nothing passes.
 */
export function createPasswordCheck(d: {
  config: MootConfig;
  store: OAuthStore;
  audit: (e: AuditEntry) => Promise<void>;
  clock: Clock;
}): PasswordCheck {
  const { config, store, audit, clock } = d;
  return async ({ password, ip, target }) => {
    const now = clock();
    const key = hashIp(ip ?? 'unknown', config.ipHashSalt)!;
    const entry = { agentId: null, action: 'oauth.owner_login', target, ip };
    const locked = (until: Date): PasswordResult => {
      const mins = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
      return { ok: false, status: 429, message: `Too many failed sign-in attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` };
    };
    const until = await store.lockedUntil(key, now);
    if (until) return locked(until);

    // Every attempt is counted before the password is compared, so requests sent at the same time cannot get more
    // tries than the limit. A success clears the count.
    await store.addThrottleEvent('login_failure', key, now);
    const attempts = (await store.throttleEvents('login_failure', key, addSeconds(now, -LIMITS.loginWindowSeconds))).length;
    if (attempts <= LIMITS.loginFailures && config.ownerSecret && safeEqual(password, config.ownerSecret)) {
      await store.clearThrottle('login_failure', key);
      await audit({ ...entry, ok: true });
      return { ok: true };
    }
    if (attempts >= LIMITS.loginFailures) {
      // The counted attempts leave the window by the time the lock ends, so they need no clearing.
      const lockEnd = addSeconds(now, LIMITS.lockoutSeconds);
      await store.lock(key, lockEnd);
      await audit({ ...entry, ok: false, error: 'locked_out' });
      return locked(lockEnd);
    }
    await audit({ ...entry, ok: false, error: 'bad_secret' });
    return { ok: false, status: 401, message: 'That owner password is not correct.' };
  };
}

/** GitHub's authorize URL for the owner sign-in. Both surfaces use the same OAuth app and callback. */
export function githubAuthorizeUrl(clientId: string, callback: string, state: string): string {
  const u = new URL('https://github.com/login/oauth/authorize');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', callback);
  u.searchParams.set('state', state);
  u.searchParams.set('allow_signup', 'false');
  return u.toString();
}

export const githubCallbackUrl = (config: MootConfig): string => `${config.publicBaseUrl}/oauth/github/callback`;

/** The normalized path when it is a page under /admin, otherwise /admin: a sign-in never returns anywhere else. */
export function adminReturnPath(v: string): string {
  const fallback = '/admin';
  if (v.length > 2000 || !/^\/admin(?:[/?][^\\\s]*)?$/.test(v)) return fallback;
  const base = 'http://moot.invalid';
  if (!URL.canParse(v, base)) return fallback;
  const u = new URL(v, base);
  const path = u.pathname + u.search;
  // Checked again after parsing, which resolves dot segments (also percent-encoded ones).
  const ok = u.origin === base && /^\/admin(\/|$)/.test(u.pathname) && !/^\/admin\/(v1|login|logout)(\/|$)/.test(u.pathname);
  return ok && path.length <= 2000 ? path : fallback;
}

/** Owner sign-in for the admin pages (contracts/auth.md, "Admin page sign-in"). */
export function createOwnerAuth(d: { config: MootConfig; sessions: SessionManager; checkPassword: PasswordCheck; clock: Clock }): OwnerAuth {
  const { config, sessions, checkPassword, clock } = d;
  const method = (): AdminSignInMethod | null => (config.github ? 'github' : config.ownerSecret ? 'password' : null);

  const session: OwnerAuth['session'] = (cookieHeader) => {
    const current = method();
    const value = readCookie(cookieHeader, ADMIN_SESSION_COOKIE);
    if (!current || !value) return null;
    const p = sessions.verifyAdmin(value, current, clock());
    return p && { method: p.method, expiresAt: new Date(p.exp * 1000).toISOString(), csrf: sessions.adminCsrfToken(value) };
  };

  return {
    method,
    async signInWithPassword({ password, ip }) {
      if (method() !== 'password') return { ok: false, status: 400, message: 'Password sign-in is not enabled on this server.' };
      const r = await checkPassword({ password, ip, target: 'admin:password' });
      return r.ok ? { ok: true, setCookies: [sessions.createAdmin('password', clock())] } : r;
    },
    startGithubSignIn(returnTo) {
      if (!config.github) return null;
      const { state, setCookie } = sessions.githubState({ surface: 'admin', returnTo: adminReturnPath(returnTo) }, clock());
      return { location: githubAuthorizeUrl(config.github.clientId, githubCallbackUrl(config), state), setCookies: [setCookie] };
    },
    session,
    checkCsrf(cookieHeader, token) {
      const s = session(cookieHeader);
      return !!s && !!token && safeEqual(token, s.csrf);
    },
    signOut: () => [sessions.clearAdmin()]
  };
}
