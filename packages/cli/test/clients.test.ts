import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MootAdminClient, MootApiError, MootClient, MootNetworkError, UsageError } from '@moot/cli';
import { FakeServer, TOKEN } from './helpers.js';

let s: FakeServer;
beforeEach(async () => {
  s = await new FakeServer().start();
});
afterEach(async () => s.stop());

describe('MootClient', () => {
  it('returns parsed JSON and sends the bearer only in the Authorization header', async () => {
    s.on('GET', '/v1/messages', { body: { messages: [], next_seq: 9, has_more: false } });
    const c = new MootClient({ url: `${s.url}/`, token: TOKEN });
    expect(c.baseUrl).toBe(s.url);
    await expect(c.readMessages({ since_seq: 9, unread_only: true })).resolves.toEqual({ messages: [], next_seq: 9, has_more: false });
    const req = s.requests[0]!;
    expect(req.query).toEqual({ since_seq: '9', unread_only: 'true' });
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(req.query) + req.path).not.toContain(TOKEN);
  });

  it('throws MootApiError with code, status, details and retryAfter', async () => {
    s.on('POST', '/v1/messages', { status: 422, body: { error: { code: 'secret_detected', message: 'Looks like a credential', details: { pattern: 'github_token' } } } });
    const c = new MootClient({ url: s.url, token: TOKEN });
    const e = await c.postMessage({ to: 'grok', body: 'x' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MootApiError);
    expect(e).toMatchObject({ status: 422, code: 'secret_detected', message: 'Looks like a credential', details: { pattern: 'github_token' } });
  });

  it('rejects bad base URLs with UsageError', () => {
    expect(() => new MootClient({ url: 'not a url', token: TOKEN })).toThrow(UsageError);
    expect(() => new MootClient({ url: 'https://moot.example/?token=x', token: TOKEN })).toThrow(UsageError);
    expect(() => new MootClient({ url: 'https://moot.example', token: '' })).toThrow(UsageError);
  });
});

describe('timeouts and aborts', () => {
  let hang: Server;
  let url: string;
  beforeEach(async () => {
    hang = createServer(() => {
      /* never answers */
    });
    await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    hang.closeAllConnections();
    await new Promise<void>((resolve) => hang.close(() => resolve()));
  });

  it('a request that takes too long is a MootNetworkError', async () => {
    const c = new MootClient({ url, token: TOKEN, timeoutMs: 100 });
    const e = await c.listAgents().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MootNetworkError);
    expect((e as Error).message).toContain('timed out');
  });

  it('waitForMessages honours an abort signal', async () => {
    const c = new MootClient({ url, token: TOKEN });
    const ac = new AbortController();
    const p = c.waitForMessages({ timeout_s: 20 }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MootNetworkError);
    expect((e as Error).message).toContain('aborted');
  });
});

describe('MootAdminClient', () => {
  it('maps methods to admin routes and encodes path segments', async () => {
    s.on('DELETE', '/admin/v1/ingest-sources/ing%2F1', { status: 204 });
    s.on('POST', '/admin/v1/threads/thr_1/reopen', { body: { id: 'thr_1' } });
    s.on('PUT', '/admin/v1/oauth/clients/https%3A%2F%2Fclient.example%2Fmeta/agent', { body: { client_id: 'x' } });
    const a = new MootAdminClient({ url: s.url, token: 'admin' });
    await expect(a.deleteIngestSource('ing/1')).resolves.toBeUndefined();
    await a.reopenThread('thr_1');
    await a.bindOAuthClient('https://client.example/meta', 'dot');
    expect(s.calls()).toEqual([
      'DELETE /admin/v1/ingest-sources/ing%2F1',
      'POST /admin/v1/threads/thr_1/reopen',
      'PUT /admin/v1/oauth/clients/https%3A%2F%2Fclient.example%2Fmeta/agent'
    ]);
    expect(s.requests[1]!.headers['content-type']).toBe('application/json');
    expect(s.requests[1]!.body).toEqual({});
    expect(s.requests[2]!.body).toEqual({ agent_id: 'dot' });
    expect(s.requests.every((r) => r.headers.authorization === 'Bearer admin')).toBe(true);
  });
});
