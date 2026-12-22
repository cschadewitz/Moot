import { silentLogger, testConfig, type Db, type RequestContext } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore } from '../src/index.js';
import { addAgent, count, ctxFor, setup, type Env } from './helpers.js';

let env: Env;
let grok: RequestContext;

const DAY = 24 * 3600 * 1000;

beforeAll(async () => {
  env = await setup('moot_core_maint', { notifyAgentId: 'owner' });
  await addAgent(env, 'owner', 'human');
  await addAgent(env, 'grok', 'agent', { limits: { posts_per_hour: 10_000 } });
  await addAgent(env, 'duet', 'agent');
  await addAgent(env, 'dot', 'agent');
  await addAgent(env, 'off', 'agent');
  grok = await ctxFor(env, 'grok');
});
afterAll(async () => {
  await env.t.drop();
});

async function alerts(kind: string): Promise<Array<{ id: string; body: string; source: string; hop: number; intent: string | null; from_agent: string }>> {
  const r = await env.t.db.query<{ id: string; body: string; source: string; hop: number; intent: string | null; from_agent: string }>(
    `SELECT m.id, m.body, m.source, m.hop, m.intent, m.from_agent FROM messages m JOIN threads t ON t.id = m.thread_id
      WHERE t.subject = $1 ORDER BY m.seq`,
    ['Moot alert: ' + kind]
  );
  return r.rows;
}

