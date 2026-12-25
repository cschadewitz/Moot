import { MootError } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { http, makeHarness, SAMPLE_MESSAGE, SAMPLE_THREAD, TOKENS } from './fakes.js';

describe('REST authentication', () => {
  it('answers 401 with a realm challenge and audits auth.failed', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'GET', '/v1/agents', { token: null });
    expect(r.status).toBe(401);
    expect(r.res.headers.get('www-authenticate')).toBe('Bearer realm="moot"');
    expect(r.json).toEqual({ error: { code: 'unauthorized', message: 'Missing or invalid credentials' } });
    expect(h.audit.entries).toEqual([
      expect.objectContaining({ agentId: null, action: 'auth.failed', target: 'none', ok: false, error: 'unauthorized', channel: 'rest' })
    ]);
    expect(h.messages.calls).toHaveLength(0);
  });

  it('accepts the token in x-api-key and x-auth-token', async () => {
    const h = makeHarness();
    for (const name of ['x-api-key', 'x-auth-token']) {
      const r = await http(h.app, 'GET', '/v1/me', { token: null, headers: { [name]: TOKENS.grok } });
      expect(r.status).toBe(200);
      expect(r.json.agent_id).toBe('grok');
    }
  });

  it('requires authentication for unknown /v1 paths, then answers 404', async () => {
    const h = makeHarness();
    expect((await http(h.app, 'GET', '/v1/nope', { token: null })).status).toBe(401);
    const r = await http(h.app, 'GET', '/v1/nope');
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe('not_found');
  });
});

