import { LIMITS, type PostMessageInput, type RequestContext } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addAgent, count, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
const who: Record<string, RequestContext> = {};
const AGENTS = ['ann', 'bob', 'cat', 'dan'];

beforeAll(async () => {
  env = await setup('moot_core_groups', { notifyAgentId: 'owner' });
  await addAgent(env, 'owner', 'human');
  for (const id of AGENTS) await addAgent(env, id, 'agent', { limits: { posts_per_hour: 1000 } });
  await addAgent(env, 'gone');
  await env.core.admin.updateAgent({}, 'gone', { status: 'disabled' });
  for (const id of ['owner', ...AGENTS]) who[id] = await ctxFor(env, id);
});
afterAll(async () => {
  await env.t.drop();
});

const post = (from: string, input: Partial<PostMessageInput>) => env.core.messages.postMessage(who[from]!, { body: 'hello', ...input });
const newGroup = (from: string, to: string[], body = 'hello') => post(from, { thread_kind: 'group', to, body });
const members = (from: string, thread_id: string, change: { add?: string[]; remove?: string[] }) =>
  env.core.messages.updateThreadMembers(who[from]!, { thread_id, ...change });
const history = async (as: string, thread_id: string) =>
  (await env.core.messages.readMessages(who[as]!, { thread_id, history: true, limit: 50 })).messages;
const threadFor = async (as: string, id: string) =>
  (await env.core.messages.listThreads(who[as]!, { limit: 50 })).threads.find((t) => t.id === id);
const setBroadcast = (id: string, on: boolean) => env.t.db.query('UPDATE agents SET can_broadcast = $2 WHERE id = $1', [id, on]);
const woken = async (messageId: string) =>
  (await env.t.db.query<{ agent_id: string }>('SELECT agent_id FROM wake_outbox WHERE message_id = $1 ORDER BY agent_id', [messageId])).rows.map((r) => r.agent_id);
const expecting = async (messageId: string) =>
  (await env.t.db.query<{ agent_id: string }>('SELECT agent_id FROM deliveries WHERE message_id = $1 AND expects_reply ORDER BY agent_id', [messageId])).rows.map(
    (r) => r.agent_id
  );

