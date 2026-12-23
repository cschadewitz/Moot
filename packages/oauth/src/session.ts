import { createHmac } from 'node:crypto';
import { safeEqual, type MootConfig } from '@moot/shared';
import { isLocalHttpIssuer, LIFETIME, randomId } from './util.js';

/**
 * Owner session cookies (one for the authorize page, one for the admin pages), CSRF tokens and GitHub sign-in
 * state, all HMAC-SHA256 with MOOT_SESSION_SECRET under distinct labels so one kind of value can never stand in
 * for another.
 */
export const SESSION_COOKIE = 'moot_owner';
export const ADMIN_SESSION_COOKIE = 'moot_admin';
export const GITHUB_NONCE_COOKIE = 'moot_gh';
const COOKIE_PATH = '/oauth';
const ADMIN_COOKIE_PATH = '/admin';

function mac(secret: string, label: string, data: string): string {
  return createHmac('sha256', secret).update(`moot-oauth:${label}\n${data}`).digest('base64url');
}

function sign(secret: string, label: string, payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${mac(secret, label, body)}`;
}

function unsign<T>(secret: string, label: string, value: string | undefined | null): T | null {
  if (!value || value.length > 8192) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = value.slice(0, dot);
  if (!safeEqual(value.slice(dot + 1), mac(secret, label, body))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export interface SessionPayload {
  /** Expiry, epoch seconds. */
  exp: number;
  /** Random per sign-in, so CSRF tokens differ between sessions. */
  sid: string;
}

export type AdminSignInMethod = 'github' | 'password';

export interface AdminSessionPayload extends SessionPayload {
  method: AdminSignInMethod;
}

/** What a GitHub sign-in is for, and where it goes next: an authorize query, or a path under /admin. */
export type GithubSignInTarget = { surface: 'authorize'; query: string } | { surface: 'admin'; returnTo: string };

export class SessionManager {
  constructor(
    private readonly config: Pick<MootConfig, 'sessionSecret' | 'publicBaseUrl' | 'ownerSecret' | 'github'>
  ) {}

  private get secret(): string {
    return this.config.sessionSecret;
  }

  /**
   * Label for signing a session. It holds what proves the owner today, so changing the password, the GitHub app or the
   * allowed login ends the sessions made with the old one. The authorize page takes either method, so any change ends
   * its sessions.
   */
  private sessionLabel(kind: 'session' | 'admin-session', method: AdminSignInMethod | 'any'): string {
    const { ownerSecret, github } = this.config;
    const proof = [
      method === 'github' ? null : ownerSecret,
      ...(method === 'password' || !github ? [] : [github.clientId, github.clientSecret, github.allowedLogin.toLowerCase()])
    ];
    return `${kind}:${mac(this.secret, 'owner', JSON.stringify([method, proof]))}`;
  }

  private cookieAttrs(maxAge: number, path = COOKIE_PATH): string {
    const secure = isLocalHttpIssuer(this.config.publicBaseUrl) ? '' : '; Secure';
    return `; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  }

  /** New signed session value and its Set-Cookie header. */
  create(now: Date): { value: string; setCookie: string } {
    const payload: SessionPayload = { exp: Math.floor(now.getTime() / 1000) + LIFETIME.sessionSeconds, sid: randomId(12) };
    const value = sign(this.secret, this.sessionLabel('session', 'any'), payload as unknown as Record<string, unknown>);
    return { value, setCookie: `${SESSION_COOKIE}=${value}${this.cookieAttrs(LIFETIME.sessionSeconds)}` };
  }

  /** The raw cookie value when it is a valid, unexpired session; otherwise null. */
  verify(value: string | undefined | null, now: Date): string | null {
    const p = unsign<SessionPayload>(this.secret, this.sessionLabel('session', 'any'), value);
    if (!p || typeof p.exp !== 'number' || typeof p.sid !== 'string') return null;
    if (p.exp * 1000 <= now.getTime()) return null;
    return value ?? null;
  }

  csrfToken(session: string, clientId: string): string {
    return mac(this.secret, 'csrf', `${session}\n${clientId}`);
  }

  checkCsrf(session: string, clientId: string, token: string | null | undefined): boolean {
    if (!token) return false;
    return safeEqual(token, this.csrfToken(session, clientId));
  }

  /** New admin session: the Set-Cookie header. */
  createAdmin(method: AdminSignInMethod, now: Date): string {
    const payload: AdminSessionPayload = { exp: Math.floor(now.getTime() / 1000) + LIFETIME.adminSessionSeconds, sid: randomId(12), method };
    const value = sign(this.secret, this.sessionLabel('admin-session', method), payload as unknown as Record<string, unknown>);
    return `${ADMIN_SESSION_COOKIE}=${value}${this.cookieAttrs(LIFETIME.adminSessionSeconds, ADMIN_COOKIE_PATH)}`;
  }

  /** The payload when the value is an unexpired admin session made with `method`; otherwise null. */
  verifyAdmin(value: string | undefined | null, method: AdminSignInMethod, now: Date): AdminSessionPayload | null {
    const p = unsign<AdminSessionPayload>(this.secret, this.sessionLabel('admin-session', method), value);
    if (!p || typeof p.exp !== 'number' || typeof p.sid !== 'string' || p.method !== method) return null;
    return p.exp * 1000 > now.getTime() ? p : null;
  }

  clearAdmin(): string {
    return `${ADMIN_SESSION_COOKIE}=${this.cookieAttrs(0, ADMIN_COOKIE_PATH)}`;
  }

  adminCsrfToken(session: string): string {
    return mac(this.secret, 'admin-csrf', session);
  }

  /**
   * GitHub sign-in: signed state carrying what the sign-in is for, bound to a nonce cookie. The cookie is read by
   * the callback, so its path is /oauth also when a page under /admin sets it.
   */
  githubState(target: GithubSignInTarget, now: Date): { state: string; setCookie: string } {
    const nonce = randomId(16);
    const state = sign(this.secret, 'github-state', { t: target, n: nonce, exp: Math.floor(now.getTime() / 1000) + LIFETIME.githubStateSeconds });
    return { state, setCookie: `${GITHUB_NONCE_COOKIE}=${nonce}${this.cookieAttrs(LIFETIME.githubStateSeconds)}` };
  }

  /** Returns what the sign-in is for when the state is authentic, unexpired and matches the nonce cookie. */
  checkGithubState(state: string | undefined | null, nonceCookie: string | undefined | null, now: Date): GithubSignInTarget | null {
    const p = unsign<{ t?: Record<string, unknown>; n?: unknown; exp?: unknown }>(this.secret, 'github-state', state);
    if (!p || typeof p.n !== 'string' || typeof p.exp !== 'number') return null;
    if (p.exp * 1000 <= now.getTime()) return null;
    if (!nonceCookie || !safeEqual(nonceCookie, p.n)) return null;
    if (p.t?.surface === 'authorize' && typeof p.t.query === 'string') return { surface: 'authorize', query: p.t.query };
    if (p.t?.surface === 'admin' && typeof p.t.returnTo === 'string') return { surface: 'admin', returnTo: p.t.returnTo };
    return null;
  }

  clearGithubNonce(): string {
    return `${GITHUB_NONCE_COOKIE}=${this.cookieAttrs(0)}`;
  }
}

/** Minimal Cookie header parser (first value wins). */
export function readCookie(header: string | undefined | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}