describe('notifier', () => {
  it('posts an alert from moot to the notify agent with a delivery and a wake row', async () => {
    await env.core.notifier.notifyOwner('wake_failed', 'Wake for grok failed permanently (evt_x).');
    const [a] = await alerts('wake_failed');
    expect(a).toMatchObject({ from_agent: 'moot', source: 'service', hop: 0, intent: null, body: 'Wake for grok failed permanently (evt_x).' });
    expect(await count(env, `SELECT count(*)::int AS n FROM deliveries WHERE message_id = $1 AND agent_id = 'owner'`, [a!.id])).toBe(1);
    expect(await count(env, `SELECT count(*)::int AS n FROM wake_outbox WHERE message_id = $1 AND agent_id = 'owner' AND status = 'pending'`, [a!.id])).toBe(1);
    const part = await env.t.db.query<{ agent_id: string }>(
      `SELECT agent_id FROM thread_participants WHERE thread_id = (SELECT thread_id FROM messages WHERE id = $1) ORDER BY agent_id`,
      [a!.id]
    );
    expect(part.rows.map((x) => x.agent_id)).toEqual(['moot', 'owner']);
    const audit = await env.t.db.query<{ target: string; ok: boolean; channel: string }>(`SELECT target, ok, channel FROM audit_log WHERE action = 'notify.owner' ORDER BY id DESC LIMIT 1`);
    expect(audit.rows[0]).toEqual({ target: a!.id, ok: true, channel: 'system' });
  });

  it('bypasses the secret scan (alert text is built by Moot)', async () => {
    await env.core.notifier.notifyOwner('wake_no_read', 'shape eyJabcdef.eyJabcdef.sig');
    expect((await alerts('wake_no_read')).map((a) => a.body)).toContain('shape eyJabcdef.eyJabcdef.sig');
  });

  it('dedupes per key for 24 hours', async () => {
    await env.core.notifier.notifyOwner('wake_failed', 'dead 1', { dedupeKey: 'dead:grok:2026-12-15' });
    await env.core.notifier.notifyOwner('wake_failed', 'dead 2', { dedupeKey: 'dead:grok:2026-12-15' });
    await env.core.notifier.notifyOwner('wake_failed', 'dead 3', { dedupeKey: 'dead:duet:2026-12-15' });
    let bodies = (await alerts('wake_failed')).map((a) => a.body);
    expect(bodies.filter((b) => b.startsWith('dead'))).toEqual(['dead 1', 'dead 3']);
    // After the window the same key notifies again.
    await env.t.db.query(`UPDATE owner_notifications SET sent_at = now() - interval '25 hours' WHERE dedupe_key = 'dead:grok:2026-12-15'`);
    await env.core.notifier.notifyOwner('wake_failed', 'dead 4', { dedupeKey: 'dead:grok:2026-12-15' });
    bodies = (await alerts('wake_failed')).map((a) => a.body);
    expect(bodies.filter((b) => b.startsWith('dead'))).toEqual(['dead 1', 'dead 3', 'dead 4']);
  });

  it('only logs when the notify agent is unset, unknown or disabled', async () => {
    const before = await count(env, 'SELECT count(*)::int AS n FROM messages');
    for (const notifyAgentId of [null, 'nobody', 'off', 'moot']) {
      if (notifyAgentId === 'off') await env.core.admin.updateAgent({}, 'off', { status: 'disabled' });
      const c = createCore({ db: env.t.db, config: testConfig({ databaseUrl: env.t.url, notifyAgentId }), logger: silentLogger });
      await c.notifier.notifyOwner('hop_limit_reached', 'log only');
    }
    expect(await count(env, 'SELECT count(*)::int AS n FROM messages')).toBe(before);
    expect(await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE action = 'notify.owner' AND ok = false`)).toBe(4);
  });

  it('never throws', async () => {
    const broken: Db = {
      ...env.t.db,
      transaction: () => Promise.reject(new Error('database down')),
      query: () => Promise.reject(new Error('database down'))
    };
    const c = createCore({ db: broken, config: env.config, logger: silentLogger });
    await expect(c.notifier.notifyOwner('wake_failed', 'x', { dedupeKey: 'k' })).resolves.toBeUndefined();
    await expect(c.audit.record({ agentId: null, action: 'x', ok: true })).resolves.toBeUndefined();
  });
});

describe('maintenance: message pending over 24 h', () => {
  it('alerts once per agent per day and marks the deliveries', async () => {
    const a = await env.core.messages.postMessage(grok, { to: ['duet', 'dot'], body: 'are you there?' });
    const b = await env.core.messages.postMessage(grok, { to: 'duet', body: 'hello?' });
    const read = await env.core.messages.postMessage(grok, { to: 'dot', body: 'read this one' });
    await env.core.messages.readMessages(await ctxFor(env, 'dot'), { since_seq: a.seq });
    const now = new Date(Date.now() + DAY + 3600_000);

    const before = (await alerts('message_pending_24h')).length;
    await env.core.maintenance.runOnce(now);
    const got = (await alerts('message_pending_24h')).slice(before).map((x) => x.body);
    expect(got).toHaveLength(2);
    expect(got.find((x) => x.includes(' for duet '))).toContain(`2 message(s) for duet`);
    expect(got.find((x) => x.includes(' for duet '))).toContain(`oldest seq ${a.seq}`);
    expect(got.find((x) => x.includes(' for dot '))).toContain(`1 message(s) for dot`);
    expect(got.join(' ')).not.toContain('are you there');
    expect(
      await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE message_id = ANY($1) AND pending_alerted_at IS NOT NULL', [[a.message_id, b.message_id]])
    ).toBe(3);
    // Read deliveries are not pending.
    expect(await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE message_id = $1 AND pending_alerted_at IS NOT NULL', [read.message_id])).toBe(0);

    // Running again alerts nothing new; another pending message the same day is marked but deduped.
    await env.core.maintenance.runOnce(now);
    const c = await env.core.messages.postMessage(grok, { to: 'duet', body: 'third' });
    await env.core.maintenance.runOnce(new Date(now.getTime() + 60_000));
    expect((await alerts('message_pending_24h')).length).toBe(before + 2);
    expect(await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE message_id = $1 AND pending_alerted_at IS NOT NULL', [c.message_id])).toBe(1);
  });

  it('ignores owner alerts and disabled agents', async () => {
    await addAgent(env, 'later', 'agent');
    const m = await env.core.messages.postMessage(grok, { to: 'later', body: 'for a soon-disabled agent' });
    await env.core.admin.updateAgent({}, 'later', { status: 'disabled' });
    const ownerPending = await count(env, `SELECT count(*)::int AS n FROM deliveries WHERE agent_id = 'owner' AND delivered_at IS NULL`);
    expect(ownerPending).toBeGreaterThan(0);

    await env.core.maintenance.runOnce(new Date(Date.now() + 3 * DAY));
    const bodies = (await alerts('message_pending_24h')).map((x) => x.body);
    expect(bodies.some((b) => b.includes(' for owner '))).toBe(false);
    expect(bodies.some((b) => b.includes(' for later '))).toBe(false);
    // Marked anyway, so they are not scanned again.
    expect(await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE message_id = $1 AND pending_alerted_at IS NOT NULL', [m.message_id])).toBe(1);
    expect(await count(env, `SELECT count(*)::int AS n FROM deliveries WHERE agent_id = 'owner' AND pending_alerted_at IS NULL AND created_at < now() - interval '1 second'`)).toBe(0);
  });
});

describe('maintenance: retention purge', () => {
  it('purges old bodies, audit rows and finished outbox rows at most once per 24 h', async () => {
    const fresh = createCore({ db: env.t.db, config: env.config, logger: silentLogger });
    // Reset the daily slot so this test controls it.
    await env.t.db.query('DELETE FROM core_maintenance');
    const old = await env.core.messages.postMessage(grok, { to: 'duet', body: 'old news' });
    const kept = await env.core.messages.postMessage(grok, { to: 'duet', body: 'recent' });
    await env.t.db.query(`UPDATE messages SET created_at = now() - interval '31 days' WHERE id = $1`, [old.message_id]);
    await env.t.db.query(`UPDATE wake_outbox SET created_at = now() - interval '31 days', status = 'sent' WHERE message_id = $1`, [old.message_id]);
    const pendingOld = await env.core.messages.postMessage(grok, { to: 'dot', body: 'still pending wake' });
    await env.t.db.query(`UPDATE wake_outbox SET created_at = now() - interval '31 days' WHERE message_id = $1`, [pendingOld.message_id]);
    await env.t.db.query(`INSERT INTO audit_log (ts, action, ok) VALUES (now() - interval '181 days', 'ancient', true), (now() - interval '10 days', 'recent', true)`);
    const auditBefore = await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE ts < now() - interval '180 days'`);

    const now = new Date();
    const r = await fresh.maintenance.runOnce(now);
    expect(r).not.toBeNull();
    expect(r!.audit_rows_deleted).toBe(auditBefore);
    expect(r!.bodies_purged).toBeGreaterThanOrEqual(1);
    expect(r!.outbox_rows_deleted).toBe(1);

    const m = await env.t.db.query<{ id: string; body: string | null; body_purged_at: Date | null }>(
      'SELECT id, body, body_purged_at FROM messages WHERE id = ANY($1) ORDER BY seq',
      [[old.message_id, kept.message_id]]
    );
    expect(m.rows[0]).toMatchObject({ body: null });
    expect(m.rows[0]!.body_purged_at).toBeInstanceOf(Date);
    expect(m.rows[1]).toMatchObject({ body: 'recent', body_purged_at: null });
    expect(await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE action = 'ancient'`)).toBe(0);
    expect(await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE action = 'recent'`)).toBe(1);
    expect(await count(env, 'SELECT count(*)::int AS n FROM wake_outbox WHERE message_id = $1', [pendingOld.message_id])).toBe(1);

    const duet = await ctxFor(env, 'duet');
    const read = await env.core.messages.readMessages(duet, { unread_only: false, thread_id: old.thread_id });
    expect(read.messages[0]).toMatchObject({ id: old.message_id, body: '' });

    // Within 24 h: no purge unless forced.
    expect(await fresh.maintenance.runOnce(new Date(now.getTime() + 3600_000))).toBeNull();
    expect(await fresh.maintenance.runOnce(new Date(now.getTime() + 3600_000), { forcePurge: true })).toEqual({
      bodies_purged: 0,
      audit_rows_deleted: 0,
      outbox_rows_deleted: 0
    });
    expect(await fresh.maintenance.runOnce(new Date(now.getTime() + 2 * 3600_000))).toBeNull();
    // A day after the last run it purges again.
    expect(await fresh.maintenance.runOnce(new Date(now.getTime() + 3600_000 + DAY))).not.toBeNull();
  });

  it('only one of several concurrent runners purges', async () => {
    await env.t.db.query('DELETE FROM core_maintenance');
    const now = new Date();
    const results = await Promise.all([1, 2, 3].map(() => env.core.maintenance.runOnce(now)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });
});
