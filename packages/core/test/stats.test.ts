import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MessageStats, StatsQuery } from '@moot/shared';
import { createStats } from '../src/stats.js';
import { addAgent, expectMootError, setup, type Env } from './helpers.js';

const NOW = '2026-03-10T15:00:00Z';
let env: Env;
let n = 0;

beforeAll(async () => {
  env = await setup('moot_core_stats');
  for (const id of ['ann', 'bob', 'cat']) await addAgent(env, id);
  await addAgent(env, 'hal', 'human');
  await addAgent(env, 'svc', 'service');
});
afterAll(async () => {
  await env.t.drop();
});
beforeEach(async () => {
  await env.t.db.query('DELETE FROM threads');
  await env.t.db.query(`UPDATE agents SET status = 'active'`);
});

const stats = (q: StatsQuery = {}): Promise<MessageStats> => createStats(env.t.db, () => new Date(NOW)).messages({}, q);

async function thread(id: string, kind = 'direct'): Promise<string> {
  await env.t.db.query(`INSERT INTO threads (id, subject, created_by, kind, last_message_at) VALUES ($1, $2, 'ann', $3, $4)`, [id, `About ${id}`, kind, NOW]);
  return id;
}

/**
 * Write a message with chosen times. `at` is a time on the last day ("14:00:00") or a full timestamp.
 * `asks` are recipients expected to answer, `tells` the others.
 */
async function post(threadId: string, from: string, at: string, over: { asks?: string[]; tells?: string[]; intent?: string; bytes?: number | null } = {}): Promise<void> {
  const ts = at.includes('T') ? at : `2026-03-10T${at}Z`;
  const id = `msg_${++n}`;
  const r = await env.t.db.query<{ seq: number }>(
    `INSERT INTO messages (id, thread_id, from_agent, body, intent, source, body_bytes, created_at) VALUES ($1, $2, $3, $7, $4, 'mcp', $5, $6) RETURNING seq`,
    // No size: a message whose text was purged before sizes were recorded.
    [id, threadId, from, over.intent ?? null, over.bytes === undefined ? 10 : over.bytes, ts, over.bytes === null ? null : 'x']
  );
  for (const [list, asks] of [[over.asks ?? [], true], [over.tells ?? [], false]] as const) {
    for (const to of list) {
      await env.t.db.query(`INSERT INTO deliveries (message_id, agent_id, seq, thread_id, created_at, expects_reply) VALUES ($1, $2, $3, $4, $5, $6)`, [id, to, r.rows[0]!.seq, threadId, ts, asks]);
    }
  }
}

const of = (s: MessageStats, id: string) => s.agents.find((a) => a.agent_id === id)!;
const NONE = { replies: 0, avg_s: null, median_s: null, max_s: null, min_s: null };

