// Standard Webhooks (https://www.standardwebhooks.com) signing and verification, dependency-free.
//
// Byte-compatible with signWebhook / verifyWebhook in packages/shared/src/webhooks.ts
// (examples/demo/test/standard-webhooks.test.mjs checks that), so a receiver needs nothing
// from the Moot monorepo to check a Moot wake webhook or an MCP Events delivery.
//
//   secret:    "whsec_" + base64 of 24..64 random bytes
//   signed:    `${webhook-id}.${webhook-timestamp}.${raw body}`
//   signature: "v1," + base64(HMAC-SHA256(decoded secret, signed)); several are space-separated

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const WHSEC_PREFIX = 'whsec_';
export const DEFAULT_TOLERANCE_SECONDS = 300;

/** Decoded key bytes of a whsec_ secret. Throws on a malformed secret. */
export function decodeWebhookSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith(WHSEC_PREFIX)) throw new Error('webhook secret must start with whsec_');
  const raw = secret.slice(WHSEC_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error('webhook secret is not valid base64');
  const key = Buffer.from(raw, 'base64');
  if (key.length < 24 || key.length > 64) throw new Error('webhook secret must decode to 24..64 bytes');
  return key;
}

export function isValidWebhookSecret(secret) {
  try {
    decodeWebhookSecret(secret);
    return true;
  } catch {
    return false;
  }
}

/** New random whsec_ secret (32 bytes). */
export function generateWebhookSecret() {
  return WHSEC_PREFIX + randomBytes(32).toString('base64');
}

/** "v1,<base64 mac>" for one secret. */
export function computeSignature(secret, webhookId, timestamp, body) {
  const key = decodeWebhookSecret(secret);
  const mac = createHmac('sha256', key).update(`${webhookId}.${timestamp}.${body}`).digest('base64');
  return `v1,${mac}`;
}

/**
 * Standard Webhooks headers for a body. Pass several secrets during a rotation; the
 * signature header then holds one space-separated signature per secret.
 */
export function signWebhook(secrets, webhookId, body, timestamp = Math.floor(Date.now() / 1000)) {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  if (list.length === 0) throw new Error('at least one secret is required');
  return {
    'webhook-id': webhookId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': list.map((s) => computeSignature(s, webhookId, timestamp, body)).join(' ')
  };
}

function headerGetter(headers) {
  if (headers && typeof headers.get === 'function') return (name) => headers.get(name);
  return (name) => {
    const v = headers?.[name] ?? headers?.[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  };
}

function safeEqual(a, b) {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/**
 * Verify a Standard Webhooks request against one or more secrets.
 * headers: a fetch Headers object or a node IncomingMessage.headers object.
 * Returns { ok: true, webhookId, timestamp } or { ok: false, reason }.
 */
export function checkWebhook(secrets, headers, body, opts = {}) {
  const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(Boolean);
  const get = headerGetter(headers);
  const id = get('webhook-id');
  const ts = get('webhook-timestamp');
  const sig = get('webhook-signature');
  if (!id || !ts || !sig) return { ok: false, reason: 'missing_headers' };
  const timestamp = Number(ts);
  if (!Number.isInteger(timestamp)) return { ok: false, reason: 'bad_timestamp' };
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const tolerance = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(now - timestamp) > tolerance) return { ok: false, reason: 'timestamp_out_of_tolerance' };
  if (list.length === 0) return { ok: false, reason: 'no_secret' };
  const candidates = sig.split(' ');
  for (const secret of list) {
    let expected;
    try {
      expected = computeSignature(secret, id, timestamp, body);
    } catch {
      continue;
    }
    if (candidates.some((c) => safeEqual(c, expected))) return { ok: true, webhookId: id, timestamp };
  }
  return { ok: false, reason: 'signature_mismatch' };
}

/** Boolean form with the same parameters as verifyWebhook in @moot/shared. */
export function verifyWebhook(secret, headers, body, opts = {}) {
  return checkWebhook(secret, headers, body, opts).ok;
}
