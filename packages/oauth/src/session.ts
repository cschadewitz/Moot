import { createHmac } from 'node:crypto';
import { safeEqual } from '@moot/shared';
import { isLocalHttpIssuer, LIFETIME, randomId } from './util.js';

/**
 * Owner session cookie, CSRF tokens and GitHub sign-in state, all HMAC-SHA256 with MOOT_SESSION_SECRET
 * under distinct labels so one kind of value can never stand in for another.
 */
export const SESSION_COOKIE = 'moot_owner';
export const GITHUB_NONCE_COOKIE = 'moot_gh';
const COOKIE_PATH = '/oauth';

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

export class SessionManager {
  constructor(
    private readonly secret: string,
    private readonly issuer: string
  ) {}

  private cookieAttrs(maxAge: number): string {
    const secure = isLocalHttpIssuer(this.issuer) ? '' : '; Secure';
    return `; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  }

  /** New signed session value and its Set-Cookie header. */
  create(now: Date): { value: string; setCookie: string } {
    const payload: SessionPayload = { exp: Math.floor(now.getTime() / 1000) + LIFETIME.sessionSeconds, sid: randomId(12) };
    const value = sign(this.secret, 'session', payload as unknown as Record<string, unknown>);
    return { value, setCookie: `${SESSION_COOKIE}=${value}${this.cookieAttrs(LIFETIME.sessionSeconds)}` };
  }

  /** The raw cookie value when it is a valid, unexpired session; otherwise null. */
  verify(value: string | undefined | null, now: Date): string | null {
    const p = unsign<SessionPayload>(this.secret, 'session', value);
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

  /** GitHub sign-in: signed state carrying the pending authorize query, bound to a nonce cookie. */
  githubState(query: string, now: Date): { state: string; setCookie: string } {
    const nonce = randomId(16);
    const state = sign(this.secret, 'github-state', { q: query, n: nonce, exp: Math.floor(now.getTime() / 1000) + LIFETIME.githubStateSeconds });
    return { state, setCookie: `${GITHUB_NONCE_COOKIE}=${nonce}${this.cookieAttrs(LIFETIME.githubStateSeconds)}` };
  }

  /** Returns the authorize query when the state is authentic, unexpired and matches the nonce cookie. */
  checkGithubState(state: string | undefined | null, nonceCookie: string | undefined | null, now: Date): string | null {
    const p = unsign<{ q?: unknown; n?: unknown; exp?: unknown }>(this.secret, 'github-state', state);
    if (!p || typeof p.q !== 'string' || typeof p.n !== 'string' || typeof p.exp !== 'number') return null;
    if (p.exp * 1000 <= now.getTime()) return null;
    if (!nonceCookie || !safeEqual(nonceCookie, p.n)) return null;
    return p.q;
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
