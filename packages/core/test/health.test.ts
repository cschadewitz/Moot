import type { AgentHealth, MootSettings, SettingsService } from '@moot/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHealth } from '../src/health.js';
import { addAgent, ctxFor, setup, type Env } from './helpers.js';

let env: Env;
const now = new Date();
const HOUR = 3600_000;
const ago = (hours: number): Date => new Date(now.getTime() - hours * HOUR);

beforeAll(async () => {
  env = await setup('moot_core_health');
  await addAgent(env, 'sender', 'agent', { limits: { posts_per_hour: 10_000 } });
  await addAgent(env, 'hook', 'agent', { wake: { type: 'webhook', url: 'https://hook.example/wake' } });
  await addAgent(env, 'poller', 'agent');
  await addAgent(env, 'person', 'human', { wake: { type: 'webhook', url: 'https://person.example/wake' } });
});
beforeEach(async () => {
  await env.t.db.query('DELETE FROM threads');
  await env.t.db.query(`UPDATE agents SET status = 'active', paused_at = NULL, last_seen_at = $1`, [ago(1)]);
});
afterAll(async () => {
  await env.t.drop();
});

async function health(over: Partial<MootSettings> = {}): Promise<Record<string, AgentHealth>> {
  const settings = { get: async () => ({ ...(await env.core.settings.get()), wake_no_read_alert_seconds: 7200, ...over }) } as SettingsService;
  const list = await createHealth(env.t.db, settings, () => now).agents({});
  return Object.fromEntries(list.map((a) => [a.agent_id, a]));
}

interface Setup {
  intent?: 'info';
  /** Hours ago. */
  sent?: number;
  read?: number;
  acked?: number;
  woken?: number;
  wake?: { status: string; at?: number; error?: string };
}
/** Post a message, then put its delivery and wake row in the wanted state. */
async function message(to: string, s: Setup = {}): Promise<void> {
  const m = await env.core.messages.postMessage(await ctxFor(env, 'sender'), { to, body: 'private text', ...(s.intent ? { intent: s.intent } : {}) });
  const at = (h: number | undefined): Date | null => (h === undefined ? null : ago(h));
  await env.t.db.query('UPDATE deliveries SET created_at = $2, delivered_at = $3, acked_at = $4, woken_at = $5 WHERE message_id = $1', [
    m.message_id, ago(s.sent ?? 1), at(s.read), at(s.acked), at(s.woken)
  ]);
  const w = s.wake ?? { status: 'skipped' };
  await env.t.db.query(
    `UPDATE wake_outbox SET status = $2, updated_at = $3::timestamptz, last_error = $4, sent_at = CASE WHEN $2 = 'sent' THEN $3::timestamptz END WHERE message_id = $1`,
    [m.message_id, w.status, ago(w.at ?? 1), w.error ?? null]
  );
}

