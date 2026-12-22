import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { generateWebhookSecret, testConfig, verifyWebhook, type MootConfig, type MootSettings } from '@moot/shared';
import { createDelivery, WEBHOOK_HINT, type DeliveryModule, type DeliveryOptions } from '../src/index.js';
import {
  DbAgents,
  FakeAudit,
  FakeNotifier,
  fakeSettings,
  outbox,
  postMessage,
  resetTables,
  silentLogger,
  sleep,
  startReceiver,
  upsertAgent,
  type Receiver
} from './helpers.js';

let t: TestDb;
let r: Receiver;
let audit: FakeAudit;
let notifier: FakeNotifier;
let agents: DbAgents;
let grokSecret: string;

const T0 = new Date('2026-12-15T12:00:00.000Z');
const at = (ms: number): Date => new Date(T0.getTime() + ms);
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

function make(config: Partial<MootConfig> = {}, now: () => Date = () => T0, opts: DeliveryOptions = {}, settings: Partial<MootSettings> = {}): DeliveryModule {
  return createDelivery({ db: t.db, config: testConfig(config), logger: silentLogger, audit, agents, notifier, settings: fakeSettings(settings) }, { now, ...opts });
}

const ts = (d: Date): number => Math.floor(d.getTime() / 1000);

beforeAll(async () => {
  t = await createTestDb('moot_delivery_dispatch');
  r = await startReceiver();
  agents = new DbAgents(t.db);
  for (const id of ['casey', 'duet', 'dot']) await upsertAgent(t.db, { id });
});
afterAll(async () => {
  await r.close();
  await t.drop();
});
beforeEach(async () => {
  await resetTables(t.db);
  audit = new FakeAudit();
  notifier = new FakeNotifier();
  r.requests.length = 0;
  r.setHandler((_req, res) => res.end('{}'));
  grokSecret = generateWebhookSecret();
  agents.secrets.set('grok', grokSecret);
  await upsertAgent(t.db, { id: 'grok', wakeType: 'webhook', wakeUrl: `${r.url}/grok`, debounceS: 300, skipIntents: ['info'] });
});