describe('REST endpoints', () => {
  it('GET /v1/me returns the principal', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'GET', '/v1/me', { token: TOKENS.dot });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ agent_id: 'dot', kind: 'agent', can_write: false, scopes: ['moot:read', 'moot:events'], auth_type: 'oauth' });
  });

  it('GET /v1/agents calls listAgents with channel rest', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'GET', '/v1/agents');
    expect(r.status).toBe(200);
    expect(r.json.agents[0].id).toBe('grok');
    expect(h.messages.last()).toMatchObject({ method: 'listAgents', ctx: { channel: 'rest', principal: { agentId: 'grok' } } });
  });

  it('GET /v1/messages parses the query', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'GET', '/v1/messages?since_seq=5&unread_only=false&thread_id=thr_1&limit=10');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ messages: [SAMPLE_MESSAGE], next_seq: 5, has_more: false });
    expect(h.messages.last().args[0]).toEqual({ since_seq: 5, unread_only: false, thread_id: 'thr_1', limit: 10 });

    const cases: Array<[string, unknown]> = [
      ['unread_only=1', { unread_only: true }],
      ['unread_only=0', { unread_only: false }],
      ['unread_only=TRUE', { unread_only: true }],
      ['thread_id=thr_1&history=true', { thread_id: 'thr_1', history: true }],
      ['thread_id=thr_1&history=0', { thread_id: 'thr_1', history: false }],
      ['since_seq=&unread_only=&thread_id=&limit=', {}],
      ['', {}]
    ];
    for (const [q, expected] of cases) {
      expect((await http(h.app, 'GET', `/v1/messages?${q}`)).status).toBe(200);
      expect(h.messages.last().args[0]).toEqual(expected);
    }
  });

  it('GET /v1/messages rejects bad query values with 400 invalid_request', async () => {
    const h = makeHarness();
    for (const q of ['since_seq=abc', 'since_seq=-1', 'since_seq=1.5', 'limit=0', 'limit=201', 'unread_only=maybe', 'history=maybe']) {
      const r = await http(h.app, 'GET', `/v1/messages?${q}`);
      expect(r.status, q).toBe(400);
      expect(r.json.error.code).toBe('invalid_request');
      expect(r.json.error.message).toMatch(new RegExp(q.split('=')[0]!));
    }
    expect(h.messages.calls).toHaveLength(0);
  });

  it('GET /v1/messages/wait passes since_seq, timeout_s and an abort signal tied to the request', async () => {
    const h = makeHarness();
    const controller = new AbortController();
    const r = await http(h.app, 'GET', '/v1/messages/wait?since_seq=3&timeout_s=5', { signal: controller.signal });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ messages: [], next_seq: 3, has_more: false });
    expect(h.messages.last()).toMatchObject({ method: 'waitForMessages', args: [{ since_seq: 3, timeout_s: 5 }] });
    const signal = h.messages.signals.at(-1)!;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
    expect((await http(h.app, 'GET', '/v1/messages/wait?timeout_s=soon')).status).toBe(400);
  });

  it('POST /v1/messages posts and answers 201', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'POST', '/v1/messages', { body: { to: 'duet', body: 'hello', intent: 'info', unknown_field: 1 } });
    expect(r.status).toBe(201);
    expect(r.json).toEqual({
      message_id: 'msg_01JABCDEFGHJKMNPQRSTVWXYZ1',
      thread_id: 'thr_01JABCDEFGHJKMNPQRSTVWXYZ1',
      seq: 7,
      hop: 0,
      delivered_to: ['duet'],
      thread_kind: 'direct',
      mentioned: []
    });
    expect(h.messages.last()).toMatchObject({ method: 'postMessage', ctx: { channel: 'rest' }, args: [{ to: 'duet', body: 'hello', intent: 'info' }] });
  });

  it('POST /v1/messages starts a broadcast and posts in a thread without `to`', async () => {
    const h = makeHarness();
    for (const body of [{ thread_kind: 'broadcast', subject: 'S', body: '@duet hi' }, { thread_id: 'thr_1', body: 'hi' }]) {
      expect((await http(h.app, 'POST', '/v1/messages', { body })).status).toBe(201);
      expect(h.messages.last().args[0]).toEqual(body);
    }
  });

  it('POST /v1/threads/:id/members changes the thread in the path', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'POST', '/v1/threads/thr_1/members', { body: { thread_id: 'thr_other', add: ['duet'], remove: ['dot'] } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ thread_id: 'thr_1', members: ['grok', 'duet'], added: ['duet'], removed: ['dot'] });
    expect(h.messages.last()).toMatchObject({ method: 'updateThreadMembers', ctx: { channel: 'rest' }, args: [{ thread_id: 'thr_1', add: ['duet'], remove: ['dot'] }] });

    const calls = h.messages.calls.length;
    for (const body of [{}, { add: 'duet' }, { add: [7] }, { add: Array.from({ length: 51 }, (_, i) => `a${i}`) }]) {
      expect((await http(h.app, 'POST', '/v1/threads/thr_1/members', { body })).status).toBe(400);
    }
    const denied = await http(h.app, 'POST', '/v1/threads/thr_1/members', { token: TOKENS.dot, body: { add: ['duet'] } });
    expect(denied.json.error.code).toBe('read_only_agent');
    expect(h.messages.calls).toHaveLength(calls);
  });

  it('POST /v1/messages rejects invalid JSON, non-objects, bad fields and bodies over 64 KiB', async () => {
    const h = makeHarness();
    const bad = await http(h.app, 'POST', '/v1/messages', { body: '{not json' });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe('invalid_request');
    expect((await http(h.app, 'POST', '/v1/messages', { body: '[1,2]' })).status).toBe(400);
    expect((await http(h.app, 'POST', '/v1/messages', { body: '' })).status).toBe(400);
    const field = await http(h.app, 'POST', '/v1/messages', { body: { to: 'duet', body: '', intent: 'shout' } });
    expect(field.status).toBe(400);
    expect(field.json.error.message).toMatch(/body: must not be empty/);
    expect(field.json.error.message).toMatch(/intent: must be one of request, reply, info, question/);
    const big = await http(h.app, 'POST', '/v1/messages', { body: { to: 'duet', body: 'x'.repeat(70 * 1024) } });
    expect(big.status).toBe(413);
    expect(big.json.error.code).toBe('too_large');
    expect(h.messages.calls).toHaveLength(0);
  });

  it('POST /v1/acks acks', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'POST', '/v1/acks', { body: { up_to_seq: 12 } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ acked: 2 });
    expect(h.messages.last()).toMatchObject({ method: 'ack', args: [{ up_to_seq: 12 }] });
    expect((await http(h.app, 'POST', '/v1/acks', { body: {} })).status).toBe(400);
    expect((await http(h.app, 'POST', '/v1/acks', { body: { message_ids: Array.from({ length: 1001 }, (_, i) => `m${i}`) } })).status).toBe(400);
  });

  it('accepts values above the default limits: core enforces the current setting', async () => {
    const h = makeHarness();
    expect((await http(h.app, 'GET', '/v1/messages?limit=200')).status).toBe(200);
    expect((await http(h.app, 'GET', '/v1/threads?limit=200')).status).toBe(200);
    expect((await http(h.app, 'GET', '/v1/threads?limit=201')).status).toBe(400);
    expect((await http(h.app, 'POST', '/v1/acks', { body: { message_ids: Array.from({ length: 1000 }, (_, i) => `m${i}`) } })).status).toBe(200);
    const post = (n: number) => http(h.app, 'POST', '/v1/messages', { body: { to: 'duet', body: 'x', subject: 's'.repeat(n) } });
    expect((await post(1000)).status).toBe(201);
    expect((await post(1001)).status).toBe(400);
  });

  it('GET /v1/threads parses limit and before', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'GET', '/v1/threads?limit=5&before=abc');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ threads: [SAMPLE_THREAD], next_cursor: null });
    expect(h.messages.last()).toMatchObject({ method: 'listThreads', args: [{ limit: 5, before: 'abc' }] });
    expect((await http(h.app, 'GET', '/v1/threads?limit=x')).status).toBe(400);
  });
});