describe('counts and sizes', () => {
  it('adds up all, per agent, per thread and per day, without moot', async () => {
    const [a, b] = [await thread('thr_a'), await thread('thr_b', 'group')];
    await post(a, 'ann', '2026-03-08T00:00:00Z', { bytes: 100 });
    await post(a, 'bob', '2026-03-08T23:59:59.999Z', { bytes: 50 });
    await post(a, 'ann', '10:00:00', { bytes: 300, intent: 'info' });
    await post(b, 'ann', '11:00:00', { bytes: null });
    await post(a, 'moot', '12:00:00', { bytes: 9999 });
    await post(await thread('thr_moot'), 'moot', '12:00:00', { bytes: 9999 });
    const s = await stats({ days: 3 });

    expect(s.range).toEqual({ from: '2026-03-08T00:00:00.000Z', to: '2026-03-10T15:00:00.000Z', days: 3 });
    expect(s.all).toEqual({ messages: 4, size: { measured: 3, total_bytes: 450, avg_bytes: 150, max_bytes: 300 }, response: NONE });
    expect(s.agents.map((x) => [x.agent_id, x.messages])).toEqual([['ann', 3], ['bob', 1], ['cat', 0], ['hal', 0], ['svc', 0]]);
    expect(of(s, 'ann')).toMatchObject({ display_name: 'ANN', kind: 'agent', size: { measured: 2, total_bytes: 400, avg_bytes: 200, max_bytes: 300 } });
    expect(of(s, 'cat').size).toEqual({ measured: 0, total_bytes: 0, avg_bytes: null, max_bytes: null });
    expect(s.threads).toEqual([
      { thread_id: 'thr_a', subject: 'About thr_a', kind: 'direct', messages: 3, size: { measured: 3, total_bytes: 450, avg_bytes: 150, max_bytes: 300 } },
      { thread_id: 'thr_b', subject: 'About thr_b', kind: 'group', messages: 1, size: { measured: 0, total_bytes: 0, avg_bytes: null, max_bytes: null } }
    ]);
    expect(s.thread_count).toBe(2);
    expect(s.daily).toEqual([
      { date: '2026-03-08', messages: 2, bytes: 150, by_agent: { ann: 1, bob: 1 } },
      { date: '2026-03-09', messages: 0, bytes: 0, by_agent: {} },
      { date: '2026-03-10', messages: 2, bytes: 300, by_agent: { ann: 2 } }
    ]);
  });

  it('starts the range at midnight UTC, defaults to 30 days, and takes null as all time', async () => {
    const a = await thread('thr_a');
    await post(a, 'ann', '2026-02-08T23:59:59.999Z');
    await post(a, 'ann', '2026-02-09T00:00:00Z');
    await post(a, 'ann', '01:00:00');
    const month = await stats();
    expect([month.range.from, month.all.messages, month.daily.length]).toEqual(['2026-02-09T00:00:00.000Z', 2, 30]);
    const all = await stats({ days: null });
    expect([all.range.from, all.range.days, all.all.messages, all.daily.length, all.daily[0]!.date]).toEqual([null, null, 3, 31, '2026-02-08']);
    expect((await stats({ days: 1 })).daily.map((d) => d.date)).toEqual(['2026-03-10']);
    for (const days of [0, 3651, 1.5]) await expectMootError(stats({ days }), 'invalid_request');
  });

  it('is empty for a new mailbox', async () => {
    const s = await stats({ days: null });
    expect(s).toMatchObject({ all: { messages: 0, response: NONE }, threads: [], thread_count: 0, daily: [] });
    expect((await stats({ days: 7 })).daily).toHaveLength(7);
  });

  it('lists a disabled agent only when it posted in the range', async () => {
    await post(await thread('thr_a'), 'ann', '2026-03-01T00:00:00Z');
    await env.t.db.query(`UPDATE agents SET status = 'disabled' WHERE id IN ('ann', 'bob')`);
    expect((await stats({ days: 1 })).agents.map((a) => a.agent_id)).toEqual(['cat', 'hal', 'svc']);
    expect((await stats()).agents.map((a) => a.agent_id)).toEqual(['ann', 'cat', 'hal', 'svc']);
  });

  it('lists the 50 busiest threads and says how many there are', async () => {
    for (let i = 0; i < 52; i++) await post(await thread(`thr_${String(i).padStart(2, '0')}`), 'ann', '10:00:00');
    await post('thr_07', 'ann', '10:00:01');
    await env.t.db.query(`UPDATE threads SET last_message_at = '2026-03-11T00:00:00Z' WHERE id = 'thr_03'`);
    const s = await stats();
    expect([s.threads.length, s.thread_count]).toEqual([50, 52]);
    expect(s.threads.slice(0, 3).map((t) => t.thread_id)).toEqual(['thr_07', 'thr_03', 'thr_51']);
  });
});

