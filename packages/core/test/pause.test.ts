import { defaultSettings, silentLogger, type MessageService, type SettingsService } from '@moot/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMaintenance } from '../src/maintenance.js';
import { createMessageService } from '../src/messages.js';
import { addAgent, count, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
/** Settings with every agent paused, and core parts that use them. */
let allPaused: SettingsService;
let pausedMessages: MessageService;
const ctx = { ip: '192.0.2.10', actor: 'owner:password' };

interface Change {
  actor: string;
  target_type: string;
  target: string;
  field: string;
  old_value: unknown;
  new_value: unknown;
}
/** Change-log rows written since the last call, by field. */
let lastChange = 0;
async function newChanges(): Promise<Change[]> {
  const r = await env.t.db.query<Change & { id: number }>(
    'SELECT id, actor, target_type, target, field, old_value, new_value FROM settings_changes WHERE id > $1 ORDER BY field',
    [lastChange]
  );
  lastChange = Math.max(lastChange, ...r.rows.map((x) => Number(x.id)));
  return r.rows.map(({ id: _id, ...x }) => x);
}
const fields = (c: Change[]): unknown[] => c.map((x) => [x.field, x.old_value, x.new_value]);

beforeAll(async () => {
  env = await setup('moot_core_pause', { notifyAgentId: 'owner' });
  await addAgent(env, 'owner', 'human');
  for (const id of ['grok', 'duet', 'dot']) await addAgent(env, id);
  await addAgent(env, 'mailer', 'service');
  allPaused = { ...env.core.settings, get: async () => ({ ...defaultSettings(env.config), paused: true }) };
  const { audit, notifier } = env.core;
  pausedMessages = createMessageService({ db: env.t.db, config: env.config, logger: silentLogger, audit, notifier, settings: allPaused, sign: async () => null });
});
afterAll(async () => {
  await env.t.drop();
});
beforeEach(async () => {
  await env.t.db.query('UPDATE agents SET paused_at = NULL');
  await newChanges();
});

describe('posting while paused', () => {
  it('is refused before any other check, also for a retry, while reading and acking still work', async () => {
    const grok = await ctxFor(env, 'grok');
    const msg = { to: 'duet', body: 'hi', idempotency_key: 'k1' };
    const first = await env.core.messages.postMessage(grok, msg);
    await env.core.admin.updateAgent(ctx, 'grok', { paused: true });
    await expectMootError(env.core.messages.postMessage(grok, msg), 'agent_paused');
    await expectMootError(env.core.messages.postMessage(grok, { to: [], body: '' }), 'agent_paused');
    const audit = await env.core.admin.listAudit(ctx, { action: 'messages.post', limit: 1 });
    expect(audit[0]).toMatchObject({ agent_id: 'grok', ok: false, error: 'agent_paused' });

    const m = await env.core.messages.postMessage(await ctxFor(env, 'duet'), { to: 'grok', body: 'still delivered' });
    const read = await env.core.messages.readMessages(grok, {});
    expect(read.messages.map((x) => x.id)).toContain(m.message_id);
    await env.core.messages.ack(grok, { message_ids: [m.message_id] });

    await env.core.admin.updateAgent(ctx, 'grok', { paused: false });
    expect((await env.core.messages.postMessage(grok, msg)).message_id).toBe(first.message_id);
  });

  it('also stops changing group members', async () => {
    const grok = await ctxFor(env, 'grok');
    const g = await env.core.messages.postMessage(grok, { thread_kind: 'group', to: ['duet'], body: 'hi' });
    await env.core.admin.updateAgent(ctx, 'grok', { paused: true });
    await expectMootError(env.core.messages.updateThreadMembers(grok, { thread_id: g.thread_id, add: ['dot'] }), 'agent_paused');
    await env.core.admin.updateAgent(ctx, 'grok', { paused: false });
    await env.core.messages.updateThreadMembers(grok, { thread_id: g.thread_id, add: ['dot'] });
  });

  it('pausing all agents stops agents and services but not humans', async () => {
    await expectMootError(pausedMessages.postMessage(await ctxFor(env, 'grok'), { to: 'duet', body: 'x' }), 'agent_paused');
    await expectMootError(pausedMessages.postMessage(await ctxFor(env, 'mailer'), { to: 'duet', body: 'x' }), 'agent_paused');
    const owner = await ctxFor(env, 'owner');
    await pausedMessages.postMessage(owner, { to: 'duet', body: 'x' });
    const { agents } = await pausedMessages.listAgents(owner);
    expect(Object.fromEntries(agents.map((a) => [a.id, a.paused]))).toEqual({ dot: true, duet: true, grok: true, mailer: true, moot: false, owner: false });
    // A human paused on their own cannot post.
    await env.core.admin.updateAgent(ctx, 'owner', { paused: true });
    await expectMootError(env.core.messages.postMessage(owner, { to: 'duet', body: 'x' }), 'agent_paused');
  });
});

describe('updateAgent and setWake', () => {
  it('pauses once, resumes, and logs only real changes', async () => {
    const a = await env.core.admin.updateAgent(ctx, 'dot', { paused: true });
    expect(a.paused_at).not.toBeNull();
    expect(await newChanges()).toEqual([{ actor: 'owner:password', target_type: 'agent', target: 'dot', field: 'paused', old_value: false, new_value: true }]);
    const updates = (): Promise<number> => count(env, `SELECT count(*)::int AS n FROM audit_log WHERE action = 'admin.agent.update' AND target = 'dot'`);
    const audited = await updates();
    expect(await env.core.admin.updateAgent(ctx, 'dot', { paused: true })).toEqual(a);
    expect(await newChanges()).toEqual([]);
    expect(await updates()).toBe(audited);
    expect((await env.core.admin.updateAgent({}, 'dot', { paused: false })).paused_at).toBeNull();
    expect(await newChanges()).toMatchObject([{ actor: 'admin-token', field: 'paused', old_value: true, new_value: false }]);
    await expectMootError(env.core.admin.updateAgent(ctx, 'dot', { paused: 'maybe' as never }), 'invalid_request');
    await expectMootError(env.core.admin.updateAgent(ctx, 'moot', { paused: true }), 'forbidden');
  });

  it('broadcast is on by default and can be turned off', async () => {
    const mk = (id: string, extra = {}) => env.core.admin.createAgent(ctx, { id, display_name: id, provider: 'x', kind: 'agent', ...extra });
    expect((await mk('b1')).can_broadcast).toBe(true);
    expect((await mk('b2', { can_broadcast: false })).can_broadcast).toBe(false);
    expect((await env.core.admin.updateAgent(ctx, 'b1', { can_broadcast: false })).can_broadcast).toBe(false);
    expect(fields(await newChanges())).toEqual([['can_broadcast', true, false]]);
  });

  it('logs every changed field and no unchanged one', async () => {
    await env.core.admin.updateAgent(ctx, 'duet', {
      display_name: 'Duet',
      description: 'd',
      provider: 'test',
      can_write: true,
      status: 'disabled',
      limits: { posts_per_hour: 7, max_recipients: 10 }
    });
    expect(fields(await newChanges())).toEqual([
      ['description', null, 'd'],
      ['display_name', 'DUET', 'Duet'],
      ['limits.posts_per_hour', 20, 7],
      ['status', 'active', 'disabled']
    ]);
    await env.core.admin.updateAgent(ctx, 'duet', { status: 'active' });
  });

  it('never logs a wake URL or secret', async () => {
    const url = 'https://example.com/hooks/url-key';
    const secret = 'Bearer secret-key-0123456789';
    const set = (w: object) => env.core.admin.setWake(ctx, 'dot', { type: 'webhook', ...w });
    await set({ url, secret });
    expect(fields(await newChanges())).toEqual([
      ['wake.debounce_s', 0, 300],
      ['wake.secret', null, 'set'],
      ['wake.type', 'poll', 'webhook'],
      ['wake.url', null, 'set']
    ]);
    // The same values again: nothing changed, although the secret is encrypted anew.
    await set({ url, secret });
    expect(await newChanges()).toEqual([]);
    await set({ url: `${url}2`, secret: null, daily_cap: 5, skip_intents: ['info'] });
    expect(fields(await newChanges())).toEqual([
      ['wake.daily_cap', null, 5],
      ['wake.secret', 'set', 'changed'],
      ['wake.skip_intents', [], ['info']],
      ['wake.url', 'set', 'changed']
    ]);
    await env.core.admin.setWake(ctx, 'dot', { type: 'poll' });
    expect(fields(await newChanges())).toEqual(
      expect.arrayContaining([
        ['wake.secret', 'set', null],
        ['wake.url', 'set', null]
      ])
    );
    const log = await env.t.db.query<{ text: string }>('SELECT coalesce(string_agg(c::text, chr(10)), $1) AS text FROM settings_changes c', ['']);
    expect(log.rows[0]!.text).not.toMatch(/url-key|secret-key|example\.com/);
  });

  it('changes nothing when the change cannot be logged', async () => {
    await env.t.db.query('ALTER TABLE settings_changes RENAME TO settings_changes_away');
    try {
      await expect(env.core.admin.updateAgent(ctx, 'dot', { paused: true })).rejects.toThrow();
    } finally {
      await env.t.db.query('ALTER TABLE settings_changes_away RENAME TO settings_changes');
    }
    expect((await env.core.admin.getAgent(ctx, 'dot')).paused_at).toBeNull();
  });
});

describe('24-hour unread alert', () => {
  it('waits while the agent, or every agent, is paused', async () => {
    const owner = await ctxFor(env, 'owner');
    await addAgent(env, 'sleeper');
    const m = await env.core.messages.postMessage(owner, { to: 'sleeper', body: 'x' });
    const alerted = (): Promise<number> =>
      count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE message_id = $1 AND pending_alerted_at IS NOT NULL', [m.message_id]);
    const later = new Date(Date.now() + 25 * 3600_000);
    await env.core.admin.updateAgent(ctx, 'sleeper', { paused: true });
    await env.core.maintenance.runOnce(later);
    expect(await alerted()).toBe(0);
    await env.core.admin.updateAgent(ctx, 'sleeper', { paused: false });
    const texts: string[] = [];
    const notifier = { notifyOwner: async (_k: string, text: string) => void texts.push(text) };
    await createMaintenance(env.t.db, allPaused, silentLogger, notifier).runOnce(later);
    expect(await alerted()).toBe(0);
    expect(texts).toEqual([]);
    // Resumed and still unread: now it alerts.
    await createMaintenance(env.t.db, env.core.settings, silentLogger, notifier).runOnce(later);
    expect(await alerted()).toBe(1);
    expect(texts.join()).toContain(' for sleeper ');
  });
});
