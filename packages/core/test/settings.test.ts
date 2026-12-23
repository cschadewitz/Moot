import { silentLogger, testConfig, type AdminContext, type MootSettings, type RequestContext, type SettingKey } from '@moot/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCore } from '../src/index.js';
import { addAgent, count, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
let ann: RequestContext;
let bob: RequestContext;
let casey: RequestContext;
const owner: AdminContext = { actor: 'owner:github', ip: '203.0.113.7' };

beforeAll(async () => {
  env = await setup('moot_core_settings');
  for (const id of ['ann', 'bob']) await addAgent(env, id, 'agent', { limits: { posts_per_hour: 10_000 } });
  await addAgent(env, 'casey', 'human');
  await addAgent(env, 'gone', 'human');
  await env.core.admin.updateAgent({}, 'gone', { status: 'disabled' });
  [ann, bob, casey] = [await ctxFor(env, 'ann'), await ctxFor(env, 'bob'), await ctxFor(env, 'casey')];
});
afterAll(async () => {
  await env.t.drop();
});
beforeEach(async () => {
  await env.t.db.query('TRUNCATE settings, settings_changes');
});
afterEach(async () => {
  await env.t.db.query('TRUNCATE settings');
});

const set = (patch: Partial<Record<SettingKey, unknown>>, ctx = owner) => env.core.settings.update(ctx, patch);
const current = async (key: SettingKey) => (await env.core.settings.get())[key];
const post = (from: RequestContext, to: string, over: { thread_id?: string; subject?: string } = {}) => env.core.messages.postMessage(from, { to, body: 'hi', ...over });
const maxHops = async (id: string) => (await env.t.db.query<{ max_hops: number }>('SELECT max_hops FROM threads WHERE id = $1', [id])).rows[0]!.max_hops;

describe('settings service', () => {
  it('starts with the defaults, taken from the environment where it sets one', async () => {
    const core = createCore({ db: env.t.db, config: testConfig({ databaseUrl: env.t.url, retention: { bodyDays: 7, auditDays: 90 } }), logger: silentLogger });
    expect(await core.settings.get()).toMatchObject({ max_hops: 6, read_default_limit: 20, body_retention_days: 7, audit_retention_days: 90 });
    for (const v of await core.settings.list({})) expect(v).toEqual({ key: v.key, value: v.default, default: v.default, updated_at: null, updated_by: null });
  });

  it('stores a change with its author, and null goes back to the default', async () => {
    const views = await set({ ack_max_ids: 500, paused: true });
    expect(views.find((v) => v.key === 'ack_max_ids')).toEqual({
      key: 'ack_max_ids', value: 500, default: 100, updated_at: expect.stringMatching(/Z$/), updated_by: 'owner:github'
    });
    // Another process sees it at once.
    const other = createCore({ db: env.t.db, config: env.config, logger: silentLogger });
    expect(await other.settings.get()).toMatchObject({ ack_max_ids: 500, paused: true });
    await set({ ack_max_ids: null });
    expect(await env.core.settings.get()).toMatchObject({ ack_max_ids: 100, paused: true });
    expect(await count(env, 'SELECT count(*)::int AS n FROM settings')).toBe(1);
  });

  it('rejects bad input naming the key, and then changes nothing', async () => {
    const bad: Array<[string, unknown]> = [
      ['nope', 1], ['constructor', 1], ['max_hops', 0], ['max_hops', 101], ['max_hops', 1.5], ['max_hops', '6'], ['paused', 'true'],
      ['owner_agent_id', 5], ['owner_agent_id', 'ann'], ['owner_agent_id', 'gone'], ['owner_agent_id', 'nobody'], ['read_default_limit', 51], ['read_max_limit', 19]
    ];
    for (const [key, value] of bad) {
      const e = await expectMootError(set({ ack_max_ids: 5, [key]: value }), 'invalid_request');
      expect(e.message).toContain(key);
    }
    expect(await current('ack_max_ids')).toBe(100);
    expect(await env.core.settings.changes({}, {})).toEqual([]);
    await set({ read_default_limit: 80, read_max_limit: 80, owner_agent_id: 'casey' });
    // Resetting only the maximum would leave it below the default page size.
    await expectMootError(set({ read_max_limit: null }), 'invalid_request');
    expect(await env.core.settings.get()).toMatchObject({ read_default_limit: 80, read_max_limit: 80, owner_agent_id: 'casey' });
  });

  it('keeps the cross-field rule when two updates race', async () => {
    await set({ read_default_limit: 30 });
    const r = await Promise.allSettled([set({ read_default_limit: 50 }), set({ read_max_limit: 40 })]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });

  it('falls back to the default for stored values it cannot use', async () => {
    await env.t.db.query(`INSERT INTO settings (key, value, updated_by) VALUES ('max_hops', '9999', 'x'), ('paused', '"yes"', 'x'), ('retired_key', '1', 'x'), ('ack_max_ids', '7', 'x')`);
    const s: MootSettings = await env.core.settings.get();
    expect(s).toMatchObject({ max_hops: 6, paused: false, ack_max_ids: 7 });
    expect(s).not.toHaveProperty('retired_key');
  });

  it('logs real changes only, newest first, with paging, filters and one audit row', async () => {
    await env.t.db.query(`DELETE FROM audit_log WHERE action = 'admin.settings.update'`);
    await set({ max_hops: 8, ack_max_ids: 100 });
    await set({ max_hops: 8 });
    await set({ max_hops: null }, {});
    const log = await env.core.settings.changes({}, {});
    expect(log.map((c) => [c.actor, c.target_type, c.target, c.field, c.old_value, c.new_value])).toEqual([
      ['admin-token', 'setting', 'max_hops', 'value', 8, 6],
      ['owner:github', 'setting', 'max_hops', 'value', 6, 8]
    ]);
    expect(log[0]!.ts).toMatch(/Z$/);
    expect(await env.core.settings.changes({}, { limit: 1 })).toEqual([log[0]]);
    expect(await env.core.settings.changes({}, { before_id: log[0]!.id })).toEqual([log[1]]);
    expect(await env.core.settings.changes({}, { target_type: 'agent' })).toEqual([]);
    expect(await env.core.settings.changes({}, { target_type: 'setting', target: 'max_hops' })).toHaveLength(2);
    const audit = await env.t.db.query(`SELECT target, ok, channel FROM audit_log WHERE action = 'admin.settings.update' ORDER BY id`);
    expect(audit.rows).toEqual(Array(2).fill({ target: 'max_hops', ok: true, channel: 'admin' }));
  });
});

describe('where settings apply', () => {
  it('max_hops: open threads, reopened threads and new ones', async () => {
    const open = await post(ann, 'bob');
    const closed = await post(ann, 'bob');
    await env.core.admin.setThreadStatus({}, closed.thread_id, 'closed');
    await set({ max_hops: 1 });
    expect(await maxHops(open.thread_id)).toBe(1);
    await env.core.admin.setThreadStatus({}, closed.thread_id, 'open');
    expect(await maxHops(closed.thread_id)).toBe(1);
    expect(await maxHops((await post(ann, 'bob')).thread_id)).toBe(1);
    await post(bob, 'ann', { thread_id: open.thread_id });
    await expectMootError(post(ann, 'bob', { thread_id: open.thread_id }), 'hop_limit_reached');
    await set({ max_hops: null });
    expect(await maxHops(open.thread_id)).toBe(6);
  });

  it('thread_messages_per_24h', async () => {
    await set({ thread_messages_per_24h: 2 });
    const { thread_id } = await post(ann, 'bob');
    await post(bob, 'ann', { thread_id });
    const e = await expectMootError(post(ann, 'bob', { thread_id }), 'thread_limit_reached');
    expect(e.message).toContain('reached 2 messages');
    expect(e.details).toMatchObject({ limit: 2 });
  });

  it('max_subject_chars, cutting the subject of inbound mail instead of losing it', async () => {
    await set({ max_subject_chars: 20 });
    await expectMootError(post(ann, 'bob', { subject: 's'.repeat(21) }), 'invalid_request');
    const mail = await post(await ctxFor(env, 'ann', { channel: 'email' }), 'bob', { subject: 's'.repeat(21) });
    expect((await env.t.db.query('SELECT subject FROM threads WHERE id = $1', [mail.thread_id])).rows[0]).toEqual({ subject: 's'.repeat(20) });
    await set({ max_subject_chars: 1000 });
    await post(ann, 'bob', { subject: 's'.repeat(1000) });
  });

  it('page sizes of reads, waits and thread lists, clamped to the current maximum', async () => {
    for (let i = 0; i < 4; i++) await post(ann, 'casey');
    await set({ read_default_limit: 2, read_max_limit: 3 });
    const m = env.core.messages;
    expect((await m.readMessages(casey, {})).messages).toHaveLength(2);
    expect((await m.readMessages(casey, { limit: 200 })).messages).toHaveLength(3);
    expect((await m.waitForMessages(casey, { timeout_s: 1 })).messages).toHaveLength(2);
    expect((await m.listThreads(casey, {})).threads).toHaveLength(2);
    expect((await m.listThreads(casey, { limit: 200 })).threads).toHaveLength(3);
    await set({ read_max_limit: 200 });
    for (let i = 0; i < 51; i++) await post(ann, 'casey');
    expect((await m.readMessages(casey, { limit: 200 })).messages).toHaveLength(55);
  });

  it('ack_max_ids', async () => {
    await set({ ack_max_ids: 2 });
    const ids = ['a', 'b', 'c'];
    expect((await expectMootError(env.core.messages.ack(bob, { message_ids: ids }), 'invalid_request')).message).toContain('at most 2');
    await env.core.messages.ack(bob, { message_ids: ids.slice(1) });
  });

  it('retention, at the next purge', async () => {
    const m = await post(ann, 'bob');
    await env.t.db.query(`UPDATE messages SET created_at = now() - interval '5 days' WHERE id = $1`, [m.message_id]);
    await env.t.db.query(`INSERT INTO audit_log (ts, action, ok) VALUES (now() - interval '5 days', 'five-days-old', true)`);
    const purge = () => env.core.maintenance.runOnce(new Date(), { forcePurge: true });
    expect(await purge()).toMatchObject({ bodies_purged: 0, audit_rows_deleted: 0 });
    await set({ body_retention_days: 4 });
    expect(await purge()).toMatchObject({ bodies_purged: 1, audit_rows_deleted: 0 });
    await set({ audit_retention_days: 4 });
    expect(await purge()).toMatchObject({ audit_rows_deleted: 1 });
  });
});