describe('agent health', () => {
  it('lists every agent except moot, quiet ones as ok', async () => {
    const h = await health();
    expect(Object.keys(h)).toEqual(['hook', 'person', 'poller', 'sender']);
    expect(h.hook).toEqual({
      agent_id: 'hook', display_name: 'HOOK', kind: 'agent', status: 'active', paused: false, wake_type: 'webhook',
      last_seen_at: ago(1).toISOString(), unread: 0, unacked: 0, waiting: 0, oldest_waiting_at: null, last_wake_at: null,
      wakes_pending: 0, wakes_retrying: 0, wakes_dead: 0, last_wake_error: null, level: 'ok', reasons: []
    });
  });

  it('counts unread, unacknowledged and waiting messages, and treats skipped wakes as normal', async () => {
    await message('poller', { sent: 20 });
    await message('poller', { sent: 30, intent: 'info' });
    await message('poller', { sent: 40, read: 2 });
    await message('poller', { sent: 50, acked: 2 });
    expect((await health()).poller).toMatchObject({ unread: 2, unacked: 1, waiting: 1, oldest_waiting_at: ago(20).toISOString(), level: 'ok', reasons: [] });
  });

  it('reports a message that asks for a reply and waited over 24 hours', async () => {
    await message('poller', { sent: 26.5 });
    await message('poller', { sent: 3 });
    await message('poller', { sent: 2 });
    const h = (await health()).poller!;
    expect(h).toMatchObject({ level: 'problem', reasons: ['Has not read 3 messages that ask for a reply. The oldest has waited 26 hours.'] });
    expect(JSON.stringify(h)).not.toContain('private text');
  });

  it('reports a given-up wake until a later one works', async () => {
    await message('hook', { read: 1, wake: { status: 'dead', at: 10, error: 'http_404' } });
    await message('hook', { read: 1, wake: { status: 'sent', at: 12 } });
    expect((await health()).hook).toMatchObject({
      level: 'problem', wakes_dead: 1, last_wake_error: 'http_404', last_wake_at: ago(12).toISOString(),
      reasons: ['Moot gave up on 1 wake-up in the last 7 days, and none has worked since. The receiver does not know the wake-up address (http_404).']
    });
    await message('hook', { read: 1, wake: { status: 'sent', at: 9 } });
    expect((await health()).hook).toMatchObject({ level: 'ok', wakes_dead: 1, last_wake_error: null, reasons: [] });
  });

  it('forgets a given-up wake after 7 days, and ignores old ones of an agent that now polls', async () => {
    await message('hook', { read: 1, wake: { status: 'dead', at: 7 * 24 + 1, error: 'http_404' } });
    await message('poller', { read: 1, wake: { status: 'dead', at: 10, error: 'http_404' } });
    const h = await health();
    expect(h.hook).toMatchObject({ level: 'ok', wakes_dead: 0, last_wake_error: null });
    expect(h.poller).toMatchObject({ level: 'ok', wakes_dead: 1, reasons: [] });
  });

  it('warns about retries, with the newest error', async () => {
    await message('hook', { wake: { status: 'failed', at: 0.5, error: 'http_503' } });
    await message('hook', { wake: { status: 'failed', at: 0.2, error: 'timeout' } });
    await message('hook', { wake: { status: 'pending' } });
    expect((await health()).hook).toMatchObject({
      level: 'warning', wakes_pending: 1, wakes_retrying: 2, last_wake_error: 'timeout',
      reasons: ['2 wake-ups failed and will be tried again. The receiver did not answer in time (timeout).']
    });
  });

  it('warns when a woken agent has not read within the configured time', async () => {
    await message('hook', { sent: 4, woken: 3, wake: { status: 'sent', at: 3 } });
    expect((await health()).hook).toMatchObject({ level: 'warning', reasons: ['Was woken 3 hours ago but has still not read 1 message.'] });
    expect((await health({ wake_no_read_alert_seconds: 4 * 3600 })).hook!.level).toBe('ok');
  });

  it('warns about an agent never seen, but not a human', async () => {
    await env.t.db.query('UPDATE agents SET last_seen_at = NULL');
    const h = await health();
    expect(h.poller).toMatchObject({ level: 'warning', last_seen_at: null });
    expect(h.poller!.reasons[0]).toContain('never connected');
    expect(h.person!.level).toBe('ok');
  });

  it('never rates a human worse than warning, and gives every reason', async () => {
    await message('person', { sent: 80, wake: { status: 'dead', at: 70, error: 'missing_secret' } });
    const h = (await health()).person!;
    expect(h.level).toBe('warning');
    expect(h.reasons).toHaveLength(2);
    expect(h.reasons[1]).toBe('Has not read 1 message that asks for a reply. It has waited 3 days.');
  });

  it('judges nothing else on a disabled or paused agent', async () => {
    for (const a of ['hook', 'poller', 'person']) await message(a, { sent: 80 });
    await env.t.db.query(`UPDATE agents SET status = 'disabled' WHERE id = 'hook'`);
    await env.t.db.query(`UPDATE agents SET paused_at = now() WHERE id = 'person'`);
    let h = await health();
    expect(h.hook).toMatchObject({ level: 'off', paused: false, status: 'disabled', waiting: 1, reasons: [expect.stringContaining('Disabled')] });
    expect(h.person).toMatchObject({ level: 'off', paused: true, reasons: [expect.stringContaining('Paused')] });
    await env.t.db.query('UPDATE agents SET paused_at = NULL');
    h = await health({ paused: true });
    expect(h.poller).toMatchObject({ level: 'off', paused: true, reasons: [expect.stringContaining('all agents')] });
    expect(h.person).toMatchObject({ level: 'warning', paused: false });
  });
});
