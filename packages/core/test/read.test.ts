import { silentLogger, type Db, type RequestContext } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore } from '../src/index.js';
import { addAgent, count, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
let grok: RequestContext;
let duet: RequestContext;
let owner: RequestContext;

beforeAll(async () => {
  env = await setup('moot_core_read');
  const lots = { limits: { posts_per_hour: 10_000 } };
  await addAgent(env, 'owner', 'human');
  await addAgent(env, 'grok', 'agent', { ...lots, description: 'Grok Bot', wake: { type: 'webhook', url: 'https://example.com/hook' } });
  await addAgent(env, 'duet', 'agent', lots);
  await addAgent(env, 'dot', 'agent', { can_write: false, wake: { type: 'events' } });
  await addAgent(env, 'fire', 'agent', { wake: { type: 'claude_fire', url: 'https://api.anthropic.com/v1/claude_code/routines/r1/fire', secret: 'tok' } });
  await addAgent(env, 'svc', 'service');
  await addAgent(env, 'off', 'agent');
  await env.core.admin.updateAgent({}, 'off', { status: 'disabled' });
  grok = await ctxFor(env, 'grok');
  duet = await ctxFor(env, 'duet');
  owner = await ctxFor(env, 'owner');
});
afterAll(async () => {
  await env.t.drop();
});

/** A fresh recipient so each test starts with an empty mailbox. */
let n = 0;
async function freshAgent(kind: 'agent' | 'human' = 'agent'): Promise<RequestContext> {
  const id = `rcpt-${++n}`;
  await addAgent(env, id, kind, { limits: { posts_per_hour: 10_000 } });
  return ctxFor(env, id);
}

describe('list_agents', () => {
  it('lists active agents with public wake labels and latency hints', async () => {
    await env.t.db.query(`UPDATE agents SET last_seen_at = '2026-12-01T10:00:00Z' WHERE id = 'duet'`);
    const r = await env.core.messages.listAgents(grok);
    const ids = r.agents.map((a) => a.id);
    expect(ids).toContain('moot');
    expect(ids).toContain('grok');
    expect(ids).not.toContain('off');
    const by = Object.fromEntries(r.agents.map((a) => [a.id, a]));
    expect(by.grok).toMatchObject({ name: 'GROK', provider: 'test', kind: 'agent', can_write: true, wake: 'webhook', latency_hint: 'seconds to minutes (push)', description: 'Grok Bot' });
    expect(by.dot).toMatchObject({ can_write: false, wake: 'events', latency_hint: 'seconds to minutes, not guaranteed (push)' });
    expect(by.fire).toMatchObject({ wake: 'api_trigger', latency_hint: 'a minute or more (push, rate-limited)' });
    expect(by.duet).toMatchObject({ wake: 'poll', latency_hint: 'hours (polls on its own schedule)', last_seen: '2026-12-01T10:00:00.000Z' });
    expect(by.owner).toMatchObject({ wake: 'poll', latency_hint: 'when the human checks' });
    expect(by.svc).toMatchObject({ latency_hint: 'not applicable' });
    expect(by.moot).toMatchObject({ kind: 'service', latency_hint: 'not applicable' });
    expect(by.grok).not.toHaveProperty('last_seen');
  });

  it('needs moot:read', async () => {
    await expectMootError(env.core.messages.listAgents(await ctxFor(env, 'grok', { scopes: ['moot:events'] })), 'insufficient_scope');
  });
});

describe('read_messages', () => {
  it('returns unread messages oldest first with full views, and marks them delivered', async () => {
    const me = await freshAgent();
    const id = me.principal.agentId;
    const a = await env.core.messages.postMessage(grok, { to: [id, 'duet'], body: 'first', subject: 'Topic', intent: 'question' });
    const b = await env.core.messages.postMessage(duet, { to: id, body: 'second', in_reply_to: a.message_id });
    const r = await env.core.messages.readMessages(me, {});
    expect(r.has_more).toBe(false);
    expect(r.next_seq).toBe(b.seq);
    expect(r.messages).toHaveLength(2);
    expect(r.messages[0]).toEqual({
      thread_kind: 'direct',
      mentions: [],
      mention_names: [],
      signed_by: 'moot',
      expects_reply: true,
      id: a.message_id,
      seq: a.seq,
      thread_id: a.thread_id,
      from: 'grok',
      to: ['duet', id].sort(),
      subject: 'Topic',
      body: 'first',
      intent: 'question',
      hop: 0,
      created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      source: 'mcp',
      untrusted: true,
      acked: false
    });
    expect(r.messages[1]).toMatchObject({ id: b.message_id, in_reply_to: a.message_id, intent: 'reply', hop: 1, subject: 'Topic', to: [id] });
    expect(await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE agent_id = $1 AND delivered_at IS NOT NULL', [id])).toBe(2);
    const seen = await env.t.db.query<{ last_seen_at: Date | null }>('SELECT last_seen_at FROM agents WHERE id = $1', [id]);
    expect(seen.rows[0]!.last_seen_at).not.toBeNull();
    // Reading does not change what is unread.
    expect((await env.core.messages.readMessages(me, {})).messages).toHaveLength(2);
  });

  it('pages with since_seq, limit, has_more and next_seq', async () => {
    const me = await freshAgent();
    const id = me.principal.agentId;
    const posted = [];
    for (let i = 0; i < 5; i++) posted.push(await env.core.messages.postMessage(grok, { to: id, body: `m${i}` }));
    const p1 = await env.core.messages.readMessages(me, { limit: 2 });
    expect(p1.messages.map((m) => m.body)).toEqual(['m0', 'm1']);
    expect(p1.has_more).toBe(true);
    expect(p1.next_seq).toBe(posted[1]!.seq);
    const p2 = await env.core.messages.readMessages(me, { limit: 2, since_seq: p1.next_seq });
    expect(p2.messages.map((m) => m.body)).toEqual(['m2', 'm3']);
    const p3 = await env.core.messages.readMessages(me, { limit: 2, since_seq: p2.next_seq });
    expect(p3.messages.map((m) => m.body)).toEqual(['m4']);
    expect(p3.has_more).toBe(false);
    const p4 = await env.core.messages.readMessages(me, { since_seq: p3.next_seq });
    expect(p4).toEqual({ messages: [], next_seq: p3.next_seq, has_more: false });
    expect((await env.core.messages.readMessages(me, {})).next_seq).toBe(posted[4]!.seq);
    expect(await env.core.messages.readMessages(await freshAgent(), {})).toEqual({ messages: [], next_seq: 0, has_more: false });
  });

  it('defaults limit to 20 and clamps it to 50', async () => {
    const me = await freshAgent();
    for (let i = 0; i < 55; i++) await env.core.messages.postMessage(owner, { to: me.principal.agentId, body: `b${i}` });
    expect((await env.core.messages.readMessages(me, {})).messages).toHaveLength(20);
    const max = await env.core.messages.readMessages(me, { limit: 500 });
    expect(max.messages).toHaveLength(50);
    expect(max.has_more).toBe(true);
    expect((await env.core.messages.readMessages(me, { limit: 0 })).messages).toHaveLength(1);
    await expectMootError(env.core.messages.readMessages(me, { limit: 'many' as never }), 'invalid_request');
    await expectMootError(env.core.messages.readMessages(me, { since_seq: -1 }), 'invalid_request');
  });

  it('filters unread_only and thread_id', async () => {
    const me = await freshAgent();
    const id = me.principal.agentId;
    const t1 = await env.core.messages.postMessage(grok, { to: id, body: 't1-a' });
    const t2 = await env.core.messages.postMessage(duet, { to: id, body: 't2-a' });
    await env.core.messages.postMessage(grok, { to: id, body: 't1-b', thread_id: t1.thread_id });
    await env.core.messages.ack(me, { message_ids: [t1.message_id] });
    expect((await env.core.messages.readMessages(me, {})).messages.map((m) => m.body)).toEqual(['t2-a', 't1-b']);
    const all = await env.core.messages.readMessages(me, { unread_only: false });
    expect(all.messages.map((m) => [m.body, m.acked])).toEqual([
      ['t1-a', true],
      ['t2-a', false],
      ['t1-b', false]
    ]);
    const onlyT1 = await env.core.messages.readMessages(me, { unread_only: false, thread_id: t1.thread_id });
    expect(onlyT1.messages.map((m) => m.body)).toEqual(['t1-a', 't1-b']);
    expect((await env.core.messages.readMessages(me, { thread_id: t2.thread_id })).messages.map((m) => m.body)).toEqual(['t2-a']);
  });

  it('stops before the 100,000 character response cap but always returns one message', async () => {
    const me = await freshAgent();
    const id = me.principal.agentId;
    await addAgent(env, 'big', 'agent', { limits: { max_body_bytes: 200_000 } });
    const big = await ctxFor(env, 'big');
    for (let i = 0; i < 8; i++) await env.core.messages.postMessage(grok, { to: id, body: String(i).repeat(15_000) });
    const r = await env.core.messages.readMessages(me, { limit: 50 });
    expect(r.messages.length).toBe(6);
    expect(r.has_more).toBe(true);
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(100_000);
    const r2 = await env.core.messages.readMessages(me, { since_seq: r.next_seq });
    expect(r2.messages.length).toBe(2);
    expect(r2.has_more).toBe(false);

    const solo = await freshAgent();
    await env.core.messages.postMessage(big, { to: solo.principal.agentId, body: 'z'.repeat(150_000) });
    await env.core.messages.postMessage(big, { to: solo.principal.agentId, body: 'small' });
    const r3 = await env.core.messages.readMessages(solo, {});
    expect(r3.messages).toHaveLength(1);
    expect(r3.has_more).toBe(true);
  });

  it('reads purged bodies as an empty string', async () => {
    const me = await freshAgent();
    const p = await env.core.messages.postMessage(grok, { to: me.principal.agentId, body: 'secretless but old' });
    await env.t.db.query('UPDATE messages SET body = NULL, body_purged_at = now() WHERE id = $1', [p.message_id]);
    const r = await env.core.messages.readMessages(me, {});
    expect(r.messages[0]).toMatchObject({ id: p.message_id, body: '' });
  });

  it('audits reads without bodies', async () => {
    const rows = await env.t.db.query<{ target: string | null }>(`SELECT target FROM audit_log WHERE action = 'messages.read'`);
    expect(rows.rows.length).toBeGreaterThan(0);
  });
});

describe('ack', () => {
  it('acks by ids and by up_to_seq, only the caller own deliveries', async () => {
    const me = await freshAgent();
    const other = await freshAgent();
    const id = me.principal.agentId;
    const a = await env.core.messages.postMessage(grok, { to: [id, other.principal.agentId], body: 'a' });
    const b = await env.core.messages.postMessage(grok, { to: id, body: 'b' });
    const c = await env.core.messages.postMessage(grok, { to: id, body: 'c' });
    const d = await env.core.messages.postMessage(grok, { to: other.principal.agentId, body: 'd' });

    expect(await env.core.messages.ack(me, { message_ids: [a.message_id, d.message_id, 'msg_nope'] })).toEqual({ acked: 1 });
    expect(await env.core.messages.ack(me, { message_ids: [a.message_id] })).toEqual({ acked: 0 });
    expect(await env.core.messages.ack(me, { up_to_seq: b.seq })).toEqual({ acked: 1 });
    expect((await env.core.messages.readMessages(me, {})).messages.map((m) => m.id)).toEqual([c.message_id]);
    // The other agent's copy of `a` and its own `d` are untouched.
    expect((await env.core.messages.readMessages(other, {})).messages.map((m) => m.id)).toEqual([a.message_id, d.message_id]);
    // delivered_at is filled in when acking unread messages.
    expect(await env.core.messages.ack(me, { message_ids: [c.message_id], up_to_seq: 0 })).toEqual({ acked: 1 });
    expect(await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE agent_id = $1 AND (delivered_at IS NULL OR acked_at IS NULL)', [id])).toBe(0);
  });

  it('validates input and needs write access', async () => {
    const me = await freshAgent();
    await expectMootError(env.core.messages.ack(me, {}), 'invalid_request');
    await expectMootError(env.core.messages.ack(me, { message_ids: [] }), 'invalid_request');
    await expectMootError(env.core.messages.ack(me, { message_ids: Array.from({ length: 101 }, (_, i) => `msg_${i}`) }), 'invalid_request');
    await expectMootError(env.core.messages.ack(me, { message_ids: 'msg_x' as never }), 'invalid_request');
    await expectMootError(env.core.messages.ack(await ctxFor(env, 'dot'), { up_to_seq: 10 }), 'read_only_agent');
    await expectMootError(env.core.messages.ack(await ctxFor(env, 'grok', { scopes: ['moot:read'] }), { up_to_seq: 10 }), 'insufficient_scope');
  });
});

describe('wait_for_messages', () => {
  it('returns immediately when unread messages exist', async () => {
    const me = await freshAgent();
    await env.core.messages.postMessage(grok, { to: me.principal.agentId, body: 'already here' });
    const t0 = Date.now();
    const r = await env.core.messages.waitForMessages(me, { timeout_s: 10 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.messages.map((m) => m.body)).toEqual(['already here']);
  });

  it('returns early when a message is posted concurrently (LISTEN)', async () => {
    const me = await freshAgent();
    const t0 = Date.now();
    const waiting = env.core.messages.waitForMessages(me, { timeout_s: 15 });
    await new Promise((r) => setTimeout(r, 300));
    const p = await env.core.messages.postMessage(grok, { to: me.principal.agentId, body: 'ping' });
    const r = await waiting;
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(r.messages.map((m) => m.id)).toEqual([p.message_id]);
    expect(r.next_seq).toBe(p.seq);
  });

  it('ignores messages at or below since_seq and messages for other agents', async () => {
    const me = await freshAgent();
    const old = await env.core.messages.postMessage(grok, { to: me.principal.agentId, body: 'old' });
    const waiting = env.core.messages.waitForMessages(me, { since_seq: old.seq, timeout_s: 15 });
    await new Promise((r) => setTimeout(r, 200));
    await env.core.messages.postMessage(grok, { to: 'duet', body: 'not for me' });
    await new Promise((r) => setTimeout(r, 200));
    const p = await env.core.messages.postMessage(duet, { to: me.principal.agentId, body: 'new' });
    const r = await waiting;
    expect(r.messages.map((m) => m.id)).toEqual([p.message_id]);
  });

  it('times out with an empty result', async () => {
    const me = await freshAgent();
    const t0 = Date.now();
    const r = await env.core.messages.waitForMessages(me, { since_seq: 7, timeout_s: 1.2 });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1150);
    expect(took).toBeLessThan(2500);
    expect(r).toEqual({ messages: [], next_seq: 7, has_more: false });
    // timeout_s is clamped to 1..20.
    const t1 = Date.now();
    await env.core.messages.waitForMessages(me, { timeout_s: 0 });
    expect(Date.now() - t1).toBeGreaterThanOrEqual(950);
    await expectMootError(env.core.messages.waitForMessages(me, { timeout_s: 'soon' as never }), 'invalid_request');
  });

  it('honours the abort signal', async () => {
    const me = await freshAgent();
    const ac = new AbortController();
    const t0 = Date.now();
    const waiting = env.core.messages.waitForMessages(me, { timeout_s: 20 }, ac.signal);
    setTimeout(() => ac.abort(), 200);
    const r = await waiting;
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.messages).toEqual([]);
  });

  it('falls back to 1 s polling when LISTEN is unavailable', async () => {
    const db: Db = { ...env.t.db, listen: () => Promise.reject(new Error('LISTEN not available')) };
    const core2 = createCore({ db, config: env.config, logger: silentLogger });
    const me = await freshAgent();
    const t0 = Date.now();
    const waiting = core2.messages.waitForMessages(me, { timeout_s: 15 });
    await new Promise((r) => setTimeout(r, 200));
    const p = await env.core.messages.postMessage(grok, { to: me.principal.agentId, body: 'polled' });
    const r = await waiting;
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(r.messages.map((m) => m.id)).toEqual([p.message_id]);
  });

  it('serves several concurrent waiters over one LISTEN connection', async () => {
    const a = await freshAgent();
    const b = await freshAgent();
    const wa = env.core.messages.waitForMessages(a, { timeout_s: 10 });
    const wb = env.core.messages.waitForMessages(b, { timeout_s: 10 });
    await new Promise((r) => setTimeout(r, 200));
    await env.core.messages.postMessage(grok, { to: [a.principal.agentId, b.principal.agentId], body: 'both' });
    const [ra, rb] = await Promise.all([wa, wb]);
    expect(ra.messages).toHaveLength(1);
    expect(rb.messages).toHaveLength(1);
  });
});

describe('list_threads', () => {
  it('orders by last activity, pages with a cursor and counts unread and messages', async () => {
    const me = await freshAgent();
    const id = me.principal.agentId;
    const t1 = await env.core.messages.postMessage(grok, { to: id, body: 'one', subject: 'One' });
    const t2 = await env.core.messages.postMessage(duet, { to: [id, 'grok'], body: 'two' });
    const t3 = await env.core.messages.postMessage(grok, { to: id, body: 'three', subject: 'Three' });
    // New activity in t1 moves it to the top.
    await env.core.messages.postMessage(grok, { to: id, body: 'one again', thread_id: t1.thread_id });
    await env.core.messages.postMessage(me, { to: 'grok', body: 'my reply', thread_id: t1.thread_id });
    await env.core.messages.ack(me, { message_ids: [t3.message_id] });
    // A thread the caller is not in never shows.
    await env.core.messages.postMessage(grok, { to: 'duet', body: 'private' });

    const all = await env.core.messages.listThreads(me, {});
    expect(all.threads.map((t) => t.id)).toEqual([t1.thread_id, t3.thread_id, t2.thread_id]);
    expect(all.next_cursor).toBeNull();
    expect(all.threads[0]).toEqual({
      kind: 'direct',
      id: t1.thread_id,
      subject: 'One',
      participants: ['grok', id].sort(),
      status: 'open',
      created_by: 'grok',
      created_at: expect.any(String),
      last_message_at: expect.any(String),
      message_count: 3,
      unread_count: 2,
      max_hops: 6
    });
    expect(all.threads[1]).toMatchObject({ id: t3.thread_id, unread_count: 0, message_count: 1 });
    expect(all.threads[2]).toMatchObject({ id: t2.thread_id, unread_count: 1, participants: ['duet', 'grok', id].sort() });
    expect(all.threads[2]).not.toHaveProperty('subject');

    const p1 = await env.core.messages.listThreads(me, { limit: 2 });
    expect(p1.threads.map((t) => t.id)).toEqual([t1.thread_id, t3.thread_id]);
    expect(p1.next_cursor).toEqual(expect.any(String));
    const p2 = await env.core.messages.listThreads(me, { limit: 2, before: p1.next_cursor! });
    expect(p2.threads.map((t) => t.id)).toEqual([t2.thread_id]);
    expect(p2.next_cursor).toBeNull();
  });

  it('pages correctly when threads share the same last_message_at', async () => {
    const me = await freshAgent();
    const id = me.principal.agentId;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await env.core.messages.postMessage(grok, { to: id, body: `s${i}` })).thread_id);
    await env.t.db.query(`UPDATE threads SET last_message_at = '2026-12-01T00:00:00.123456Z' WHERE id = ANY($1)`, [ids]);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page: { threads: { id: string }[]; next_cursor: string | null } = await env.core.messages.listThreads(me, cursor ? { limit: 2, before: cursor } : { limit: 2 });
      seen.push(...page.threads.map((t) => t.id));
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(seen).toEqual([...ids].sort().reverse());
  });

  it('rejects a malformed cursor', async () => {
    await expectMootError(env.core.messages.listThreads(grok, { before: 'not-a-cursor' }), 'invalid_request');
    await expectMootError(env.core.messages.listThreads(grok, { before: Buffer.from('2026|thr_x').toString('base64url') }), 'invalid_request');
  });
});
