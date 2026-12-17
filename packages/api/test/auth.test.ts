import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthFailureLimiter, extractToken } from '../src/index.js';
import { http, makeHarness, mcp, TOKENS } from './fakes.js';

describe('extractToken', () => {
  const h = (init: Record<string, string>) => new Headers(init);
  it('reads Authorization Bearer, then x-api-key, then x-auth-token', () => {
    expect(extractToken(h({ authorization: 'Bearer moot_sk_a' }))).toBe('moot_sk_a');
    expect(extractToken(h({ authorization: 'bearer   moot_sk_a  ' }))).toBe('moot_sk_a');
    expect(extractToken(h({ 'x-api-key': 'moot_sk_b' }))).toBe('moot_sk_b');
    expect(extractToken(h({ 'x-auth-token': 'moot_sk_c' }))).toBe('moot_sk_c');
    expect(extractToken(h({ 'x-api-key': 'Bearer moot_sk_d' }))).toBe('moot_sk_d');
    expect(extractToken(h({ authorization: 'Bearer moot_sk_a', 'x-api-key': 'moot_sk_b' }))).toBe('moot_sk_a');
    expect(extractToken(h({ authorization: 'Basic dXNlcjpwYXNz', 'x-api-key': 'moot_sk_b' }))).toBe('moot_sk_b');
    expect(extractToken(h({ authorization: 'Basic dXNlcjpwYXNz' }))).toBeNull();
    expect(extractToken(h({ authorization: 'Bearer' }))).toBeNull();
    expect(extractToken(h({}))).toBeNull();
  });
});

describe('verifier chain', () => {
  it('uses the first verifier whose canHandle matches and passes the client IP', async () => {
    const h = makeHarness();
    const env = { incoming: { socket: { remoteAddress: '198.51.100.7' } } };
    expect((await http(h.app, 'GET', '/v1/me', { token: TOKENS.dot, env })).status).toBe(200);
    expect(h.oauthVerifier.calls).toEqual([{ token: TOKENS.dot, ip: '198.51.100.7' }]);
    expect(h.staticVerifier.calls).toEqual([]);
    expect((await http(h.app, 'GET', '/v1/me', { token: TOKENS.grok, env })).status).toBe(200);
    expect(h.staticVerifier.calls).toHaveLength(1);
    // No verifier owns this prefix: 401 without calling any verifier.
    expect((await http(h.app, 'GET', '/v1/me', { token: 'ghp_notours' })).status).toBe(401);
    expect(h.staticVerifier.calls).toHaveLength(1);
    expect(h.oauthVerifier.calls).toHaveLength(1);
  });

  it('answers 500 (not 401) when a verifier throws, without counting a failure', async () => {
    const h = makeHarness();
    h.staticVerifier.verify = async (token) => {
      throw new Error(`db down while checking ${token}`);
    };
    const r = await http(h.app, 'GET', '/v1/me');
    expect(r.status).toBe(500);
    expect(r.json.error.code).toBe('internal');
    expect(h.audit.entries).toHaveLength(0);
    expect(h.logged).toHaveLength(1);
    expect(JSON.stringify(h.logged)).not.toContain(TOKENS.grok);
  });
});

describe('client IP', () => {
  it('uses the socket address, or the trusted right-most X-Forwarded-For entries when trustProxy is set', async () => {
    const env = { incoming: { socket: { remoteAddress: '10.1.2.3' } } };
    // The client spoofed 198.51.100.7; the ingress proxy appended the address it really saw.
    const headers = { 'x-forwarded-for': '198.51.100.7, 203.0.113.50' };
    const direct = makeHarness({ trustProxy: false });
    await http(direct.app, 'GET', '/v1/agents', { env, headers });
    expect(direct.messages.last().ctx).toMatchObject({ ip: '10.1.2.3' });
    const proxied = makeHarness({ trustProxy: 1 });
    await http(proxied.app, 'GET', '/v1/agents', { env, headers });
    expect(proxied.messages.last().ctx).toMatchObject({ ip: '203.0.113.50' });
    await http(proxied.app, 'GET', '/v1/agents');
    expect(proxied.messages.last().ctx).toMatchObject({ ip: null });
    const twoHops = makeHarness({ trustProxy: 2 });
    await http(twoHops.app, 'GET', '/v1/agents', { env, headers });
    expect(twoHops.messages.last().ctx).toMatchObject({ ip: '198.51.100.7' });
  });
});