describe('response time', () => {
  it('measures a burst once, from its oldest message, and starts again after each reply', async () => {
    const t = await thread('thr_a');
    await post(t, 'ann', '10:00:00', { asks: ['bob'] });
    await post(t, 'ann', '10:01:00', { asks: ['bob'] });
    await post(t, 'cat', '10:02:00', { asks: ['bob'] });
    await post(t, 'bob', '10:05:00'); // 300 s
    await post(t, 'bob', '10:06:00'); // nothing was waiting
    await post(t, 'ann', '10:10:00', { asks: ['bob'] });
    await post(t, 'bob', '10:10:10'); // 10 s
    await post(t, 'ann', '10:20:00', { asks: ['bob'] });
    await post(t, 'bob', '10:20:20'); // 20 s
    await post(t, 'ann', '10:30:00', { asks: ['bob'] }); // unanswered
    const s = await stats();
    expect(of(s, 'bob').response).toEqual({ replies: 3, avg_s: 110, median_s: 20, max_s: 300, min_s: 10 });
    expect(s.all.response).toEqual(of(s, 'bob').response);
    expect(of(s, 'ann').response).toEqual(NONE);
  });

  it('takes the median between the middle two, and over every reply for all agents', async () => {
    const t = await thread('thr_a');
    await post(t, 'ann', '10:00:00', { asks: ['bob', 'cat'] });
    await post(t, 'bob', '10:00:10', { asks: ['ann'] }); // bob 10
    await post(t, 'cat', '10:00:40'); // cat 40
    await post(t, 'ann', '10:01:10', { asks: ['bob'] }); // ann 60
    await post(t, 'bob', '10:01:30'); // bob 20
    const s = await stats();
    expect(of(s, 'bob').response).toEqual({ replies: 2, avg_s: 15, median_s: 15, max_s: 20, min_s: 10 });
    expect(s.all.response).toEqual({ replies: 4, avg_s: 32.5, median_s: 30, max_s: 60, min_s: 10 });
  });

  it('ignores info on either side: it neither starts, ends nor restarts the clock', async () => {
    const t = await thread('thr_a');
    await post(t, 'ann', '10:00:00', { tells: ['bob'], intent: 'info' });
    await post(t, 'ann', '10:01:00', { asks: ['bob'] });
    await post(t, 'bob', '10:02:00', { tells: ['ann'], intent: 'info' });
    await post(t, 'ann', '10:03:00', { asks: ['bob'] });
    await post(t, 'bob', '10:04:00'); // from 10:01
    await post(t, 'ann', '10:05:00', { tells: ['bob'], intent: 'info' });
    await post(t, 'bob', '10:06:00');
    expect(of(await stats(), 'bob').response).toMatchObject({ replies: 1, max_s: 180 });
  });

  it('counts a group message only for the members it asks', async () => {
    const t = await thread('thr_g', 'group');
    await post(t, 'ann', '10:00:00', { tells: ['bob', 'cat'] });
    await post(t, 'ann', '10:01:00', { asks: ['bob'], tells: ['cat'] });
    await post(t, 'cat', '10:02:00', { tells: ['ann', 'bob'] });
    await post(t, 'bob', '10:03:00', { tells: ['ann', 'cat'] });
    const s = await stats();
    expect(of(s, 'bob').response).toMatchObject({ replies: 1, max_s: 120 });
    expect(of(s, 'cat').response).toEqual(NONE);
  });

  it('keeps threads apart', async () => {
    const [a, b] = [await thread('thr_a'), await thread('thr_b')];
    await post(a, 'ann', '10:00:00', { asks: ['bob'] });
    await post(b, 'ann', '10:01:00', { asks: ['bob'] });
    await post(b, 'bob', '10:02:00');
    await post(a, 'bob', '10:10:00');
    expect(of(await stats(), 'bob').response).toEqual({ replies: 2, avg_s: 330, median_s: 330, max_s: 600, min_s: 60 });
  });

  it('counts a reply in the range it was sent in, with the whole wait', async () => {
    const t = await thread('thr_a');
    // Asked and answered yesterday; then a question from yesterday answered today.
    await post(t, 'ann', '2026-03-09T09:00:00Z', { asks: ['bob'] });
    await post(t, 'bob', '2026-03-09T09:00:05Z');
    await post(t, 'ann', '2026-03-09T23:59:00Z', { asks: ['bob', 'cat'] });
    await post(t, 'bob', '00:01:00');
    expect(of(await stats({ days: 1 }), 'bob').response).toEqual({ replies: 1, avg_s: 120, median_s: 120, max_s: 120, min_s: 120 });
    expect(of(await stats({ days: 2 }), 'bob').response).toMatchObject({ replies: 2, min_s: 5, max_s: 120 });
    // Asked inside the range, not answered in it: cat has no measurement.
    expect(of(await stats({ days: 2 }), 'cat').response).toEqual(NONE);
    // The reply came before the range: bob's next message today answers nothing.
    const u = await thread('thr_b');
    await post(u, 'ann', '2026-03-09T09:00:00Z', { asks: ['cat'] });
    await post(u, 'cat', '2026-03-09T10:00:00Z');
    await post(u, 'cat', '09:00:00');
    expect(of(await stats({ days: 1 }), 'cat').response).toEqual(NONE);
  });

  it('measures agents only, not people or services', async () => {
    const t = await thread('thr_a');
    await post(t, 'ann', '10:00:00', { asks: ['hal', 'svc'] });
    await post(t, 'hal', '10:01:00', { asks: ['ann'] });
    await post(t, 'svc', '10:02:00');
    await post(t, 'ann', '10:03:00');
    const s = await stats();
    expect([of(s, 'hal').response, of(s, 'svc').response]).toEqual([NONE, NONE]);
    expect(s.all.response).toMatchObject({ replies: 1, max_s: 120 });
  });

  it('agrees with a plain calculation on random traffic', async () => {
    let seed = 7;
    const rnd = (k: number): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) >> 12) % k;
    const ids = ['ann', 'bob', 'cat', 'hal'];
    const log: Array<{ t: string; from: string; at: number; info: boolean; asks: string[] }> = [];
    for (const t of ['thr_a', 'thr_b', 'thr_c']) await thread(t);
    let at = Date.parse('2026-03-08T12:00:00Z');
    for (let i = 0; i < 150; i++) {
      at += (1 + rnd(1500)) * 1000;
      const from = ids[rnd(4)]!;
      const info = rnd(4) === 0;
      const m = { t: ['thr_a', 'thr_b', 'thr_c'][rnd(3)]!, from, at, info, asks: info ? [] : ids.filter((x) => x !== from && rnd(2) === 0) };
      log.push(m);
      await post(m.t, from, new Date(at).toISOString(), { asks: m.asks, ...(info ? { intent: 'info' } : {}) });
    }
    const since = Date.parse('2026-03-09T00:00:00Z');
    const waiting = new Map<string, number>();
    const times: Record<string, number[]> = { ann: [], bob: [], cat: [] };
    for (const m of log) {
      const key = `${m.t} ${m.from}`;
      const asked = waiting.get(key);
      if (!m.info) {
        if (asked !== undefined && m.at >= since) times[m.from]?.push((m.at - asked) / 1000);
        waiting.delete(key);
      }
      for (const a of m.asks) if (!waiting.has(`${m.t} ${a}`)) waiting.set(`${m.t} ${a}`, m.at);
    }
    const s = await stats({ days: 2 });
    for (const [id, list] of Object.entries(times)) {
      expect(list.length).toBeGreaterThan(5);
      expect(of(s, id).response).toMatchObject({ replies: list.length, min_s: Math.min(...list), max_s: Math.max(...list) });
      const sorted = list.toSorted((x, y) => x - y);
      const mid = (sorted.length - 1) / 2;
      expect(of(s, id).response.median_s).toBeCloseTo((sorted[Math.floor(mid)]! + sorted[Math.ceil(mid)]!) / 2, 6);
      expect(of(s, id).response.avg_s).toBeCloseTo(list.reduce((x, y) => x + y) / list.length, 6);
    }
  });
});
