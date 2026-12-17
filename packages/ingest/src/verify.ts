import { createHmac, timingSafeEqual } from 'node:crypto';
import { safeEqual } from '@moot/shared';

/** Allowed clock skew for signed timestamps (Slack, json_hmac email relay). */
export const TIMESTAMP_TOLERANCE_S = 300;

/** HMAC-SHA256 over the concatenation of parts (strings as UTF-8, bytes as-is). */
export function hmacSha256(secret: string, ...parts: Array<string | Uint8Array>): Buffer {
  const mac = createHmac('sha256', Buffer.from(secret, 'utf8'));
  for (const p of parts) mac.update(typeof p === 'string' ? Buffer.from(p, 'utf8') : p);
  return mac.digest();
}

/**
 * Constant-time comparison of an expected MAC with a hex string from a header.
 * Malformed or wrong-length candidates are rejected without leaking timing about the MAC.
 */
export function hexMacMatches(expected: Buffer, candidateHex: string): boolean {
  if (!/^[0-9a-fA-F]+$/.test(candidateHex) || candidateHex.length !== expected.length * 2) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(expected, Buffer.from(candidateHex, 'hex'));
}

/** Parse a unix-seconds timestamp header. */
export function parseUnixSeconds(value: string | null | undefined): number | null {
  if (!value || !/^\d{1,12}$/.test(value.trim())) return null;
  return Number(value.trim());
}

export function timestampFresh(tsSeconds: number, nowMs: number, toleranceS = TIMESTAMP_TOLERANCE_S): boolean {
  return Math.abs(Math.floor(nowMs / 1000) - tsSeconds) <= toleranceS;
}

/** At most this many v1 values are considered (rotation needs two). */
const MAX_SIGNATURES = 5;

/**
 * `X-Moot-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>...]` (several v1 values allowed for key rotation).
 * `tRaw` is the timestamp exactly as sent; the MAC covers that string.
 */
export function parseMootSignature(header: string | null | undefined): { t: number; tRaw: string; v1: string[] } | null {
  if (!header) return null;
  let t: number | null = null;
  let tRaw = '';
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      t = parseUnixSeconds(value);
      tRaw = value;
    } else if (key === 'v1' && value && v1.length < MAX_SIGNATURES) v1.push(value);
  }
  if (t === null || v1.length === 0) return null;
  return { t, tRaw, v1 };
}

/** HTTP Basic auth check (`Authorization: Basic base64(user:password)`), constant time on the credentials. */
export function basicAuthMatches(header: string | null | undefined, user: string, password: string): boolean {
  const expected = `${user}:${password}`;
  const m = header ? /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header) : null;
  if (!m) {
    safeEqual(expected, expected);
    return false;
  }
  const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
  return safeEqual(decoded, expected);
}
