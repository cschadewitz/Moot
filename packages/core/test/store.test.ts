import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordChanges } from '../src/changes.js';
import { insertMessage, insertThread } from '../src/store.js';
import { addAgent, ctxFor, setup, type Env } from './helpers.js';

let env: Env;
beforeAll(async () => {
  env = await setup('moot_core_store');
  for (const id of ['ann', 'bob', 'cat']) await addAgent(env, id);
});
afterAll(async () => {
  await env.t.drop();
});

describe('insertMessage', () => {
  const post = (over: { intent?: 'info' | null; from?: string; wake?: string[]; mentions?: string[] }) =>
    env.t.db.transaction(async (tx) => {
      const threadId = await insertThread(tx, { subject: null, createdBy: 'ann', maxHops: 6, kind: 'group', participants: ['ann', 'bob', 'cat'] });
      const m = await insertMessage(tx, {
        threadId, from: 'ann', body: 'héllo', intent: null, inReplyTo: null, hop: 0, source: 'mcp', idempotencyKey: null, recipients: ['bob', 'cat'], ...over
      }, async () => null);
      return m!.id;
    });
  const deliveries = async (id: string) =>
    (await env.t.db.query(`SELECT agent_id, wake_requested, expects_reply FROM deliveries WHERE message_id = $1 ORDER BY agent_id`, [id])).rows;
  const wakes = async (id: string) =>
    (await env.t.db.query<{ agent_id: string }>(`SELECT agent_id FROM wake_outbox WHERE message_id = $1 ORDER BY agent_id`, [id])).rows.map((r) => r.agent_id);

  it('delivers to everyone but wakes only the named recipients, and records size and mentions', async () => {
    const id = await post({ wake: ['cat'], mentions: ['cat'] });
    expect(await wakes(id)).toEqual(['cat']);
    expect(await deliveries(id)).toEqual([
      { agent_id: 'bob', wake_requested: false, expects_reply: false },
      { agent_id: 'cat', wake_requested: true, expects_reply: true }
    ]);
    const m = await env.t.db.query(`SELECT body_bytes, mentions FROM messages WHERE id = $1`, [id]);
    expect(m.rows[0]).toEqual({ body_bytes: 6, mentions: ['cat'] });
  });

  it('wakes everyone by default, and expects no reply to info or to moot', async () => {
    const id = await post({});
    expect(await wakes(id)).toEqual(['bob', 'cat']);
    for (const other of [await post({ intent: 'info' }), await post({ from: 'moot' })]) {
      expect(await wakes(other)).toEqual(['bob', 'cat']);
      expect((await deliveries(other)).map((d) => d.expects_reply)).toEqual([false, false]);
    }
  });

  it('can wake nobody', async () => {
    expect(await wakes(await post({ wake: [] }))).toEqual([]);
  });
});

describe('messages from the previous server during an upgrade', () => {
  /** The statements of the release before 0006_groups_settings.sql, word for word. */
  const oldPost = (id: string, threadId: string, body: string, intent: string | null) =>
    env.t.db.transaction(async (tx) => {
      const ins = await tx.query<{ seq: number; created_at: Date }>(
        `INSERT INTO messages (id, thread_id, from_agent, body, intent, in_reply_to, hop, source, idempotency_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
         ON CONFLICT (from_agent, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING seq, created_at`,
        [id, threadId, 'ann', body, intent, null, 0, 'mcp', null]
      );
      await tx.query(
        `INSERT INTO deliveries (message_id, agent_id, seq, thread_id, created_at)
         SELECT $1, a, $2, $3, $4 FROM unnest($5::text[]) AS a`,
        [id, ins.rows[0]!.seq, threadId, ins.rows[0]!.created_at, ['bob']]
      );
    });

  it('have their size and expected reply when this server reads them', async () => {
    const threadId = await env.t.db.transaction((tx) => insertThread(tx, { subject: null, createdBy: 'ann', maxHops: 6, participants: ['ann', 'bob'] }));
    await oldPost('msg_old_ask', threadId, 'héllo 👋', 'question');
    await oldPost('msg_old_info', threadId, 'fyi', 'info');
    const { messages } = await env.core.messages.readMessages(await ctxFor(env, 'bob'), { thread_id: threadId });
    expect(messages.map((m) => [m.id, m.expects_reply])).toEqual([['msg_old_ask', true], ['msg_old_info', false]]);
    const sizes = await env.t.db.query(`SELECT id, body_bytes FROM messages WHERE thread_id = $1 ORDER BY seq`, [threadId]);
    expect(sizes.rows).toEqual([{ id: 'msg_old_ask', body_bytes: 11 }, { id: 'msg_old_info', body_bytes: 3 }]);

    // Both count towards the statistics: the sizes in full, and the question as the start of the answer time.
    await env.core.messages.postMessage(await ctxFor(env, 'bob'), { thread_id: threadId, to: 'ann', body: 'hi' });
    const stats = await env.core.stats.messages({}, { days: null });
    expect(stats.threads.find((t) => t.thread_id === threadId)!.size).toMatchObject({ measured: 3, total_bytes: 16 });
    expect(stats.agents.find((a) => a.agent_id === 'bob')!.response.replies).toBe(1);
  });
});

describe('recordChanges', () => {
  it('logs only real changes, with the actor', async () => {
    await env.t.db.transaction(async (tx) => {
      await recordChanges(tx, { actor: 'owner:github' }, 'agent', 'ann', [
        { field: 'display_name', old: 'A', new: 'B' },
        { field: 'can_write', old: true, new: true },
        { field: 'wake.skip_intents', old: ['info'], new: ['info'] }
      ]);
      await recordChanges(tx, {}, 'setting', 'max_hops', [{ field: 'value', old: 6, new: null }]);
    });
    const r = await env.t.db.query('SELECT actor, target_type, target, field, old_value, new_value FROM settings_changes ORDER BY id');
    expect(r.rows).toEqual([
      { actor: 'owner:github', target_type: 'agent', target: 'ann', field: 'display_name', old_value: 'A', new_value: 'B' },
      { actor: 'admin-token', target_type: 'setting', target: 'max_hops', field: 'value', old_value: 6, new_value: null }
    ]);
  });
});
