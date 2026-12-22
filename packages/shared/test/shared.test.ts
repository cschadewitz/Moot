import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  createSecretBox,
  eventIdFor,
  generateToken,
  generateWebhookSecret,
  hashToken,
  bearerWakeKey,
  isValidWebhookSecret,
  MootError,
  newMessageId,
  signWebhook,
  TOKEN_PREFIX,
  verifyWebhook
} from '../src/index.js';

describe('crypto', () => {
  it('generates prefixed tokens and stable hashes', () => {
    const t = generateToken(TOKEN_PREFIX.static);
    expect(t.startsWith('moot_sk_')).toBe(true);
    expect(t.length).toBeGreaterThan(40);
    expect(hashToken(t)).toBe(hashToken(t));
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
  });
  it('round-trips the secret box', () => {
    const box = createSecretBox(Buffer.alloc(32, 1).toString('base64'));
    const env = box.encrypt('whsec_hello');
    expect(env.startsWith('v1:')).toBe(true);
    expect(box.decrypt(env)).toBe('whsec_hello');
    const other = createSecretBox(Buffer.alloc(32, 2).toString('base64'));
    expect(() => other.decrypt(env)).toThrow();
  });
});

describe('standard webhooks', () => {
  it('reads the key of a "Bearer <key>" wake secret and nothing else', () => {
    expect(bearerWakeKey('Bearer abcdefghijklmnop0123')).toBe('abcdefghijklmnop0123');
    for (const s of ['abcdefghijklmnop0123', 'Bearer short', 'Bearer abcdefghijklmnop 0123', 'Bearer abcdefghijklmnop\n', generateWebhookSecret(), null]) {
      expect(bearerWakeKey(s)).toBeNull();
    }
  });

  it('signs and verifies, including rotation', () => {
    const s1 = generateWebhookSecret();
    const s2 = generateWebhookSecret();
    expect(isValidWebhookSecret(s1)).toBe(true);
    expect(isValidWebhookSecret('whsec_' + Buffer.alloc(8).toString('base64'))).toBe(false);
    const body = JSON.stringify({ a: 1 });
    const h = signWebhook([s1, s2], 'evt_1', body);
    expect(verifyWebhook(s1, h as unknown as Record<string, string>, body)).toBe(true);
    expect(verifyWebhook(s2, h as unknown as Record<string, string>, body)).toBe(true);
    expect(verifyWebhook(s1, h as unknown as Record<string, string>, body + ' ')).toBe(false);
    const old = signWebhook(s1, 'evt_1', body, Math.floor(Date.now() / 1000) - 1000);
    expect(verifyWebhook(s1, old as unknown as Record<string, string>, body)).toBe(false);
  });
});

describe('ids and json', () => {
  it('builds event ids from message + recipient', () => {
    const m = newMessageId();
    expect(eventIdFor(m, 'dot')).toBe(`evt_${m.slice(4)}_dot`);
    expect(eventIdFor(m, 'dot')).toMatch(/^[A-Za-z0-9_-]+$/);
  });
  it('canonicalizes JSON', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], c: undefined })).toBe('{"a":[true,null,"x"],"b":1}');
  });
  it('maps errors to http', () => {
    const e = new MootError('rate_limited', 'slow down', { retryAfter: 30 });
    expect(e.httpStatus).toBe(429);
    expect(e.toBody()).toEqual({ error: { code: 'rate_limited', message: 'slow down', retry_after: 30 } });
  });
});
