import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCallbackUrl, isBlockedAddress, safeFetch, SafeFetchError } from '../src/index.js';
import { classify, parseRetryAfter } from '../src/retry.js';
import { createSender } from '../src/outbound.js';
import { startReceiver, type Receiver } from './helpers.js';

describe('isBlockedAddress', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.1.2.3',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.9.9.9',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.7',
    '203.0.113.5',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '64:ff9b::a00:1',
    '64:ff9b::7f00:1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '2002:7f00:1::1',
    '[::1]',
    'not-an-ip'
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '192.0.3.1', '198.17.255.255', '198.20.0.1', '223.255.255.254', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'])(
    'allows %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    }
  );
});

describe('checkCallbackUrl', () => {
  it('requires https unless http is allowed', () => {
    expect(() => checkCallbackUrl('http://example.com/hook')).toThrow(/https/);
    expect(checkCallbackUrl('http://example.com/hook', { allowHttp: true }).hostname).toBe('example.com');
    expect(checkCallbackUrl('https://example.com/hook').hostname).toBe('example.com');
    expect(() => checkCallbackUrl('ftp://example.com/x', { allowHttp: true })).toThrow(SafeFetchError);
  });
  it('rejects userinfo, overlong and malformed URLs', () => {
    expect(() => checkCallbackUrl('https://user:pw@example.com/')).toThrow(/credentials/);
    expect(() => checkCallbackUrl('https://user@example.com/')).toThrow(/credentials/);
    expect(() => checkCallbackUrl('https://example.com/' + 'a'.repeat(2048))).toThrow(/2048/);
    expect(() => checkCallbackUrl('not a url')).toThrow(/not valid/);
  });
  it('rejects private IP literals (any notation) unless allowed', () => {
    for (const u of ['https://127.0.0.1/', 'https://[::1]/', 'https://2130706433/', 'https://0x7f.1/', 'https://169.254.169.254/latest', 'https://[::ffff:10.0.0.1]/']) {
      try {
        checkCallbackUrl(u);
        throw new Error(`expected ${u} to be rejected`);
      } catch (e) {
        expect((e as SafeFetchError).reason).toBe('blocked_address');
      }
    }
    expect(checkCallbackUrl('https://127.0.0.1/', { allowPrivate: true }).hostname).toBe('127.0.0.1');
  });
});

describe('safeFetch against a local receiver', () => {
  let r: Receiver;
  beforeAll(async () => {
    r = await startReceiver((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 302;
        res.setHeader('location', 'http://127.0.0.1:1/elsewhere');
        res.end();
      } else if (req.url === '/big') {
        res.end('x'.repeat(200_000));
      } else if (req.url === '/slow') {
        setTimeout(() => res.end('late'), 2000);
      } else if (req.url === '/kill') {
        res.socket?.destroy();
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ host: req.headers.host, method: req.method, body: req.body }));
      }
    });
  });
  afterAll(async () => {
    await r.close();
  });

  it('posts and returns the response when private/http callbacks are allowed', async () => {
    const res = await safeFetch(`${r.url}/ok`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }, { allowPrivate: true, allowHttp: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ host: `127.0.0.1:${r.port}`, method: 'POST', body: '{"a":1}' });
  });

  it('rejects loopback when private callbacks are not allowed (literal and via DNS)', async () => {
    const before = r.requests.length;
    await expect(safeFetch(`${r.url}/ok`, {}, { allowHttp: true })).rejects.toMatchObject({ reason: 'blocked_address' });
    await expect(safeFetch(`http://localhost:${r.port}/ok`, {}, { allowHttp: true })).rejects.toMatchObject({ reason: 'blocked_address' });
    // A hostname whose DNS answer includes any private address is rejected.
    await expect(
      safeFetch(`http://rebind.example:${r.port}/ok`, {}, { allowHttp: true, resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] })
    ).rejects.toMatchObject({ reason: 'blocked_address' });
    expect(r.requests.length).toBe(before);
  });

  it('rejects http:// unless allowed', async () => {
    await expect(safeFetch(`${r.url}/ok`, {}, { allowPrivate: true })).rejects.toMatchObject({ reason: 'invalid_url' });
  });

  it('connects to the validated address while keeping the original Host header', async () => {
    const seen: string[] = [];
    const res = await safeFetch(`http://moot-callback.example:${r.port}/ok`, { method: 'POST', body: 'x' }, {
      allowPrivate: true,
      allowHttp: true,
      resolve: async (h) => {
        seen.push(h);
        return [{ address: '127.0.0.1', family: 4 }];
      }
    });
    expect(seen).toEqual(['moot-callback.example']);
    expect(((await res.json()) as { host: string }).host).toBe(`moot-callback.example:${r.port}`);
  });

  it('does not follow redirects', async () => {
    const res = await safeFetch(`${r.url}/redirect`, {}, { allowPrivate: true, allowHttp: true });
    expect(res.status).toBe(302);
    expect(r.requests.some((x) => x.url === '/elsewhere')).toBe(false);
  });

  it('caps the response body', async () => {
    const res = await safeFetch(`${r.url}/big`, {}, { allowPrivate: true, allowHttp: true, maxResponseBytes: 1000 });
    expect((await res.text()).length).toBe(1000);
  });

  it('times out', async () => {
    const t = Date.now();
    await expect(safeFetch(`${r.url}/slow`, {}, { allowPrivate: true, allowHttp: true, timeoutMs: 200 })).rejects.toMatchObject({ reason: 'timeout', requestSent: true });
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it('classifies connection refused, TLS errors and resets', async () => {
    await expect(safeFetch('http://127.0.0.1:1/', {}, { allowPrivate: true, allowHttp: true })).rejects.toMatchObject({ reason: 'connection_refused', requestSent: false });
    await expect(safeFetch(`https://127.0.0.1:${r.port}/`, {}, { allowPrivate: true })).rejects.toMatchObject({ reason: 'tls_error', requestSent: false });
    await expect(safeFetch(`${r.url}/kill`, { method: 'POST', body: '{}' }, { allowPrivate: true, allowHttp: true })).rejects.toMatchObject({ reason: 'network_error', requestSent: true });
  });

  it('createSender with a fetchImpl still applies the static URL policy', async () => {
    let called = 0;
    const send = createSender({
      config: { allowHttpCallbacks: false, allowPrivateCallbacks: false },
      fetchImpl: (async () => {
        called++;
        return new Response('{}');
      }) as typeof fetch
    });
    expect(await send('https://127.0.0.1/x', { headers: {}, body: '{}' })).toMatchObject({ kind: 'error', reason: 'blocked_address' });
    expect(await send('http://example.com/x', { headers: {}, body: '{}' })).toMatchObject({ kind: 'error', reason: 'invalid_url' });
    expect(await send('https://example.com/x', { headers: {}, body: '{}' })).toMatchObject({ kind: 'response', status: 200 });
    expect(called).toBe(1);
  });
});

