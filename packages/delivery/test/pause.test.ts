import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { generateWebhookSecret, testConfig } from '@moot/shared';
import { createDelivery, type DeliveryModule } from '../src/index.js';
import {
  ctxFor,
  DbAgents,
  FakeAudit,
  FakeNotifier,
  fakeSettings,
  outbox,
  postMessage,
  resetTables,
  silentLogger,
  startReceiver,
  upsertAgent,
  type Receiver
} from './helpers.js';

let t: TestDb;
let r: Receiver;
let audit: FakeAudit;
let agents: DbAgents;
let settings: ReturnType<typeof fakeSettings>;
let d: DeliveryModule;
let clock: Date;

const T0 = new Date('2026-12-15T12:00:00.000Z');
const at = (ms: number): Date => new Date(T0.getTime() + ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOTHING = { sent: 0, failed: 0, skipped: 0 };

const pause = (id: string): Promise<unknown> => t.db.query('UPDATE agents SET paused_at = $2 WHERE id = $1', [id, T0]);
const resume = (id: string): Promise<unknown> => t.db.query('UPDATE agents SET paused_at = NULL WHERE id = $1', [id]);

beforeAll(async () => {
  t = await createTestDb('moot_delivery_pause');
  r = await startReceiver();
  agents = new DbAgents(t.db);
});
afterAll(async () => {
  await r.close();
  await t.drop();
});
beforeEach(async () => {
  await resetTables(t.db);
  await t.db.query('TRUNCATE settings_changes');
  await t.db.query(`DELETE FROM agents WHERE id <> 'moot'`);
  audit = new FakeAudit();
  settings = fakeSettings();
  clock = T0;
  r.requests.length = 0;
  await upsertAgent(t.db, { id: 'duet' });
  for (const id of ['grok', 'casey'] as const) {
    agents.secrets.set(id, generateWebhookSecret());
    await upsertAgent(t.db, { id, kind: id === 'casey' ? 'human' : 'agent', wakeType: 'webhook', wakeUrl: `${r.url}/${id}`, skipIntents: ['info'] });
  }
  d = createDelivery({ db: t.db, config: testConfig(), logger: silentLogger, audit, agents, notifier: new FakeNotifier(), settings }, { now: () => clock });
});

describe('wakes of a paused agent', () => {
  it('stay untouched while paused and go out as one wake afterwards, without the messages it read', async () => {
    await pause('grok');
    const a = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    const read = await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0, intent: 'info' });
    const b = await postMessage(t.db, { from: 'duet', to: ['grok'], at: at(HOUR) });
    const before = await outbox(t.db, 'grok');
    expect(await d.dispatcher.runOnce(at(HOUR))).toEqual(NOTHING);
    expect(await outbox(t.db, 'grok')).toEqual(before);
    expect(before.map((x) => x.status)).toEqual(['pending', 'pending', 'pending', 'pending']);
    expect(r.requests).toHaveLength(0);
    expect(audit.entries).toEqual([]);

    await t.db.query('UPDATE deliveries SET delivered_at = $2 WHERE message_id = $1', [read.messageId, at(HOUR)]);
    await resume('grok');
    expect(await d.dispatcher.runOnce(at(2 * HOUR))).toEqual({ sent: 2, failed: 0, skipped: 2 });
    expect(r.requests).toHaveLength(1);
    expect(JSON.parse(r.requests[0]!.body)).toMatchObject({ agent_id: 'grok', pending: 2, oldest_seq: a.seq, newest_seq: b.seq });
  });

  it('wait for everyone but humans while all agents are paused', async () => {
    settings.values.paused = true;
    await postMessage(t.db, { from: 'duet', to: ['grok', 'casey'], at: T0 });
    expect(await d.dispatcher.runOnce(T0)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(r.requests.map((x) => x.url)).toEqual(['/casey']);
    settings.values.paused = false;
    expect(await d.dispatcher.runOnce(at(MIN))).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(r.requests.map((x) => x.url)).toEqual(['/casey', '/grok']);
  });

  it('do not take the turn of other agents', async () => {
    // More paused agents than one pass handles (200), all due before grok.
    await t.db.query(
      `INSERT INTO agents (id, display_name, provider, kind, wake_type, paused_at)
       SELECT 'paused-' || n, 'P', 'test', 'agent', 'webhook', now() FROM generate_series(1, 201) n`
    );
    await postMessage(t.db, { from: 'duet', to: Array.from({ length: 201 }, (_, i) => `paused-${i + 1}`), at: at(-HOUR) });
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    expect(await d.dispatcher.runOnce(T0)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(r.requests.map((x) => x.url)).toEqual(['/grok']);
  });

  it.each(['agent', 'all'] as const)('are held when the pause (%s) begins after the pass has picked the agent', async (which) => {
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    const get = agents.get.bind(agents);
    agents.get = async (id) => {
      if (which === 'agent') await pause(id);
      else settings.values.paused = true;
      return get(id);
    };
    try {
      expect(await d.dispatcher.runOnce(T0)).toEqual(NOTHING);
    } finally {
      agents.get = get;
    }
    expect(r.requests).toHaveLength(0);
    expect((await outbox(t.db, 'grok'))[0]).toMatchObject({ status: 'pending', attempt: 0 });
    // The lease was given back: the wake goes out as soon as the pause ends.
    await resume('grok');
    settings.values.paused = false;
    expect(await d.dispatcher.runOnce(T0)).toEqual({ sent: 1, failed: 0, skipped: 0 });
  });

  it('finishes a wake that is already being sent when the pause begins', async () => {
    await postMessage(t.db, { from: 'duet', to: ['grok'], at: T0 });
    r.setHandler(async (_req, res) => {
      await pause('grok');
      res.end('{}');
    });
    expect(await d.dispatcher.runOnce(T0)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect((await outbox(t.db, 'grok'))[0]!.status).toBe('sent');
  });

  it('events: a resumed agent has 24 h to subscribe again before its old wakes are skipped', async () => {
    await upsertAgent(t.db, { id: 'dot', wakeType: 'events' });
    await pause('dot');
    const m = await postMessage(t.db, { from: 'duet', to: ['dot'], at: T0 });
    await d.dispatcher.runOnce(at(48 * HOUR));
    await resume('dot');
    await t.db.query(
      `INSERT INTO settings_changes (ts, actor, target_type, target, field, old_value, new_value) VALUES ($1, 'admin-token', 'agent', 'dot', 'paused', 'true', 'false')`,
      [at(48 * HOUR)]
    );
    expect(await d.dispatcher.runOnce(at(49 * HOUR))).toEqual(NOTHING);
    expect((await outbox(t.db, 'dot'))[0]!.status).toBe('pending');
    // No subscription within the day: skipped, as without a pause.
    expect(await d.dispatcher.runOnce(at(73 * HOUR))).toEqual({ sent: 0, failed: 0, skipped: 1 });

    await t.db.query(`UPDATE wake_outbox SET status = 'pending', next_attempt_at = $1`, [at(49 * HOUR)]);
    clock = at(50 * HOUR);
    r.setHandler((req, res) => {
      const { challenge } = JSON.parse(req.body) as { challenge?: string };
      res.end(JSON.stringify({ challenge }));
    });
    await d.events.subscribe(ctxFor('dot'), {
      name: 'message.created',
      arguments: {},
      delivery: { mode: 'webhook', url: `${r.url}/dot`, secret: generateWebhookSecret() }
    });
    expect(await d.dispatcher.runOnce(clock)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(JSON.parse(r.requests.at(-1)!.body)).toMatchObject({ data: { message_id: m.messageId, pending: 1 } });
  });
});