describe('webhook adapter', () => {
  it('sends one signed wake covering every due row, with ids only', async () => {
    const m1 = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0, intent: 'request' });
    const m2 = await postMessage(t.db, { from: 'casey', to: ['grok', 'dot'], at: T0 });
    const m3 = await postMessage(t.db, { from: 'duet', to: ['grok'], threadId: m1.threadId, at: T0, intent: 'question' });
    const d = make();
    const stats = await d.dispatcher.runOnce(T0);
    expect(stats).toEqual({ sent: 3, failed: 0, skipped: 1 }); // dot is a poll agent here
    expect(r.requests).toHaveLength(1);
    const req = r.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/grok');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['user-agent']).toBe('moot-wake/0.1.0');
    expect(req.headers['x-moot-agent']).toBe('grok');
    expect(req.headers['webhook-id']).toBe(m1.eventIds.grok);
    expect(req.headers['webhook-timestamp']).toBe(String(ts(T0)));
    expect(verifyWebhook(grokSecret, req.headers, req.body, { now: ts(T0) })).toBe(true);
    expect(verifyWebhook(generateWebhookSecret(), req.headers, req.body, { now: ts(T0) })).toBe(false);
    expect(JSON.parse(req.body)).toEqual({
      type: 'moot.wake',
      agent_id: 'grok',
      event_id: m1.eventIds.grok,
      pending: 3,
      oldest_seq: m1.seq,
      newest_seq: m3.seq,
      thread_ids: [m1.threadId, m2.threadId],
      from: ['duet', 'casey'],
      created_at: T0.toISOString(),
      hint: WEBHOOK_HINT
    });
    expect(req.body).not.toContain('secret body text');

    const rows = await outbox(t.db, 'grok');
    expect(rows.map((x) => x.status)).toEqual(['sent', 'sent', 'sent']);
    expect(rows[0]!.sent_at!.toISOString()).toBe(T0.toISOString());
    const woken = await t.db.query<{ woken_at: Date | null }>(`SELECT woken_at FROM deliveries WHERE agent_id = 'grok' ORDER BY seq`);
    expect(woken.rows.map((x) => x.woken_at?.toISOString())).toEqual([T0.toISOString(), T0.toISOString(), T0.toISOString()]);
    expect(audit.find('wake.sent')).toEqual([{ agentId: 'grok', action: 'wake.sent', target: m1.eventIds.grok, ok: true, channel: 'system' }]);
    // Nothing left to do.
    expect(await d.dispatcher.runOnce(at(10 * MIN))).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(r.requests).toHaveLength(1);
  });

  it('sends "Bearer <key>" as the Authorization header, without a signature', async () => {
    agents.secrets.set('grok', 'Bearer routine-key-0123456789');
    const m = await postMessage(t.db, { from: 'casey', to: ['grok'], at: T0 });
    expect(await make().dispatcher.runOnce(T0)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(r.requests).toHaveLength(1);
    const req = r.requests[0]!;
    expect(req.headers.authorization).toBe('Bearer routine-key-0123456789');
    expect(req.headers['webhook-id']).toBe(m.eventIds.grok);
    expect(req.headers['webhook-signature']).toBeUndefined();
    expect(req.headers['webhook-timestamp']).toBeUndefined();
    expect(JSON.parse(req.body)).toMatchObject({ type: 'moot.wake', agent_id: 'grok', pending: 1, hint: WEBHOOK_HINT });
    expect(req.body).not.toContain('routine-key');
  });

  it('does not send when the secret is neither a whsec_ secret nor a bearer key', async () => {
    agents.secrets.set('grok', 'routine-key-0123456789');
    await postMessage(t.db, { from: 'casey', to: ['grok'], at: T0 });
    await make().dispatcher.runOnce(T0);
    expect(r.requests).toHaveLength(0);
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'dead', last_error: 'invalid_secret' });
  });

  it('applies the skip rules: poll, disabled, skip intents, already read or acked', async () => {
    await upsertAgent(t.db, { id: 'sleepy', wakeType: 'webhook', wakeUrl: `${r.url}/sleepy`, status: 'disabled' });
    const poll = await postMessage(t.db, { from: 'grok', to: ['duet'], at: T0 });
    const disabled = await postMessage(t.db, { from: 'grok', to: ['sleepy'], at: T0 });
    const info = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0, intent: 'info' });
    const read = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    const acked = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    const wake = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0, intent: 'reply' });
    await t.db.query(`UPDATE deliveries SET delivered_at = $2 WHERE message_id = $1`, [read.messageId, T0]);
    await t.db.query(`UPDATE deliveries SET acked_at = $2 WHERE message_id = $1`, [acked.messageId, T0]);
    const stats = await make().dispatcher.runOnce(T0);
    expect(stats).toEqual({ sent: 1, failed: 0, skipped: 5 });
    const status = async (agent: string, m: { messageId: string }) =>
      (await t.db.query<{ status: string; last_error: string | null }>(`SELECT status, last_error FROM wake_outbox WHERE agent_id = $1 AND message_id = $2`, [agent, m.messageId])).rows[0];
    expect(await status('duet', poll)).toEqual({ status: 'skipped', last_error: 'poll' });
    expect(await status('sleepy', disabled)).toEqual({ status: 'skipped', last_error: 'agent_disabled' });
    expect(await status('grok', info)).toEqual({ status: 'skipped', last_error: 'skip_intent' });
    expect(await status('grok', read)).toEqual({ status: 'skipped', last_error: 'already_read' });
    expect(await status('grok', acked)).toEqual({ status: 'skipped', last_error: 'already_read' });
    expect(await status('grok', wake)).toEqual({ status: 'sent', last_error: null });
    expect(JSON.parse(r.requests[0]!.body)).toMatchObject({ pending: 1, event_id: wake.eventIds.grok });
    expect(audit.find('wake.skipped').map((a) => a.error).sort()).toEqual(['agent_disabled', 'already_read', 'poll', 'skip_intent']);
  });

  it('debounces per agent and covers everything pending with one wake', async () => {
    const d = make();
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await d.dispatcher.runOnce(T0);
    expect(r.requests).toHaveLength(1);
    const a = await postMessage(t.db, { from: 'duet', to: ['grok'], at: at(60 * SEC) });
    const b = await postMessage(t.db, { from: 'casey', to: ['grok'], at: at(2 * MIN) });
    await d.dispatcher.runOnce(at(60 * SEC));
    await d.dispatcher.runOnce(at(2 * MIN));
    expect(r.requests).toHaveLength(1);
    const rows = await outbox(t.db, 'grok');
    expect(rows.slice(1).map((x) => [x.status, x.next_attempt_at.toISOString()])).toEqual([
      ['pending', at(5 * MIN).toISOString()],
      ['pending', at(5 * MIN).toISOString()]
    ]);
    expect(await d.dispatcher.runOnce(at(4 * MIN + 59 * SEC))).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(await d.dispatcher.runOnce(at(5 * MIN))).toEqual({ sent: 2, failed: 0, skipped: 0 });
    expect(r.requests).toHaveLength(2);
    expect(JSON.parse(r.requests[1]!.body)).toMatchObject({ pending: 2, oldest_seq: a.seq, newest_seq: b.seq, from: ['duet', 'casey'] });
  });

  it('enforces the daily cap per UTC day', async () => {
    await upsertAgent(t.db, { id: 'grok', wakeType: 'webhook', wakeUrl: `${r.url}/grok`, debounceS: 0, dailyCap: 2 });
    const d = make();
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: at(1 * HOUR) });
    await d.dispatcher.runOnce(at(1 * HOUR));
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: at(2 * HOUR) });
    await d.dispatcher.runOnce(at(2 * HOUR));
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: at(3 * HOUR) });
    await d.dispatcher.runOnce(at(3 * HOUR));
    expect(r.requests).toHaveLength(2);
    const third = (await outbox(t.db, 'grok'))[2]!;
    expect(third.status).toBe('pending');
    expect(third.next_attempt_at.toISOString()).toBe('2026-12-16T00:00:00.000Z');
    expect(notifier.calls).toEqual([]); // the cap notification is for claude_fire
    await d.dispatcher.runOnce(new Date('2026-12-16T00:00:00.000Z'));
    expect(r.requests).toHaveLength(3);
  });

  it('retries transient failures with backoff and fresh signatures, then goes dead and notifies the owner', async () => {
    r.setHandler((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    const d = make();
    const m = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    const schedule = [0, 30 * SEC, 2 * MIN, 10 * MIN, 30 * MIN, 2 * HOUR];
    let when = T0.getTime();
    for (let i = 0; i < schedule.length; i++) {
      when += schedule[i]!;
      // One second early: nothing happens.
      if (i > 0) {
        expect(await d.dispatcher.runOnce(new Date(when - SEC))).toEqual({ sent: 0, failed: 0, skipped: 0 });
      }
      const stats = await d.dispatcher.runOnce(new Date(when));
      expect(stats.failed).toBe(1);
      expect(r.requests).toHaveLength(i + 1);
      const row = (await outbox(t.db, 'grok'))[0]!;
      expect(row.attempt).toBe(i + 1);
      if (i < schedule.length - 1) {
        expect(row.status).toBe('failed');
        expect(row.next_attempt_at.getTime()).toBe(when + schedule[i + 1]!);
        expect(row).toMatchObject({ last_error: 'http_503', last_status: 503 });
      } else {
        expect(row.status).toBe('dead');
      }
    }
    const ids = new Set(r.requests.map((x) => x.headers['webhook-id']));
    expect(ids).toEqual(new Set([m.eventIds.grok]));
    expect(new Set(r.requests.map((x) => x.headers['webhook-timestamp'])).size).toBe(6);
    expect(new Set(r.requests.map((x) => x.headers['webhook-signature'])).size).toBe(6);
    for (const req of r.requests) {
      expect(verifyWebhook(grokSecret, req.headers, req.body, { now: Number(req.headers['webhook-timestamp']) })).toBe(true);
    }
    expect(audit.find('wake.failed')).toHaveLength(5);
    expect(audit.find('wake.dead')).toEqual([{ agentId: 'grok', action: 'wake.dead', target: m.eventIds.grok, ok: false, error: 'http_503', channel: 'system' }]);
    expect(notifier.calls).toHaveLength(1);
    expect(notifier.calls[0]).toMatchObject({ kind: 'wake_failed', dedupeKey: 'dead:grok:2026-12-15' });
    expect(notifier.calls[0]!.text).toContain('grok');
    expect(notifier.calls[0]!.text).not.toContain('secret body text');
  });

  it.each([400, 401, 403, 404, 410, 413, 422])('does not retry HTTP %i', async (status) => {
    r.setHandler((_req, res) => {
      res.statusCode = status;
      res.end();
    });
    const d = make();
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    expect(await d.dispatcher.runOnce(T0)).toEqual({ sent: 0, failed: 1, skipped: 0 });
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'dead', attempt: 1, last_status: status, last_error: `http_${status}` });
    await d.dispatcher.runOnce(at(3 * HOUR));
    expect(r.requests).toHaveLength(1);
    expect(notifier.calls.map((c) => c.dedupeKey)).toEqual(['dead:grok:2026-12-15']);
  });

  it('treats a redirect as a permanent failure and never follows it', async () => {
    r.setHandler((_req, res) => {
      res.statusCode = 307;
      res.setHeader('location', `${r.url}/elsewhere`);
      res.end();
    });
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await make().dispatcher.runOnce(T0);
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'dead', last_error: 'redirect', last_status: 307 });
    expect(r.requests.map((x) => x.url)).toEqual(['/grok']);
  });

  it('honours 429 Retry-After and consumes at most one attempt per hour', async () => {
    r.setHandler((_req, res) => {
      res.statusCode = 429;
      res.setHeader('retry-after', '120');
      res.end();
    });
    const d = make();
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await d.dispatcher.runOnce(T0);
    let row = (await outbox(t.db, 'grok'))[0]!;
    expect(row).toMatchObject({ status: 'failed', attempt: 1, last_status: 429 });
    expect(row.next_attempt_at.toISOString()).toBe(at(2 * MIN).toISOString());
    await d.dispatcher.runOnce(at(2 * MIN));
    row = (await outbox(t.db, 'grok'))[0]!;
    expect(row.attempt).toBe(1);
    expect(row.next_attempt_at.toISOString()).toBe(at(4 * MIN).toISOString());
    await d.dispatcher.runOnce(at(4 * MIN));
    expect((await outbox(t.db, 'grok'))[0]!.attempt).toBe(1);
    await d.dispatcher.runOnce(at(HOUR + 5 * MIN));
    expect((await outbox(t.db, 'grok'))[0]!.attempt).toBe(2);
    expect(r.requests).toHaveLength(4);
    r.setHandler((_req, res) => res.end('ok'));
    await d.dispatcher.runOnce(at(2 * HOUR));
    expect((await outbox(t.db, 'grok'))[0]!.status).toBe('sent');
  });

  it('holds new rows while the agent is backing off', async () => {
    r.setHandler((_req, res) => {
      res.statusCode = 500;
      res.end();
    });
    const d = make();
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await d.dispatcher.runOnce(T0);
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: at(5 * SEC) });
    await d.dispatcher.runOnce(at(5 * SEC));
    expect(r.requests).toHaveLength(1);
    expect((await outbox(t.db, 'grok'))[1]!.next_attempt_at.toISOString()).toBe(at(30 * SEC).toISOString());
    r.setHandler((_req, res) => res.end());
    expect(await d.dispatcher.runOnce(at(30 * SEC))).toEqual({ sent: 2, failed: 0, skipped: 0 });
    expect(r.requests).toHaveLength(2);
    expect(JSON.parse(r.requests[1]!.body)).toMatchObject({ pending: 2 });
  });

  it('marks rows dead when the agent has no usable wake URL or secret', async () => {
    agents.secrets.delete('grok');
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await make().dispatcher.runOnce(T0);
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'dead', last_error: 'missing_secret', attempt: 0 });
    expect(r.requests).toHaveLength(0);
  });

  it('rejects private wake URLs when private callbacks are not allowed (SSRF at delivery)', async () => {
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await make({ allowPrivateCallbacks: false }).dispatcher.runOnce(T0);
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'dead', last_error: 'blocked_address' });
    await upsertAgent(t.db, { id: 'grok', wakeType: 'webhook', wakeUrl: `http://localhost:${r.port}/grok`, debounceS: 0 });
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await make({ allowPrivateCallbacks: false }).dispatcher.runOnce(T0);
    expect((await outbox(t.db, 'grok'))[1]).toMatchObject({ status: 'dead', last_error: 'blocked_address' });
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await make({ allowHttpCallbacks: false }).dispatcher.runOnce(T0);
    expect((await outbox(t.db, 'grok'))[2]).toMatchObject({ status: 'dead', last_error: 'invalid_url' });
    expect(r.requests).toHaveLength(0);
  });

  it('never double-sends when several dispatchers run at once', async () => {
    r.setHandler(async (_req, res) => {
      await sleep(300);
      res.end();
    });
    for (let i = 0; i < 3; i++) await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    const ds = [make(), make(), make(), make()];
    const results = await Promise.all(ds.map((d) => d.dispatcher.runOnce(T0)));
    expect(r.requests).toHaveLength(1);
    expect(results.reduce((n, s) => n + s.sent, 0)).toBe(3);
    expect((await outbox(t.db, 'grok')).every((x) => x.status === 'sent')).toBe(true);
    // And again later, with interleaved passes: still one wake per debounce window.
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: at(10 * MIN) });
    await Promise.all(ds.map((d) => d.dispatcher.runOnce(at(10 * MIN))));
    expect(r.requests).toHaveLength(2);
  });

  it('recovers rows left in sending by a crashed dispatcher', async () => {
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await t.db.query(`UPDATE wake_outbox SET status = 'sending', updated_at = $1 WHERE agent_id = 'grok'`, [at(-10 * MIN)]);
    await make().dispatcher.runOnce(T0);
    expect(r.requests).toHaveLength(1);
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'sent', attempt: 1 });
  });

  it('runs a polling loop with start/stop', async () => {
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: new Date(Date.now() - 1000) });
    const d = make({ dispatcherIntervalMs: 50 }, () => new Date());
    d.dispatcher.start();
    d.dispatcher.start(); // idempotent
    for (let i = 0; i < 50 && r.requests.length === 0; i++) await sleep(20);
    await d.dispatcher.stop();
    expect(r.requests).toHaveLength(1);
    expect((await outbox(t.db, 'grok'))[0]!.status).toBe('sent');
  });

  it('stop() waits briefly for an in-flight wake, then aborts it (retried later)', async () => {
    r.setHandler(() => {
      /* never answers */
    });
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: new Date(Date.now() - 1000) });
    const d = make({ dispatcherIntervalMs: 50 }, () => new Date(), { stopGraceMs: 100 });
    d.dispatcher.start();
    for (let i = 0; i < 50 && r.requests.length === 0; i++) await sleep(20);
    expect(r.requests).toHaveLength(1);
    const t1 = Date.now();
    await d.dispatcher.stop();
    expect(Date.now() - t1).toBeLessThan(2000);
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'failed', attempt: 1, last_error: 'aborted' });
  });
});