describe('retry classification', () => {
  const now = new Date('2026-12-15T12:00:00Z');
  const resp = (status: number, headers: Record<string, string> = {}) => ({ kind: 'response' as const, status, headers: new Headers(headers), body: '' });
  it('maps statuses', () => {
    expect(classify(resp(204), now).kind).toBe('ok');
    for (const s of [400, 401, 403, 404, 410, 413, 422, 301, 302, 307]) expect(classify(resp(s), now).kind).toBe('permanent');
    for (const s of [408, 409, 425, 429, 500, 502, 503, 504]) expect(classify(resp(s), now).kind).toBe('transient');
    expect(classify(resp(302), now)).toMatchObject({ error: 'redirect' });
    expect(classify(resp(410), now)).toMatchObject({ gone: true });
  });
  it('treats network errors as transient, except after a send when retries are unsafe', () => {
    expect(classify({ kind: 'error', reason: 'timeout', requestSent: true }, now).kind).toBe('transient');
    expect(classify({ kind: 'error', reason: 'timeout', requestSent: true }, now, { noRetryAfterSend: true })).toMatchObject({ kind: 'permanent', error: 'timeout_after_send' });
    expect(classify({ kind: 'error', reason: 'connection_refused', requestSent: false }, now, { noRetryAfterSend: true }).kind).toBe('transient');
    expect(classify({ kind: 'error', reason: 'blocked_address', requestSent: false }, now).kind).toBe('permanent');
  });
  it('parses Retry-After seconds and dates', () => {
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('0', now)).toBe(1000);
    expect(parseRetryAfter(new Date(now.getTime() + 90_000).toUTCString(), now)).toBe(90_000);
    expect(parseRetryAfter('9999999', now)).toBe(24 * 3600 * 1000);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(classify(resp(429, { 'retry-after': '45' }), now)).toMatchObject({ kind: 'transient', retryAfterMs: 45_000 });
  });
});

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasOpenssl())('safeFetch over TLS with a pinned address', () => {
  it('sends the original hostname as SNI and Host, and verifies the certificate against it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moot-tls-'));
    try {
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=moot-callback.test', '-addext', 'subjectAltName=DNS:moot-callback.test'],
        { stdio: 'ignore' }
      );
      const cert = readFileSync(join(dir, 'cert.pem'));
      const server = createHttpsServer({ key: readFileSync(join(dir, 'key.pem')), cert }, (req, res) => {
        res.end(JSON.stringify({ host: req.headers.host, sni: (req.socket as import('node:tls').TLSSocket).servername }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      const resolve = async () => [{ address: '127.0.0.1', family: 4 as const }];
      try {
        const res = await safeFetch(`https://moot-callback.test:${port}/hook`, { method: 'POST', body: '{}' }, { allowPrivate: true, resolve, ca: cert });
        expect(await res.json()).toEqual({ host: `moot-callback.test:${port}`, sni: 'moot-callback.test' });
        await expect(safeFetch(`https://other-name.test:${port}/hook`, {}, { allowPrivate: true, resolve, ca: cert })).rejects.toMatchObject({ reason: 'tls_error', requestSent: false });
        await expect(safeFetch(`https://moot-callback.test:${port}/hook`, {}, { allowPrivate: true, resolve })).rejects.toMatchObject({ reason: 'tls_error' });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