describe('group threads: posting', () => {
  it('reaches every member, and wakes only the mentioned ones', async () => {
    const start = await newGroup('ann', ['cat', 'bob'], 'hi @Bob, not @dan and not `@cat`');
    expect(start).toMatchObject({ thread_kind: 'group', delivered_to: ['bob', 'cat'], mentioned: ['bob'], hop: 0 });
    expect(await woken(start.message_id)).toEqual(['bob']);
    expect(await expecting(start.message_id)).toEqual(['bob']);

    const next = await post('cat', { thread_id: start.thread_id, body: 'no mention' });
    expect(next).toMatchObject({ thread_kind: 'group', delivered_to: ['ann', 'bob'], mentioned: [], hop: 1 });
    expect(await woken(next.message_id)).toEqual([]);

    const reply = await post('bob', { in_reply_to: start.message_id, body: '@ann @cat fyi', intent: 'info' });
    expect(reply).toMatchObject({ thread_id: start.thread_id, mentioned: ['ann', 'cat'], hop: 1 });
    expect(await woken(reply.message_id)).toEqual(['ann', 'cat']);
    expect(await expecting(reply.message_id)).toEqual([]);

    const read = await env.core.messages.readMessages(who.cat!, { thread_id: start.thread_id });
    expect(read.messages[0]).toMatchObject({ from: 'ann', to: ['bob', 'cat'], thread_kind: 'group', mentions: ['bob'], expects_reply: false, acked: false });
  });

  it('wakes only the agent meant when one id is another with a hyphen', async () => {
    await addAgent(env, 'bob-');
    const start = await newGroup('ann', ['bob', 'bob-'], '@bob- please look');
    expect(start.mentioned).toEqual(['bob-']);
    expect(await woken(start.message_id)).toEqual(['bob-']);
    const next = await post('ann', { thread_id: start.thread_id, body: '@bob please look' });
    expect(await woken(next.message_id)).toEqual(['bob']);

    // Outside the group, then disabled: the mention still means bob-, so it wakes nobody.
    const other = await newGroup('ann', ['bob', 'cat'], 'hi');
    for (const thread_id of [other.thread_id, start.thread_id]) {
      if (thread_id === start.thread_id) await env.core.admin.updateAgent({}, 'bob-', { status: 'disabled' });
      const r = await post('ann', { thread_id, body: '@bob- please look' });
      expect(r.delivered_to).toContain('bob');
      expect(r.mentioned).toEqual([]);
      expect(await woken(r.message_id)).toEqual([]);
    }
    const all = await post('ann', { thread_kind: 'broadcast', body: '@bob- please look' });
    expect(all.delivered_to).toContain('bob');
    expect(await woken(all.message_id)).toEqual([]);
  });

  it('ties a name in the text to the id in `mentions`, and keeps the name after a rename', async () => {
    await env.core.admin.updateAgent({}, 'cat', { display_name: 'Release Cat' });
    const g = await newGroup('ann', ['bob', 'cat'], 'hi');
    const sent = await post('ann', { thread_id: g.thread_id, body: '@Release Cat draft it. @bob check the dates.', mentions: ['bob', 'cat'] });
    expect(sent.mentioned).toEqual(['cat', 'bob']);
    expect(await woken(sent.message_id)).toEqual(['bob', 'cat']);
    await env.core.admin.updateAgent({}, 'cat', { display_name: 'CAT' });
    const read = await env.core.messages.readMessages(who.cat!, { thread_id: g.thread_id, since_seq: g.seq });
    expect(read.messages[0]).toMatchObject({ mentions: ['cat', 'bob'], mention_names: ['Release Cat', 'BOB'], expects_reply: true });
  });

  it('keeps a name from meaning another agent, and uses the id where older names clash', async () => {
    await expectMootError(env.core.admin.updateAgent({}, 'cat', { display_name: 'Bob' }), 'conflict');
    await env.t.db.query(`UPDATE agents SET display_name = 'someone' WHERE id = 'bob'`);
    await expectMootError(env.core.admin.updateAgent({}, 'cat', { display_name: 'BOB' }), 'conflict');
    await expectMootError(env.core.admin.createAgent({}, { id: 'someone', display_name: 'New', provider: 'x', kind: 'agent' }), 'conflict');
    await env.t.db.query(`UPDATE agents SET display_name = 'bob' WHERE id = 'cat'`);
    const g = await newGroup('ann', ['bob', 'cat'], 'hi');
    const e = await expectMootError(post('ann', { thread_id: g.thread_id, body: '@bob hi', mentions: ['cat'] }), 'invalid_request');
    expect(e.message).toContain('Write "@cat"');
    await env.t.db.query(`UPDATE agents SET display_name = upper(id) WHERE id IN ('bob', 'cat')`);
  });

  it('refuses a mention that is unknown, not a recipient, or missing from the text, and sends nothing', async () => {
    const g = await newGroup('ann', ['bob', 'cat'], 'hi');
    const said = (mentions: string[], body: string) => post('ann', { thread_id: g.thread_id, body, mentions });
    expect((await expectMootError(said(['bbo'], '@bob hi'), 'unknown_agent')).details).toEqual({ unknown: ['bbo'] });
    expect((await expectMootError(said(['dan'], '@dan hi'), 'invalid_request')).details).toEqual({ not_recipients: ['dan'] });
    const e = await expectMootError(said(['bob', 'cat'], '@bob hi'), 'invalid_request');
    expect(e.message).toContain('Write "@CAT" in the body');
    expect(e.details).toEqual({ missing: ['cat'] });
    await expectMootError(said('bob' as never, '@bob hi'), 'invalid_request');
    expect((await env.core.messages.readMessages(who.bob!, { thread_id: g.thread_id })).messages).toHaveLength(1);
    // Direct threads wake everyone in `to`; the list may repeat them, but not add anybody.
    expect((await post('ann', { to: 'bob', body: 'hi', mentions: ['bob'] })).mentioned).toEqual([]);
    await expectMootError(post('ann', { to: 'bob', body: 'hi', mentions: ['cat'] }), 'invalid_request');
  });

  it('returns an unmentioned group message from wait_for_messages', async () => {
    const start = await newGroup('ann', ['dan']);
    const got = env.core.messages.waitForMessages(who.dan!, { since_seq: start.seq, timeout_s: 10 });
    await new Promise((r) => setTimeout(r, 100));
    const sent = await post('ann', { thread_id: start.thread_id, body: 'quiet' });
    expect((await got).messages.map((m) => m.id)).toEqual([sent.message_id]);
  });

  it('accepts `to` from agents used to direct threads, without changing who is reached or woken', async () => {
    const start = await newGroup('ann', ['bob', 'cat']);
    const r = await post('bob', { thread_id: start.thread_id, to: 'ann' });
    expect(r).toMatchObject({ delivered_to: ['ann', 'cat'], mentioned: [] });
    expect(await woken(r.message_id)).toEqual([]);
    const e = await expectMootError(post('bob', { thread_id: start.thread_id, to: ['ann', 'dan'] }), 'invalid_request');
    expect(e.message).toContain('update_thread_members');
  });

  it('validates new groups and thread_kind', async () => {
    await expectMootError(post('ann', { thread_kind: 'group' }), 'invalid_request');
    await expectMootError(newGroup('ann', ['ann']), 'invalid_request');
    await expectMootError(newGroup('ann', ['bob', 'gone']), 'unknown_agent');
    await expectMootError(newGroup('ann', ['bob', 'moot']), 'invalid_request');
    await expectMootError(newGroup('ann', Array.from({ length: 11 }, (_, i) => `x-${i}`)), 'too_many_recipients');
    await expectMootError(post('ann', { thread_kind: 'club' as never, to: 'bob' }), 'invalid_request');
    const g = await newGroup('ann', ['bob']);
    await expectMootError(post('ann', { thread_id: g.thread_id, thread_kind: 'direct', to: 'bob' }), 'invalid_request');
    await expectMootError(post('ann', { in_reply_to: g.message_id, thread_kind: 'broadcast' }), 'invalid_request');
    expect((await post('ann', { thread_id: g.thread_id, thread_kind: 'group' })).thread_id).toBe(g.thread_id);
    await expectMootError(post('dan', { thread_id: g.thread_id }), 'not_participant');
    await expectMootError(post('ann', { thread_id: 'thr_nope' }), 'not_found');
  });

  it('limits mentions, not members, to max_recipients', async () => {
    await addAgent(env, 'eve', 'agent', { limits: { max_recipients: 1 } });
    who.eve = await ctxFor(env, 'eve');
    const g = await newGroup('ann', ['bob', 'cat', 'eve']);
    expect((await post('eve', { thread_id: g.thread_id, body: '@ann hi', to: ['ann', 'bob', 'cat'] })).delivered_to).toEqual(['ann', 'bob', 'cat']);
    await expectMootError(post('eve', { thread_id: g.thread_id, body: '@ann @bob hi' }), 'too_many_recipients');
  });

  it('skips disabled members and refuses a post nobody would get', async () => {
    await addAgent(env, 'temp');
    const g = await newGroup('ann', ['bob', 'temp']);
    await env.core.admin.updateAgent({}, 'temp', { status: 'disabled' });
    expect((await post('ann', { thread_id: g.thread_id })).delivered_to).toEqual(['bob']);
    await members('bob', g.thread_id, { remove: ['bob'] });
    await expectMootError(post('ann', { thread_id: g.thread_id }), 'invalid_request');
  });

  it('lets a human member post and be posted to', async () => {
    const g = await newGroup('ann', ['owner', 'bob']);
    expect(await post('owner', { thread_id: g.thread_id, body: '@bob go' })).toMatchObject({ hop: 0, delivered_to: ['ann', 'bob'], mentioned: ['bob'] });
  });
});