describe('AuthFailureLimiter', () => {
  it('blocks an IP for 5 minutes after more than 30 failures in 5 minutes', () => {
    let now = 1_000_000;
    const l = new AuthFailureLimiter({ now: () => now });
    for (let i = 0; i < 30; i++) expect(l.recordFailure('1.2.3.4')).toBe(0);
    expect(l.retryAfter('1.2.3.4')).toBe(0);
    expect(l.recordFailure('1.2.3.4')).toBe(300);
    expect(l.retryAfter('1.2.3.4')).toBe(300);
    expect(l.retryAfter('5.6.7.8')).toBe(0);
    now += 120_000;
    expect(l.retryAfter('1.2.3.4')).toBe(180);
    now += 180_000;
    expect(l.retryAfter('1.2.3.4')).toBe(0);
    expect(l.recordFailure('1.2.3.4')).toBe(0);
  });

  it('uses a sliding window: old failures expire', () => {
    let now = 0;
    const l = new AuthFailureLimiter({ now: () => now });
    for (let i = 0; i < 30; i++) l.recordFailure('a');
    now += 5 * 60 * 1000 + 1;
    for (let i = 0; i < 30; i++) expect(l.recordFailure('a')).toBe(0);
    expect(l.recordFailure('a')).toBeGreaterThan(0);
  });

  it('treats an unknown IP as one bucket and keeps memory bounded', () => {
    const l = new AuthFailureLimiter({ maxEntries: 3, maxFailures: 1 });
    l.recordFailure(null);
    expect(l.recordFailure(undefined)).toBeGreaterThan(0);
    for (const ip of ['a', 'b', 'c', 'd', 'e']) l.recordFailure(ip);
    expect(l.size).toBeLessThanOrEqual(3);
  });
});

describe('auth failure limiter on the HTTP routes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers 429 with Retry-After to an IP with more than 30 failures, for 5 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    const h = makeHarness({ trustProxy: 1 });
    const attacker = { 'x-forwarded-for': '192.0.2.66' };
    const other = { 'x-forwarded-for': '192.0.2.77' };
    for (let i = 0; i < 30; i++) {
      const path = i % 2 ? '/v1/agents' : '/v1/me';
      expect((await http(h.app, 'GET', path, { token: `moot_sk_guess${i}`, headers: attacker })).status).toBe(401);
    }
    const blocked = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'moot_sk_guess31', headers: attacker });
    expect(blocked.status).toBe(429);
    expect(blocked.res.headers.get('retry-after')).toBe('300');
    expect(blocked.json.error).toMatchObject({ code: 'rate_limited', retry_after: 300 });

    // Blocked even with a valid token, and the verifier is not consulted.
    const calls = h.staticVerifier.calls.length;
    expect((await http(h.app, 'GET', '/v1/me', { headers: attacker })).status).toBe(429);
    expect(h.staticVerifier.calls.length).toBe(calls);
    // Another address is unaffected.
    expect((await http(h.app, 'GET', '/v1/me', { headers: other })).status).toBe(200);
    // 31 auth.failed rows (the blocked requests after that are not audited).
    expect(h.audit.entries.filter((e) => e.action === 'auth.failed')).toHaveLength(31);

    vi.setSystemTime(new Date('2026-12-15T12:04:00Z'));
    const later = await http(h.app, 'GET', '/v1/me', { headers: attacker });
    expect(later.status).toBe(429);
    expect(later.res.headers.get('retry-after')).toBe('60');
    vi.setSystemTime(new Date('2026-12-15T12:05:01Z'));
    expect((await http(h.app, 'GET', '/v1/me', { headers: attacker })).status).toBe(200);
  });
});
