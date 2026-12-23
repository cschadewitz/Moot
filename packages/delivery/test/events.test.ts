import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { canonicalJson, generateWebhookSecret, JsonRpcError, newThreadId, RPC, sha256Hex, testConfig, verifyWebhook, type MootConfig } from '@moot/shared';
import { createDelivery, MESSAGE_CREATED_DESCRIPTOR, subscriptionId, type DeliveryModule } from '../src/index.js';
import { ctxFor, DbAgents, echoHandler, FakeAudit, FakeNotifier, fakeSettings, resetTables, silentLogger, startReceiver, upsertAgent, type Receiver } from './helpers.js';

let t: TestDb;
let r: Receiver;
let audit: FakeAudit;
let agents: DbAgents;
let clock: Date;

const T0 = new Date('2026-12-15T12:00:00.000Z');

function make(config: Partial<MootConfig> = {}, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): DeliveryModule {
  return createDelivery(
    {
      db: t.db,
      config: testConfig(config),
      logger: silentLogger,
      audit,
      agents,
      notifier: new FakeNotifier(),
      settings: fakeSettings(),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {})
    },
    { now: () => clock, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }
  );
}

async function rpcError(p: Promise<unknown>): Promise<JsonRpcError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(JsonRpcError);
    return e as JsonRpcError;
  }
  throw new Error('expected a JsonRpcError');
}

function subParams(url: string, secret: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: 'message.created', arguments: {}, delivery: { mode: 'webhook', url, secret }, ...extra };
}

beforeAll(async () => {
  t = await createTestDb('moot_delivery_events');
  r = await startReceiver();
  agents = new DbAgents(t.db);
  await upsertAgent(t.db, { id: 'dot', wakeType: 'events' });
  await upsertAgent(t.db, { id: 'grok', wakeType: 'webhook' });
});
afterAll(async () => {
  await r.close();
  await t.drop();
});
beforeEach(async () => {
  await resetTables(t.db);
  audit = new FakeAudit();
  clock = T0;
  r.setHandler(echoHandler);
  r.requests.length = 0;
});

describe('events/list', () => {
  it('returns message.created for an events agent', async () => {
    const d = make();
    expect(await d.events.list(ctxFor('dot'), {})).toEqual({ events: [MESSAGE_CREATED_DESCRIPTOR] });
    expect(MESSAGE_CREATED_DESCRIPTOR.delivery).toEqual(['webhook']);
  });
  it('rejects agents whose wake type is not events', async () => {
    const d = make();
    const calls = [() => d.events.list(ctxFor('grok'), {}), () => d.events.subscribe(ctxFor('grok'), {}), () => d.events.unsubscribe(ctxFor('grok'), {})];
    for (const call of calls) {
      const e = await rpcError(call());
      expect(e.code).toBe(RPC.Forbidden);
      expect(e.message).toBe('Forbidden');
      expect(e.data).toEqual({ reason: 'events_not_enabled' });
    }
  });
});