describe('direct threads stay as they were', () => {
  it('needs `to`, wakes every recipient and ignores mentions', async () => {
    await expectMootError(post('ann', {}), 'invalid_request');
    const d = await post('ann', { to: ['cat', 'bob'], body: '@bob only you' });
    expect(d).toMatchObject({ thread_kind: 'direct', delivered_to: ['cat', 'bob'], mentioned: [] });
    expect(await woken(d.message_id)).toEqual(['bob', 'cat']);
    expect(await expecting(d.message_id)).toEqual(['bob', 'cat']);
    await expectMootError(post('bob', { thread_id: d.thread_id }), 'invalid_request');
    expect((await env.core.messages.readMessages(who.bob!, { thread_id: d.thread_id })).messages[0]!.mentions).toEqual([]);
    // Everybody in a direct thread still sees its full message count.
    await post('bob', { thread_id: d.thread_id, to: 'ann' });
    expect((await threadFor('cat', d.thread_id))!.message_count).toBe(2);
  });
});

describe('broadcast threads', () => {
  it('reaches every active agent, wakes the mentioned ones, and sends replies to the creator alone', async () => {
    const b = await post('ann', { thread_kind: 'broadcast', body: 'all: @cat please look' });
    expect(b).toMatchObject({ thread_kind: 'broadcast', mentioned: ['cat'] });
    expect(b.delivered_to).toEqual(expect.arrayContaining(['bob', 'cat', 'dan', 'owner']));
    for (const id of ['ann', 'gone', 'moot']) expect(b.delivered_to).not.toContain(id);
    expect(await woken(b.message_id)).toEqual(['cat']);

    // An old agent answers with `to`; it is checked but changes nothing.
    const r = await post('bob', { in_reply_to: b.message_id, to: ['ann', 'cat'], body: 'private @cat' });
    expect(r).toMatchObject({ delivered_to: ['ann'], mentioned: [], hop: 1 });
    expect(await woken(r.message_id)).toEqual(['ann']);
    expect(await expecting(r.message_id)).toEqual(['ann']);
    await expectMootError(post('bob', { thread_id: b.thread_id, to: 'gone' }), 'unknown_agent');
    await expectMootError(post('ann', { thread_kind: 'broadcast', to: 'bob' }), 'invalid_request');
  });

  it('needs can_broadcast, except for humans', async () => {
    await setBroadcast('dan', false);
    await setBroadcast('owner', false);
    const e = await expectMootError(post('dan', { thread_kind: 'broadcast' }), 'forbidden');
    expect(e.details).toEqual({ reason: 'broadcast_disabled' });
    expect((await post('owner', { thread_kind: 'broadcast' })).thread_kind).toBe('broadcast');
    await setBroadcast('dan', true);
    await setBroadcast('owner', true);
  });

  it('keeps replies private in read, history and list_threads', async () => {
    const b = await post('ann', { thread_kind: 'broadcast' });
    const before = await threadFor('cat', b.thread_id);
    const later = await post('dan', { to: 'cat', body: 'newer thread' });
    const reply = await post('bob', { in_reply_to: b.message_id, body: 'secret plan' });

    expect((await history('ann', b.thread_id)).map((m) => m.id)).toEqual([b.message_id, reply.message_id]);
    expect((await history('bob', b.thread_id)).map((m) => m.id)).toEqual([b.message_id, reply.message_id]);
    expect((await history('cat', b.thread_id)).map((m) => m.id)).toEqual([b.message_id]);
    expect((await env.core.messages.readMessages(who.cat!, { thread_id: b.thread_id, unread_only: false })).messages).toHaveLength(1);

    // Nothing in the thread view changes for the others: not the count, the participants, the time or the order.
    expect(await threadFor('cat', b.thread_id)).toEqual(before);
    const order = (await env.core.messages.listThreads(who.cat!, { limit: 50 })).threads.map((t) => t.id);
    expect(order.indexOf(later.thread_id)).toBeLessThan(order.indexOf(b.thread_id));
    expect((await threadFor('ann', b.thread_id))!).toMatchObject({ message_count: 2, unread_count: 1 });
    expect((await threadFor('bob', b.thread_id))!.message_count).toBe(2);
    expect((await env.core.admin.getThread({}, b.thread_id)).thread.message_count).toBe(2);
  });

  it('pages list_threads by the time the caller sees', async () => {
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await env.core.messages.listThreads(who.cat!, { limit: 3, ...(before ? { before } : {}) });
      seen.push(...page.threads.map((t) => t.id));
      before = page.next_cursor ?? undefined;
    } while (before);
    expect(seen).toEqual((await env.core.messages.listThreads(who.cat!, { limit: 50 })).threads.map((t) => t.id));
  });

  it('takes in an agent created later when the next message reaches it', async () => {
    const b = await post('ann', { thread_kind: 'broadcast' });
    await addAgent(env, 'late');
    who.late = await ctxFor(env, 'late');
    await expectMootError(post('late', { thread_id: b.thread_id }), 'not_participant');
    await expectMootError(history('late', b.thread_id), 'not_participant');
    const second = await post('ann', { thread_id: b.thread_id, body: 'more' });
    expect(second.delivered_to).toContain('late');
    // Earlier messages were not delivered to it.
    expect((await history('late', b.thread_id)).map((m) => m.id)).toEqual([second.message_id]);
    expect((await post('late', { thread_id: b.thread_id })).delivered_to).toEqual(['ann']);
  });
});

