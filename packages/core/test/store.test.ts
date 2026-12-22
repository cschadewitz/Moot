import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordChanges } from '../src/changes.js';
import { insertMessage, insertThread } from '../src/store.js';
import { addAgent, setup, type Env } from './helpers.js';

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
      });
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