describe('identity over REST', () => {
  it('maps the three operations, and publishes the keys to anyone', async () => {
    const h = makeHarness();
    expect((await http(h.app, 'POST', '/v1/identity/prove', { body: { audience: 'dot' } })).status).toBe(200);
    expect(h.identity.last()).toMatchObject({ method: 'proveIdentity', args: [{ audience: 'dot' }] });
    expect((await http(h.app, 'GET', '/v1/messages/msg_7/proof')).status).toBe(200);
    expect(h.identity.last()).toMatchObject({ method: 'getMessageProof', args: [{ message_id: 'msg_7' }] });
    expect((await http(h.app, 'POST', '/v1/proofs/verify', { body: { proof: 'a.b.c', audience: 'x' } })).status).toBe(200);
    expect(h.identity.last()).toMatchObject({ method: 'verifyProof', args: [{ proof: 'a.b.c', audience: 'x' }] });
    expect((await http(h.app, 'POST', '/v1/proofs/verify', { body: { proof: 'a.b.c' }, token: null })).status).toBe(401);

    const keys = await http(h.app, 'GET', '/.well-known/moot-keys.json', { token: null });
    expect(keys.json).toEqual({ keys: [] });
    expect(keys.res.headers.get('cache-control')).toBe('public, max-age=300');
  });
});

describe('REST errors and scopes', () => {
  it('sets Retry-After on rate_limited', async () => {
    const h = makeHarness();
    h.messages.failNext = new MootError('rate_limited', 'Posting too fast', { retryAfter: 120 });
    const r = await http(h.app, 'POST', '/v1/messages', { body: { to: 'duet', body: 'x' } });
    expect(r.status).toBe(429);
    expect(r.res.headers.get('retry-after')).toBe('120');
    expect(r.json).toEqual({ error: { code: 'rate_limited', message: 'Posting too fast', retry_after: 120 } });
  });

  it('maps MootError codes to ERROR_HTTP_STATUS', async () => {
    const h = makeHarness();
    const cases: Array<[MootError, number]> = [
      [new MootError('not_participant', 'no'), 403],
      [new MootError('unknown_agent', 'who', { details: { unknown: ['zed'] } }), 404],
      [new MootError('thread_closed', 'closed'), 409],
      [new MootError('secret_detected', 'secret', { details: { pattern: 'aws_access_key' } }), 422],
      [new MootError('too_large', 'big'), 413]
    ];
    for (const [e, status] of cases) {
      h.messages.failNext = e;
      const r = await http(h.app, 'POST', '/v1/messages', { body: { to: 'duet', body: 'x' } });
      expect(r.status).toBe(status);
      expect(r.json).toEqual(e.toBody());
      expect(r.res.headers.get('retry-after')).toBeNull();
    }
  });

  it('answers 500 internal for unexpected errors without details', async () => {
    const h = makeHarness();
    h.messages.failNext = new TypeError('secret detail');
    const r = await http(h.app, 'GET', '/v1/agents');
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ error: { code: 'internal', message: 'Internal error' } });
  });

  it('answers 403 insufficient_scope when the credential lacks the scope', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'POST', '/v1/messages', { token: TOKENS.readScope, body: { to: 'grok', body: 'x' } });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('insufficient_scope');
    expect(r.json.error.details).toEqual({ required_scope: 'moot:write' });
    expect(r.res.headers.get('www-authenticate')).toBe('Bearer realm="moot", error="insufficient_scope", scope="moot:write"');
    expect(h.audit.entries.at(-1)).toMatchObject({ agentId: 'duet', action: 'auth.insufficient_scope', target: 'moot:write', channel: 'rest' });
    expect(h.messages.calls).toHaveLength(0);
  });

  it('answers 403 read_only_agent when a read-only agent writes', async () => {
    const h = makeHarness();
    const r = await http(h.app, 'POST', '/v1/acks', { token: TOKENS.dot, body: { up_to_seq: 1 } });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('read_only_agent');
    expect(h.messages.calls).toHaveLength(0);
  });
});