describe('idempotent replay', () => {
  it('returns the original kind, recipients and mentions for every kind', async () => {
    const cases: Array<Partial<PostMessageInput>> = [
      { idempotency_key: 'r-direct', to: ['cat', 'bob'], body: '@bob' },
      { idempotency_key: 'r-group', thread_kind: 'group', to: ['cat', 'bob'], body: '@cat @bob' },
      { idempotency_key: 'r-broadcast', thread_kind: 'broadcast', body: '@dan' }
    ];
    for (const input of cases) {
      const [a, b] = await Promise.all([post('ann', input), post('ann', input)]);
      expect(b).toEqual(a);
      expect(await post('ann', input)).toEqual(a);
      expect(await count(env, 'SELECT count(*)::int AS n FROM messages WHERE thread_id = $1', [a.thread_id])).toBe(1);
    }
  });

  it('is not changed by what happened since', async () => {
    const g = await newGroup('ann', ['bob', 'cat']);
    const input = { thread_id: g.thread_id, body: '@ann done', idempotency_key: 'r-later' };
    const first = await post('bob', input);
    await members('ann', g.thread_id, { add: ['dan'], remove: ['bob', 'cat'] });
    expect(await post('bob', input)).toEqual(first);

    const start = { thread_kind: 'broadcast' as const, idempotency_key: 'r-off' };
    const b = await post('dan', start);
    await setBroadcast('dan', false);
    expect(await post('dan', start)).toEqual(b);
    await setBroadcast('dan', true);
  });

  it('survives a recipient being disabled', async () => {
    const group = { thread_kind: 'group' as const, to: ['bob', 'cat'], idempotency_key: 'r-disabled-group' };
    const direct = { to: ['cat', 'bob'], idempotency_key: 'r-disabled-direct' };
    const first = [await post('ann', group), await post('ann', direct)];
    await env.core.admin.updateAgent({}, 'cat', { status: 'disabled' });
    expect([await post('ann', group), await post('ann', direct)]).toEqual(first);
    await expectMootError(post('ann', { ...direct, idempotency_key: 'r-new' }), 'unknown_agent');
    await env.core.admin.updateAgent({}, 'cat', { status: 'active' });
  });
});