describe('settings', () => {
  it('gives up after wake_max_attempts, also when it is lowered between tries', async () => {
    r.setHandler((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    const settings = { wake_max_attempts: 10 };
    const d = make({}, () => T0, {}, settings);
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await t.db.query(`UPDATE wake_outbox SET attempt = 7 WHERE agent_id = 'grok'`);
    await d.dispatcher.runOnce(T0);
    // Past the end of the backoff list: the last delay again.
    let row = (await outbox(t.db, 'grok'))[0]!;
    expect(row).toMatchObject({ status: 'failed', attempt: 8 });
    expect(row.next_attempt_at.toISOString()).toBe(at(2 * HOUR).toISOString());
    settings.wake_max_attempts = 3;
    await d.dispatcher.runOnce(at(2 * HOUR));
    row = (await outbox(t.db, 'grok'))[0]!;
    expect(row).toMatchObject({ status: 'dead', attempt: 9 });
  });

  it('alerts after wake_no_read_alert_seconds', async () => {
    const d = make({}, () => T0, {}, { wake_no_read_alert_seconds: 600 });
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await d.dispatcher.runOnce(T0);
    await d.dispatcher.runOnce(at(10 * MIN - SEC));
    expect(notifier.calls).toEqual([]);
    await d.dispatcher.runOnce(at(10 * MIN + SEC));
    expect(notifier.calls).toHaveLength(1);
    expect(notifier.calls[0]!.text).toContain('within 10 minutes');
  });
});

describe('wake-no-read monitor', () => {
  it('alerts the owner once per agent when a wake is not followed by a read', async () => {
    const d = make();
    const m1 = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    const m2 = await postMessage(t.db, { from: 'casey', to: ['grok'], at: T0 });
    const m3 = await postMessage(t.db, { from: 'casey', to: ['grok'], at: T0 });
    await d.dispatcher.runOnce(T0);
    await t.db.query(`UPDATE deliveries SET delivered_at = $2 WHERE message_id = $1`, [m3.messageId, at(MIN)]);
    await d.dispatcher.runOnce(at(2 * HOUR - SEC));
    expect(notifier.calls).toEqual([]);
    await d.dispatcher.runOnce(at(2 * HOUR + SEC));
    expect(notifier.calls).toHaveLength(1);
    expect(notifier.calls[0]).toMatchObject({ kind: 'wake_no_read', dedupeKey: 'noread:grok:2026-12-15' });
    expect(notifier.calls[0]!.text).toContain('grok');
    expect(notifier.calls[0]!.text).toContain('2 message(s)');
    expect(notifier.calls[0]!.text).toContain(`oldest seq ${m1.seq}`);
    const alerted = await t.db.query<{ message_id: string; wake_alerted_at: Date | null }>(`SELECT message_id, wake_alerted_at FROM deliveries WHERE agent_id = 'grok' ORDER BY seq`);
    expect(alerted.rows.map((x) => [x.message_id, x.wake_alerted_at?.toISOString() ?? null])).toEqual([
      [m1.messageId, at(2 * HOUR + SEC).toISOString()],
      [m2.messageId, at(2 * HOUR + SEC).toISOString()],
      [m3.messageId, null]
    ]);
    await d.dispatcher.runOnce(at(3 * HOUR));
    expect(notifier.calls).toHaveLength(1);
  });
});
