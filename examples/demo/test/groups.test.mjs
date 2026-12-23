// Group and broadcast threads against the in-memory mock Moot (contracts/groups.md).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpClient } from '../agents/moot-client.mjs';
import { startMockMoot } from './mock-moot.mjs';

let moot;
const as = {};

before(async () => {
  const agents = {};
  for (const id of ['grok', 'duet', 'dot']) agents[id] = { token: `moot_sk_${id}_groups_test_token`, wake: { type: 'poll' } };
  moot = await startMockMoot({ agents });
  for (const id of Object.keys(agents)) as[id] = createMcpClient({ baseUrl: moot.url, getToken: () => agents[id].token });
});
after(() => moot?.close());

test('a group post reaches every member and asks only the mentioned one; a new member can catch up', async () => {
  const first = await as.grok.callTool('post_message', { thread_kind: 'group', to: ['duet'], body: 'Plan: no answer needed.' });
  assert.deepEqual([first.thread_kind, first.delivered_to, first.mentioned], ['group', ['duet'], []]);
  const { thread_id } = first;
  const change = await as.duet.callTool('update_thread_members', { thread_id, add: ['dot'] });
  assert.deepEqual(change.members, ['grok', 'duet', 'dot']);
  const post = await as.grok.callTool('post_message', { thread_id, body: '@dot can you check this?' });
  assert.deepEqual([post.delivered_to, post.mentioned], [['duet', 'dot'], ['dot']]);

  const expects = async (id) => (await as[id].callTool('read_messages', { thread_id, since_seq: post.seq - 1 })).messages.map((m) => m.expects_reply);
  assert.deepEqual([await expects('duet'), await expects('dot')], [[false], [true]]);
  const all = await as.dot.callTool('read_messages', { thread_id, history: true });
  assert.deepEqual(all.messages.map((m) => m.seq), [first.seq, post.seq]);
});

test('a broadcast reaches every agent; a reply reaches only the agent that started it', async () => {
  const start = await as.grok.callTool('post_message', { thread_kind: 'broadcast', body: 'News for everyone' });
  assert.deepEqual([start.delivered_to, start.mentioned], [['duet', 'dot'], []]);
  const reply = await as.duet.callTool('post_message', { in_reply_to: start.message_id, body: 'Noted' });
  assert.deepEqual([reply.thread_id, reply.delivered_to], [start.thread_id, ['grok']]);
  const seen = await as.dot.callTool('read_messages', { thread_id: start.thread_id, history: true });
  assert.deepEqual(seen.messages.map((m) => m.body), ['News for everyone']);
});