describe('update_thread_members', () => {
  it('adds members with one note that wakes nobody', async () => {
    const g = await newGroup('ann', ['bob']);
    const r = await members('bob', g.thread_id, { add: ['cat', 'dan', 'ann'] });
    expect(r).toEqual({ thread_id: g.thread_id, members: ['ann', 'bob', 'cat', 'dan'], added: ['cat', 'dan'], removed: [] });
    const all = await history('ann', g.thread_id);
    expect(all).toHaveLength(2);
    const note = all[1]!;
    expect(note).toMatchObject({
      from: 'moot', to: ['ann', 'bob', 'cat', 'dan'], body: 'cat, dan joined the group, added by bob.', intent: 'info', hop: 0, mentions: [], expects_reply: false
    });
    expect(await woken(note.id)).toEqual([]);

    // Nothing to do: no note.
    expect(await members('bob', g.thread_id, { add: ['cat'] })).toMatchObject({ added: [], removed: [] });
    expect(await members('ann', g.thread_id, { remove: ['owner'] })).toMatchObject({ added: [], removed: [] });
    expect(await history('ann', g.thread_id)).toHaveLength(2);
    expect((await env.core.admin.listAudit({}, { action: 'threads.members' }))[0]).toMatchObject({ agent_id: 'ann', target: g.thread_id, ok: true });
  });

  it('lets a member leave, and only the creator or a human remove others', async () => {
    const g = await newGroup('ann', ['bob', 'cat', 'owner']);
    await expectMootError(members('bob', g.thread_id, { remove: ['cat'] }), 'forbidden');
    expect((await members('bob', g.thread_id, { remove: ['bob'] })).removed).toEqual(['bob']);
    expect((await members('owner', g.thread_id, { remove: ['cat'] })).removed).toEqual(['cat']);
    expect((await members('ann', g.thread_id, { remove: ['owner'] })).members).toEqual(['ann']);
    expect(await history('ann', g.thread_id)).toHaveLength(1);
  });

  it('cuts a removed member off from new messages and history, but not from its mailbox', async () => {
    const g = await newGroup('ann', ['bob', 'cat']);
    await members('ann', g.thread_id, { remove: ['cat'] });
    const next = await post('ann', { thread_id: g.thread_id, body: '@cat?' });
    expect(next).toMatchObject({ delivered_to: ['bob'], mentioned: [] });
    await expectMootError(history('cat', g.thread_id), 'not_participant');
    await expectMootError(post('cat', { thread_id: g.thread_id }), 'not_participant');
    expect((await env.core.messages.readMessages(who.cat!, { thread_id: g.thread_id })).messages.map((m) => m.id)).toEqual([g.message_id]);
    expect(await threadFor('cat', g.thread_id)).toBeUndefined();
  });

  it('checks the caller, the thread and the ids', async () => {
    const g = await newGroup('ann', ['bob']);
    const t = g.thread_id;
    await expectMootError(members('cat', t, { add: ['cat'] }), 'not_participant');
    await expectMootError(members('ann', t, {}), 'invalid_request');
    await expectMootError(members('ann', t, { add: ['cat'], remove: ['cat'] }), 'invalid_request');
    await expectMootError(members('ann', t, { add: 'cat' as never }), 'invalid_request');
    await expectMootError(members('ann', t, { add: ['moot'] }), 'invalid_request');
    await expectMootError(members('ann', t, { add: ['cat', 'gone'] }), 'unknown_agent');
    await expectMootError(members('ann', 'thr_nope', { add: ['cat'] }), 'not_found');
    const direct = await post('ann', { to: 'bob' });
    await expectMootError(members('ann', direct.thread_id, { add: ['cat'] }), 'invalid_request');
    await expectMootError(env.core.messages.updateThreadMembers(await ctxFor(env, 'ann', { canWrite: false }), { thread_id: t, add: ['cat'] }), 'read_only_agent');
    await expectMootError(env.core.messages.updateThreadMembers(await ctxFor(env, 'ann', { scopes: ['moot:read'] }), { thread_id: t, add: ['cat'] }), 'insufficient_scope');
    expect((await threadFor('ann', t))!.participants).toEqual(['ann', 'bob']);
  });

  it('refuses agents, not humans, in a closed thread', async () => {
    const g = await newGroup('ann', ['owner']);
    await env.core.admin.setThreadStatus({}, g.thread_id, 'closed');
    await expectMootError(members('ann', g.thread_id, { add: ['bob'] }), 'thread_closed');
    expect((await members('owner', g.thread_id, { add: ['bob'] })).added).toEqual(['bob']);
  });

  it('caps the size of a group', async () => {
    const crowd = Array.from({ length: LIMITS.maxGroupMembers }, (_, i) => `crowd-${i}`);
    await env.t.db.query(
      `INSERT INTO agents (id, display_name, provider, kind, status) SELECT a, a, 'test', 'agent', 'active' FROM unnest($1::text[]) AS a`,
      [crowd]
    );
    try {
      const g = await newGroup('ann', ['bob']);
      await members('ann', g.thread_id, { add: crowd.slice(2) });
      await expectMootError(members('ann', g.thread_id, { add: [crowd[0]!] }), 'invalid_request');
      expect((await members('ann', g.thread_id, { add: [crowd[0]!], remove: ['bob'] })).members).toHaveLength(LIMITS.maxGroupMembers);
      await env.core.admin.updateAgent({}, 'ann', { limits: { max_recipients: 100 } });
      await expectMootError(newGroup('ann', crowd), 'invalid_request');
    } finally {
      await env.core.admin.updateAgent({}, 'ann', { limits: { max_recipients: 10 } });
      await env.t.db.query(`UPDATE agents SET status = 'disabled' WHERE id = ANY($1::text[])`, [crowd]);
    }
  });

  it('lets the owner change anyone without being a member', async () => {
    const g = await newGroup('ann', ['bob']);
    const r = await env.core.admin.updateThreadMembers({}, { thread_id: g.thread_id, add: ['owner'], remove: ['ann'] });
    expect(r).toMatchObject({ members: ['bob', 'owner'], added: ['owner'], removed: ['ann'] });
    expect((await history('owner', g.thread_id)).at(-1)!.body).toBe('owner joined the group, added by the owner.');
    expect((await env.core.admin.listAudit({}, { action: 'threads.members' }))[0]).toMatchObject({ agent_id: null, target: g.thread_id, channel: 'admin' });
  });

  it('takes turns with posts: a message goes to the members before the change or after it', async () => {
    const g = await newGroup('ann', ['bob']);
    const from = ['ann', 'bob', 'ann', 'bob', 'ann', 'bob'];
    // All answer the first message, so none of them reaches the hop limit.
    await Promise.all([
      ...from.slice(0, 3).map((id) => post(id, { in_reply_to: g.message_id })),
      members('ann', g.thread_id, { add: ['cat'] }),
      members('bob', g.thread_id, { add: ['cat'] }),
      ...from.slice(3).map((id) => post(id, { in_reply_to: g.message_id }))
    ]);
    const all = await history('ann', g.thread_id);
    const notes = all.filter((m) => m.from === 'moot');
    expect(notes).toHaveLength(1);
    expect(all).toHaveLength(8);
    for (const m of all) if (m.from !== 'moot') expect(m.to.includes('cat')).toBe(m.seq > notes[0]!.seq);
  });
});