describe('events/subscribe', () => {
  it('verifies the callback with a signed challenge, stores the subscription and returns a deterministic id', async () => {
    const d = make();
    const secret = generateWebhookSecret();
    const url = `${r.url}/dot/events`;
    const res = await d.events.subscribe(ctxFor('dot'), subParams(url, secret, { cursor: 'ignored', maxAgeMs: 5 }));
    const expectedId = 'sub_' + sha256Hex(canonicalJson(['dot', url, 'message.created', {}])).slice(0, 24);
    expect(res).toEqual({ id: expectedId, refreshBefore: new Date(T0.getTime() + 24 * 3600_000).toISOString(), cursor: null, truncated: false });
    expect(subscriptionId('dot', url, 'message.created', {})).toBe(expectedId);

    expect(r.requests).toHaveLength(1);
    const v = r.requests[0]!;
    expect(v.headers['content-type']).toBe('application/json');
    expect(v.headers['x-mcp-subscription-id']).toBe(expectedId);
    expect(v.headers['webhook-id']).toMatch(/^msg_verification_[A-Za-z0-9_-]+$/);
    expect(v.headers['user-agent']).toMatch(/^moot-wake\//);
    const body = JSON.parse(v.body) as { type: string; challenge: string };
    expect(body.type).toBe('verification');
    expect(Buffer.from(body.challenge, 'base64url')).toHaveLength(32);
    expect(verifyWebhook(secret, v.headers, v.body, { now: Math.floor(T0.getTime() / 1000) })).toBe(true);

    const row = await t.db.query<{ agent_id: string; url: string; secret_ciphertext: string; thread_id: string | null }>(
      'SELECT agent_id, url, secret_ciphertext, thread_id FROM event_subscriptions WHERE id = $1',
      [expectedId]
    );
    expect(row.rows[0]).toMatchObject({ agent_id: 'dot', url, thread_id: null });
    expect(row.rows[0]!.secret_ciphertext).not.toContain(secret.slice(6));
    expect(audit.actions()).toEqual(['events.verify', 'events.subscribe']);
    expect(audit.find('events.subscribe')[0]).toMatchObject({ agentId: 'dot', target: expectedId, ok: true, channel: 'mcp' });
  });

  it('caches verification per (agent, url) for 24 h', async () => {
    const d = make();
    const url = `${r.url}/cache`;
    await d.events.subscribe(ctxFor('dot'), subParams(url, generateWebhookSecret()));
    await d.events.subscribe(ctxFor('dot'), subParams(url, generateWebhookSecret(), { arguments: { thread_id: newThreadId() } }));
    expect(r.requests).toHaveLength(1);
    clock = new Date(T0.getTime() + 25 * 3600_000);
    await d.events.subscribe(ctxFor('dot'), subParams(url, generateWebhookSecret()));
    expect(r.requests).toHaveLength(2);
  });

  it.each([
    ['http_4xx', (_: unknown, res: import('node:http').ServerResponse) => { res.statusCode = 404; res.end(); }],
    ['http_4xx', (_: unknown, res: import('node:http').ServerResponse) => { res.statusCode = 301; res.setHeader('location', 'https://example.com'); res.end(); }],
    ['http_5xx', (_: unknown, res: import('node:http').ServerResponse) => { res.statusCode = 503; res.end(); }],
    ['challenge_failed', (_: unknown, res: import('node:http').ServerResponse) => { res.end(JSON.stringify({ challenge: 'wrong' })); }],
    ['challenge_failed', (_: unknown, res: import('node:http').ServerResponse) => { res.end('not json'); }]
  ] as const)('fails verification with %s and stores nothing', async (reason, handler) => {
    r.setHandler(handler);
    const d = make();
    const e = await rpcError(d.events.subscribe(ctxFor('dot'), subParams(`${r.url}/bad`, generateWebhookSecret())));
    expect(e.code).toBe(RPC.CallbackEndpointError);
    expect(e.code).toBe(-32015);
    expect(e.message).toBe('CallbackEndpointError');
    expect(e.data).toEqual({ reason });
    expect((await t.db.query('SELECT 1 FROM event_subscriptions')).rowCount).toBe(0);
    expect((await t.db.query('SELECT 1 FROM event_verifications')).rowCount).toBe(0);
    expect(audit.find('events.verify')[0]).toMatchObject({ ok: false, error: reason });
  });

  it('fails verification with connection_refused, timeout and tls_error', async () => {
    const d = make({}, { timeoutMs: 300 });
    let e = await rpcError(d.events.subscribe(ctxFor('dot'), subParams('http://127.0.0.1:1/x', generateWebhookSecret())));
    expect(e.data).toEqual({ reason: 'connection_refused' });
    r.setHandler(() => {
      /* never answer */
    });
    e = await rpcError(d.events.subscribe(ctxFor('dot'), subParams(`${r.url}/hang`, generateWebhookSecret())));
    expect(e.data).toEqual({ reason: 'timeout' });
    r.setHandler(echoHandler);
    e = await rpcError(d.events.subscribe(ctxFor('dot'), subParams(`https://127.0.0.1:${r.port}/tls`, generateWebhookSecret())));
    expect(e.data).toEqual({ reason: 'tls_error' });
  });

  it('validates params', async () => {
    const d = make();
    const secret = generateWebhookSecret();
    const url = `${r.url}/v`;
    const cases: Array<[Record<string, unknown> | unknown, number, unknown?]> = [
      [null, RPC.InvalidParams],
      [{ delivery: { mode: 'webhook', url, secret } }, RPC.InvalidParams],
      [{ ...subParams(url, secret), name: 'message.deleted' }, RPC.NotFound, { kind: 'event' }],
      [subParams(url, secret, { arguments: { other: 1 } }), RPC.InvalidParams],
      [subParams(url, secret, { arguments: { thread_id: 7 } }), RPC.InvalidParams],
      [subParams(url, secret, { arguments: 'x' }), RPC.InvalidParams],
      [{ ...subParams(url, secret), delivery: { mode: 'poll', url, secret } }, RPC.Unsupported, { feature: 'deliveryMode', value: 'poll' }],
      [{ ...subParams(url, secret), delivery: { url, secret } }, RPC.InvalidParams],
      [subParams(url, 'whsec_short'), RPC.InvalidParams],
      [subParams(url, 'plain-secret-that-is-long-enough-but-wrong'), RPC.InvalidParams],
      [subParams(`ftp://example.com/x`, secret), RPC.InvalidParams],
      [subParams(`https://u:p@example.com/x`, secret), RPC.InvalidParams],
      [subParams(`https://example.com/${'a'.repeat(2050)}`, secret), RPC.InvalidParams],
      [subParams(url, secret, { ttlMs: 'soon' }), RPC.InvalidParams]
    ];
    for (const [params, code, data] of cases) {
      const e = await rpcError(d.events.subscribe(ctxFor('dot'), params));
      expect(e.code, JSON.stringify(params).slice(0, 120)).toBe(code);
      if (data !== undefined) expect(e.data).toEqual(data);
    }
    expect(r.requests).toHaveLength(0);
  });

  it('rejects http callbacks unless allowed and private addresses unless allowed (SSRF), without calling them', async () => {
    const secret = generateWebhookSecret();
    let e = await rpcError(make({ allowHttpCallbacks: false }).events.subscribe(ctxFor('dot'), subParams(`${r.url}/x`, secret)));
    expect(e.code).toBe(RPC.InvalidParams);
    e = await rpcError(make({ allowPrivateCallbacks: false }).events.subscribe(ctxFor('dot'), subParams(`${r.url}/x`, secret)));
    expect(e.code).toBe(RPC.InvalidParams);
    expect(e.data).toEqual({ reason: 'url_not_allowed' });
    e = await rpcError(make({ allowPrivateCallbacks: false }).events.subscribe(ctxFor('dot'), subParams(`http://localhost:${r.port}/x`, secret)));
    expect(e.data).toEqual({ reason: 'url_not_allowed' });
    e = await rpcError(make({ allowPrivateCallbacks: false, allowHttpCallbacks: false }).events.subscribe(ctxFor('dot'), subParams('https://169.254.169.254/latest/meta-data', secret)));
    expect(e.data).toEqual({ reason: 'url_not_allowed' });
    expect(r.requests).toHaveLength(0);
  });

  it('applies the TTL rules', async () => {
    const d = make();
    const url = `${r.url}/ttl`;
    const exp = async (ttl: unknown, threadless = true) => {
      const params = subParams(url, generateWebhookSecret(), ttl === 'omit' ? {} : { ttlMs: ttl });
      if (!threadless) params.arguments = { thread_id: newThreadId() };
      const res = (await d.events.subscribe(ctxFor('dot'), params)) as { refreshBefore: string };
      return new Date(res.refreshBefore).getTime() - T0.getTime();
    };
    expect(await exp('omit')).toBe(24 * 3600_000);
    expect(await exp(null)).toBe(7 * 24 * 3600_000);
    expect(await exp(1000)).toBe(5 * 60_000);
    expect(await exp(-5)).toBe(5 * 60_000);
    expect(await exp(30 * 24 * 3600_000)).toBe(7 * 24 * 3600_000);
    expect(await exp(3600_000)).toBe(3600_000);
  });

  it('limits an agent to 5 active subscriptions; refreshing an existing one is allowed', async () => {
    const d = make();
    const url = `${r.url}/many`;
    const params = Array.from({ length: 5 }, () => subParams(url, generateWebhookSecret(), { arguments: { thread_id: newThreadId() } }));
    for (const p of params) await d.events.subscribe(ctxFor('dot'), p);
    const e = await rpcError(d.events.subscribe(ctxFor('dot'), subParams(url, generateWebhookSecret())));
    expect(e.code).toBe(RPC.ResourceExhausted);
    expect(e.message).toBe('ResourceExhausted');
    expect(e.data).toEqual({ limit: 'subscriptions', max: 5 });
    await d.events.subscribe(ctxFor('dot'), { ...params[0]!, delivery: { mode: 'webhook', url, secret: generateWebhookSecret() } });
    // Expired subscriptions do not count.
    await t.db.query(`UPDATE event_subscriptions SET refresh_before = $1 WHERE id IN (SELECT id FROM event_subscriptions ORDER BY id LIMIT 1)`, [new Date(T0.getTime() - 1000)]);
    await d.events.subscribe(ctxFor('dot'), subParams(url, generateWebhookSecret()));
  });

  it('upserts on the same key: replaces the secret, keeps the previous one for 10 minutes, resets the TTL', async () => {
    const d = make();
    const url = `${r.url}/rotate`;
    const s1 = generateWebhookSecret();
    const s2 = generateWebhookSecret();
    const a = (await d.events.subscribe(ctxFor('dot'), subParams(url, s1, { ttlMs: 600_000 }))) as { id: string };
    clock = new Date(T0.getTime() + 60_000);
    const b = (await d.events.subscribe(ctxFor('dot'), subParams(url, s2))) as { id: string; refreshBefore: string };
    expect(b.id).toBe(a.id);
    expect(b.refreshBefore).toBe(new Date(clock.getTime() + 24 * 3600_000).toISOString());
    const rows = await t.db.query<{ n: number; prev: Date | null; has_prev: boolean }>(
      `SELECT count(*) OVER ()::int AS n, prev_secret_expires_at AS prev, prev_secret_ciphertext IS NOT NULL AS has_prev FROM event_subscriptions`
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.has_prev).toBe(true);
    expect(rows.rows[0]!.prev!.toISOString()).toBe(new Date(clock.getTime() + 600_000).toISOString());
    // Same secret again: no new rotation window.
    clock = new Date(T0.getTime() + 120_000);
    await d.events.subscribe(ctxFor('dot'), subParams(url, s2));
    const again = await t.db.query<{ prev: Date | null }>(`SELECT prev_secret_expires_at AS prev FROM event_subscriptions`);
    expect(again.rows[0]!.prev!.toISOString()).toBe(new Date(T0.getTime() + 60_000 + 600_000).toISOString());
  });

  it('works through the fetchImpl hook', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(String(input));
      const body = JSON.parse(String(init?.body)) as { challenge: string };
      return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
    }) as typeof fetch;
    const d = make({ allowPrivateCallbacks: false, allowHttpCallbacks: false }, { fetchImpl });
    const res = (await d.events.subscribe(ctxFor('dot'), subParams('https://callbacks.example.com/moot', generateWebhookSecret()))) as { id: string };
    expect(res.id).toMatch(/^sub_[0-9a-f]{24}$/);
    expect(calls).toEqual(['https://callbacks.example.com/moot']);
  });
});

