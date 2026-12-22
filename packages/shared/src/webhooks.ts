import { createHmac, randomBytes } from 'node:crypto';
import { safeEqual } from './crypto.js';

/**
 * Standard Webhooks (https://www.standardwebhooks.com) signing, as used by MCP Events
 * and by Moot's own wake webhooks. See contracts/events-and-wake.md.
 *
 * secret: "whsec_" + base64 of 24..64 random bytes.
 * signature header: "v1," + base64(HMAC-SHA256(key, `${id}.${timestamp}.${body}`)), space-separated when several.
 */

export const WHSEC_PREFIX = 'whsec_';

/** Returns the decoded key bytes, or throws if the secret is malformed (not whsec_ / not 24..64 bytes). */
export function decodeWebhookSecret(secret: string): Buffer {
  if (!secret.startsWith(WHSEC_PREFIX)) throw new Error('webhook secret must start with whsec_');
  const raw = secret.slice(WHSEC_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error('webhook secret is not valid base64');
  const key = Buffer.from(raw, 'base64');
  if (key.length < 24 || key.length > 64) throw new Error('webhook secret must decode to 24..64 bytes');
  return key;
}

export function isValidWebhookSecret(secret: unknown): secret is string {
  if (typeof secret !== 'string') return false;
  try {
    decodeWebhookSecret(secret);
    return true;
  } catch {
    return false;
  }
}

/**
 * A `webhook` wake secret of the form "Bearer <key>" is for receivers that check a fixed key instead of a
 * signature (Grok routines). Returns the key, or null for any other secret.
 */
export function bearerWakeKey(secret: unknown): string | null {
  if (typeof secret !== 'string') return null;
  return /^Bearer ([A-Za-z0-9._~+/-]{16,2048}={0,2})$/.exec(secret)?.[1] ?? null;
}

/** New random whsec_ secret (32 bytes). */
export function generateWebhookSecret(): string {
  return WHSEC_PREFIX + randomBytes(32).toString('base64');
}

export function computeSignature(secret: string, webhookId: string, timestamp: number, body: string): string {
  const key = decodeWebhookSecret(secret);
  const mac = createHmac('sha256', key).update(`${webhookId}.${timestamp}.${body}`).digest('base64');
  return `v1,${mac}`;
}

export interface SignedHeaders {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
}

/**
 * Sign a body. Pass several secrets during rotation; the header then holds one
 * space-separated signature per secret. Always sign the exact bytes you send.
 */
export function signWebhook(secrets: string | string[], webhookId: string, body: string, timestamp: number = Math.floor(Date.now() / 1000)): SignedHeaders {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  if (list.length === 0) throw new Error('at least one secret is required');
  return {
    'webhook-id': webhookId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': list.map((s) => computeSignature(s, webhookId, timestamp, body)).join(' ')
  };
}

/**
 * Verify a Standard Webhooks request. Rejects timestamps more than toleranceSeconds from now.
 * Used by tests, demo receivers and anything in Moot that receives a whsec_-signed call.
 */
export function verifyWebhook(
  secret: string,
  headers: { get(name: string): string | null | undefined } | Record<string, string | undefined>,
  body: string,
  opts: { toleranceSeconds?: number; now?: number } = {}
): boolean {
  const get = (n: string): string | null | undefined =>
    typeof (headers as { get?: unknown }).get === 'function'
      ? (headers as { get(name: string): string | null | undefined }).get(n)
      : (headers as Record<string, string | undefined>)[n] ?? (headers as Record<string, string | undefined>)[n.toLowerCase()];
  const id = get('webhook-id');
  const ts = get('webhook-timestamp');
  const sig = get('webhook-signature');
  if (!id || !ts || !sig) return false;
  const timestamp = Number(ts);
  if (!Number.isInteger(timestamp)) return false;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const tol = opts.toleranceSeconds ?? 300;
  if (Math.abs(now - timestamp) > tol) return false;
  let expected: string;
  try {
    expected = computeSignature(secret, id, timestamp, body);
  } catch {
    return false;
  }
  return sig.split(' ').some((candidate) => safeEqual(candidate, expected));
}