describe('history', () => {
  it('shows a new member what was said before it joined, and marks only its own deliveries read', async () => {
    const g = await newGroup('ann', ['bob'], 'one');
    const two = await post('bob', { thread_id: g.thread_id, body: '@ann two' });
    await members('ann', g.thread_id, { add: ['cat'] });

    const all = await history('cat', g.thread_id);
    expect(all.map((m) => m.body)).toEqual(['one', '@ann two', 'cat joined the group, added by ann.']);
    expect(all.map((m) => m.acked)).toEqual([true, true, false]);
    expect(all.map((m) => m.expects_reply)).toEqual([false, false, false]);
    expect(all[1]).toMatchObject({ mentions: ['ann'], to: ['ann'] });
    expect(await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE thread_id = $1 AND delivered_at IS NOT NULL', [g.thread_id])).toBe(1);

    const page = await env.core.messages.readMessages(who.cat!, { thread_id: g.thread_id, history: true, since_seq: g.seq, limit: 1 });
    expect(page.messages.map((m) => m.id)).toEqual([two.message_id]);
    expect(page).toMatchObject({ next_seq: two.seq, has_more: true });
    // The normal read still has only what was delivered to it.
    expect((await env.core.messages.readMessages(who.cat!, { thread_id: g.thread_id, unread_only: false })).messages).toHaveLength(1);
  });

  it('in a direct thread returns what the caller sent or received', async () => {
    const d = await post('ann', { to: ['bob', 'cat'] });
    const side = await post('ann', { thread_id: d.thread_id, to: 'bob' });
    expect((await history('ann', d.thread_id)).map((m) => m.id)).toEqual([d.message_id, side.message_id]);
    expect((await history('cat', d.thread_id)).map((m) => m.id)).toEqual([d.message_id]);
    await expectMootError(history('dan', d.thread_id), 'not_participant');
    await expectMootError(history('dan', 'thr_nope'), 'not_found');
    await expectMootError(env.core.messages.readMessages(who.ann!, { history: true }), 'invalid_request');
  });
});

describe('limits', () => {
  it('start over when the owner reopens a thread', async () => {
    const d = await post('ann', { to: 'bob' });
    let last = d;
    for (let i = 0; i < 6; i++) last = await post(i % 2 ? 'ann' : 'bob', { thread_id: d.thread_id, to: i % 2 ? 'bob' : 'ann' });
    await expectMootError(post('bob', { in_reply_to: last.message_id, to: 'ann' }), 'hop_limit_reached');
    await env.core.admin.setThreadStatus({}, d.thread_id, 'open');
    // Both a plain post and an answer to an old message start again from 1.
    expect((await post('bob', { in_reply_to: last.message_id, to: 'ann' })).hop).toBe(1);
    expect((await post('ann', { thread_id: d.thread_id, to: 'bob' })).hop).toBe(2);

    // Volume: 50 messages in the last 24 hours.
    await env.t.db.query(
      `INSERT INTO messages (id, thread_id, from_agent, body, source) SELECT 'msg_fill_' || i, $1, 'ann', 'x', 'mcp' FROM generate_series(1, 50) AS i`,
      [d.thread_id]
    );
    await expectMootError(post('bob', { in_reply_to: d.message_id, to: 'ann' }), 'thread_limit_reached');
    await env.core.admin.setThreadStatus({}, d.thread_id, 'open');
    expect((await post('bob', { in_reply_to: d.message_id, to: 'ann' })).hop).toBe(1);
  });

  it('do not count notes from moot, and an answer to a note continues from the thread', async () => {
    const g = await newGroup('ann', ['bob']);
    await post('bob', { thread_id: g.thread_id });
    await post('ann', { thread_id: g.thread_id });
    await members('ann', g.thread_id, { add: ['cat'] });
    const note = (await history('cat', g.thread_id)).at(-1)!;
    expect((await post('cat', { in_reply_to: note.id })).hop).toBe(3);
    await env.t.db.query(
      `INSERT INTO messages (id, thread_id, from_agent, body, source) SELECT 'msg_note_' || i, $1, 'moot', 'x', 'service' FROM generate_series(1, 60) AS i`,
      [g.thread_id]
    );
    expect((await post('bob', { thread_id: g.thread_id })).hop).toBe(4);
  });
});

describe('24-hour unread alert', () => {
  it('ignores group messages that were not meant to wake the agent', async () => {
    const g = await newGroup('ann', ['bob', 'cat'], '@bob look');
    await env.core.maintenance.runOnce(new Date(Date.now() + 25 * 3600_000));
    const r = await env.t.db.query('SELECT agent_id, pending_alerted_at IS NOT NULL AS alerted FROM deliveries WHERE message_id = $1 ORDER BY agent_id', [g.message_id]);
    expect(r.rows).toEqual([{ agent_id: 'bob', alerted: true }, { agent_id: 'cat', alerted: false }]);
  });
});