describe('events/unsubscribe', () => {
  it('deletes the subscription and is idempotent', async () => {
    const d = make();
    const url = `${r.url}/unsub`;
    const threadId = newThreadId();
    const { id } = (await d.events.subscribe(ctxFor('dot'), subParams(url, generateWebhookSecret(), { arguments: { thread_id: threadId } }))) as { id: string };
    // Different arguments: a different key, nothing deleted.
    expect(await d.events.unsubscribe(ctxFor('dot'), { name: 'message.created', arguments: {}, delivery: { url } })).toEqual({});
    expect((await t.db.query('SELECT 1 FROM event_subscriptions WHERE id = $1', [id])).rowCount).toBe(1);
    expect(await d.events.unsubscribe(ctxFor('dot'), { name: 'message.created', arguments: { thread_id: threadId }, delivery: { mode: 'webhook', url } })).toEqual({});
    expect((await t.db.query('SELECT 1 FROM event_subscriptions WHERE id = $1', [id])).rowCount).toBe(0);
    expect(await d.events.unsubscribe(ctxFor('dot'), { name: 'message.created', arguments: { thread_id: threadId }, delivery: { url } })).toEqual({});
    expect(await d.events.unsubscribe(ctxFor('dot'), { name: 'nope', delivery: { url } })).toEqual({});
    expect(audit.find('events.unsubscribe').map((a) => a.target)).toContain(id);
  });
  it('validates params', async () => {
    const d = make();
    for (const p of [null, { name: 'message.created' }, { name: 'message.created', delivery: {} }, { delivery: { url: 'https://x.example' } }, { name: 'message.created', arguments: 3, delivery: { url: 'https://x.example' } }]) {
      expect((await rpcError(d.events.unsubscribe(ctxFor('dot'), p))).code).toBe(RPC.InvalidParams);
    }
  });
  it('only touches the caller’s own subscriptions', async () => {
    await upsertAgent(t.db, { id: 'dot-two', wakeType: 'events' });
    const d = make();
    const url = `${r.url}/own`;
    await d.events.subscribe(ctxFor('dot'), subParams(url, generateWebhookSecret()));
    await d.events.unsubscribe(ctxFor('dot-two'), { name: 'message.created', arguments: {}, delivery: { url } });
    expect((await t.db.query(`SELECT 1 FROM event_subscriptions WHERE agent_id = 'dot'`)).rowCount).toBe(1);
  });
});
