import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, migrate, type TestDb } from '../src/index.js';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb('moot_dbpkg');
});
afterAll(async () => {
  await t.drop();
});

describe('migrations', () => {
  it('creates the shared schema and seeds the moot system agent', async () => {
    const r = await t.db.query<{ id: string; kind: string }>(`SELECT id, kind FROM agents WHERE id = 'moot'`);
    expect(r.rows[0]).toEqual({ id: 'moot', kind: 'service' });
    expect(await migrate(t.db)).toEqual([]);
  });
  it('runs transactions and rolls back on error', async () => {
    await expect(
      t.db.transaction(async (tx) => {
        await tx.query(`INSERT INTO agents (id, display_name, provider, kind) VALUES ('tmp-a', 'A', 'x', 'agent')`);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    const r = await t.db.query(`SELECT 1 FROM agents WHERE id = 'tmp-a'`);
    expect(r.rowCount).toBe(0);
  });
  it('delivers LISTEN/NOTIFY payloads', async () => {
    const got: string[] = [];
    const stop = await t.db.listen('moot_message', (p) => got.push(p));
    await t.db.query(`SELECT pg_notify('moot_message', 'dot')`);
    await new Promise((r) => setTimeout(r, 200));
    await stop();
    expect(got).toEqual(['dot']);
  });
});

describe('0008_agent_owner', () => {
  const upgraded = async (humans: string[], status = 'active'): Promise<Record<string, string | null>> => {
    const old = await createTestDb('moot_dbpkg_0008', { until: '0008_agent_owner.sql' });
    try {
      await old.db.query(`INSERT INTO agents (id, display_name, provider, kind) VALUES ('ann', 'A', 'x', 'agent'), ('mail', 'M', 'x', 'service')`);
      for (const id of humans) await old.db.query(`INSERT INTO agents (id, display_name, provider, kind, status) VALUES ($1, $1, 'human', 'human', $2)`, [id, status]);
      expect(await migrate(old.db)).toContain('0008_agent_owner.sql');
      // A server built before it does not name the column.
      await old.db.query(`INSERT INTO agents (id, display_name, provider, kind) VALUES ('new', 'N', 'x', 'agent')`);
      await expect(old.db.query(`UPDATE agents SET owner_id = 'ann' WHERE kind = 'human'`)).rejects.toThrow('agents_human_has_no_owner');
      const r = await old.db.query<{ id: string; owner_id: string | null }>('SELECT id, owner_id FROM agents');
      return Object.fromEntries(r.rows.map((x) => [x.id, x.owner_id]));
    } finally {
      await old.drop();
    }
  };

  it('gives existing agents to the only human, and to nobody when there are several or that one is disabled', async () => {
    expect(await upgraded(['pat'])).toEqual({ moot: null, pat: null, ann: 'pat', mail: 'pat', new: null });
    expect(await upgraded(['pat', 'sam'])).toEqual({ moot: null, pat: null, sam: null, ann: null, mail: null, new: null });
    expect(await upgraded(['pat'], 'disabled')).toEqual({ moot: null, pat: null, ann: null, mail: null, new: null });
  });
});

describe('0006_groups_settings', () => {
  it('fills in sizes and expected replies for messages posted before it, and by an old server after it', async () => {
    const old = await createTestDb('moot_dbpkg_0006', { until: '0006_groups_settings.sql' });
    try {
      const sql = old.db;
      await sql.query(`INSERT INTO agents (id, display_name, provider, kind) VALUES ('ann', 'A', 'x', 'agent'), ('bob', 'B', 'x', 'agent')`);
      await sql.query(`INSERT INTO threads (id, created_by) VALUES ('t', 'ann')`);
      const post = async (id: string, from: string, body: string | null, intent: string | null): Promise<void> => {
        await sql.query(`INSERT INTO messages (id, thread_id, from_agent, body, intent, source) VALUES ($1, 't', $2, $3, $4, 'mcp')`, [id, from, body, intent]);
        await sql.query(`INSERT INTO deliveries (message_id, agent_id, seq, thread_id) SELECT id, 'bob', seq, 't' FROM messages WHERE id = $1`, [id]);
      };
      await post('m1', 'ann', 'héllo', 'question');
      await post('m2', 'ann', null, null);
      await post('m3', 'ann', 'fyi', 'info');
      await post('m4', 'moot', 'alert', null);

      expect(await migrate(sql)).toContain('0006_groups_settings.sql');
      // `post` names only the columns the previous server knows.
      await post('m5', 'ann', 'héllo', 'question');
      await post('m6', 'ann', 'plain', null);
      await post('m7', 'ann', 'fyi', 'info');
      await post('m8', 'moot', 'alert', null);
      const r = await sql.query(
        `SELECT m.id, m.body_bytes, m.mentions, d.expects_reply, d.wake_requested, t.kind
           FROM messages m JOIN deliveries d ON d.message_id = m.id JOIN threads t ON t.id = m.thread_id ORDER BY m.seq`
      );
      const same = { mentions: [], wake_requested: true, kind: 'direct' };
      expect(r.rows).toEqual([
        { id: 'm1', body_bytes: 6, expects_reply: true, ...same },
        { id: 'm2', body_bytes: null, expects_reply: true, ...same },
        { id: 'm3', body_bytes: 3, expects_reply: false, ...same },
        { id: 'm4', body_bytes: 5, expects_reply: false, ...same },
        { id: 'm5', body_bytes: 6, expects_reply: true, ...same },
        { id: 'm6', body_bytes: 5, expects_reply: true, ...same },
        { id: 'm7', body_bytes: 3, expects_reply: false, ...same },
        { id: 'm8', body_bytes: 5, expects_reply: false, ...same }
      ]);
    } finally {
      await old.drop();
    }
  });
});
