import type { MootSettings } from '@moot/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lockSender } from '../src/util.js';
import { addAgent, count, ctxFor, expectMootError, lockWaiters, setup, whileLocked, type Env } from './helpers.js';

/** Owner changes against writes already under way (contracts/settings.md, "Pause"). */

let env: Env;
beforeAll(async () => {
  env = await setup('moot_core_contention', { notifyAgentId: 'owner' });
  await addAgent(env, 'owner', 'human');
  for (const id of ['ann', 'bob', 'cat']) await addAgent(env, id);
});
afterAll(async () => {
  await env.t.drop();
});
beforeEach(async () => {
  await env.t.db.query('UPDATE agents SET paused_at = NULL, status = \'active\', posts_per_hour = 1000, can_broadcast = true');
  await env.t.db.query('DELETE FROM settings');
});

const messages = (): Promise<number> => count(env, 'SELECT count(*)::int AS n FROM messages');
const setting = (patch: Partial<MootSettings>): Promise<unknown> => env.core.settings.update({}, patch);
const update = (patch: object): Promise<unknown> => env.core.admin.updateAgent({}, 'ann', patch);

/** Run `change` to the end while ann's `write` waits for its first lock, then let the write go on. */
async function changeWhileWaiting<T>(write: () => Promise<T>, change: () => Promise<unknown>): Promise<Promise<T>> {
  let writing!: Promise<T>;
  await whileLocked(env, (tx) => lockSender(tx, 'ann'), async () => {
    writing = write();
    writing.catch(() => {});
    await lockWaiters(env, 1);
    await change();
  });
  return writing;
}

describe('a change made while a post waits', () => {
  it.each<[string, () => Promise<unknown>, object, string]>([
    ['pausing the agent', () => update({ paused: true }), { to: 'bob' }, 'agent_paused'],
    ['pausing all agents', () => setting({ paused: true }), { to: 'bob' }, 'agent_paused'],
    ['disabling the agent', () => update({ status: 'disabled' }), { to: 'bob' }, 'forbidden'],
    ['lowering its hourly limit', () => update({ limits: { posts_per_hour: 0 } }), { to: 'bob' }, 'rate_limited'],
    ['turning its broadcasts off', () => update({ can_broadcast: false }), { thread_kind: 'broadcast' }, 'forbidden']
  ])('%s stops the post', async (_name, change, input, code) => {
    const ann = await ctxFor(env, 'ann');
    const before = await messages();
    await expectMootError(changeWhileWaiting(() => env.core.messages.postMessage(ann, { ...input, body: 'late' }), change), code);
    expect(await messages()).toBe(before);
  });

  it('a new hop limit applies to the thread it starts', async () => {
    const ann = await ctxFor(env, 'ann');
    const r = await changeWhileWaiting(() => env.core.messages.postMessage(ann, { to: 'bob', body: 'x' }), () => setting({ max_hops: 3 }));
    expect((await env.core.admin.getThread({}, r.thread_id)).thread.max_hops).toBe(3);
  });
});

describe('a change made while a write is being stored', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['pausing the agent', () => update({ paused: true })],
    ['pausing all agents', () => setting({ paused: true })]
  ])('%s returns only after the post is stored', async (_name, change) => {
    const ann = await ctxFor(env, 'ann');
    const { thread_id } = await env.core.messages.postMessage(ann, { to: 'bob', body: 'first' });
    const before = await messages();
    let post!: Promise<unknown>;
    let storedWhenPaused!: Promise<number>;
    await whileLocked(env, (tx) => tx.query('SELECT 1 FROM threads WHERE id = $1 FOR UPDATE', [thread_id]), async () => {
      post = env.core.messages.postMessage(ann, { thread_id, to: 'bob', body: 'in time' });
      await lockWaiters(env, 1);
      storedWhenPaused = change().then(messages);
      await lockWaiters(env, 2);
    });
    await post;
    expect(await storedWhenPaused).toBe(before + 1);
    await expectMootError(env.core.messages.postMessage(ann, { to: 'bob', body: 'late' }), 'agent_paused');
  });

  it('a new hop limit also reaches the thread of an alert', async () => {
    await whileLocked(env, (tx) => lockSender(tx, 'moot'), async () => {
      void env.core.notifier.notifyOwner('wake_failed', 'x');
      await lockWaiters(env, 1);
      await setting({ max_hops: 4 });
    });
    const latest = `SELECT max_hops AS n FROM threads WHERE created_by = 'moot'`;
    await expect.poll(() => env.t.db.query<{ n: number }>(latest).then((r) => r.rows.map((x) => x.n))).toEqual([4]);
  });

  it('pausing stops a member change that waits for the settings', async () => {
    const ann = await ctxFor(env, 'ann');
    const g = await env.core.messages.postMessage(ann, { thread_kind: 'group', to: ['bob'], body: 'hi' });
    let change!: Promise<unknown>;
    await whileLocked(env, (tx) => tx.query(`UPDATE agents SET paused_at = now() WHERE id = 'ann'`), async () => {
      change = env.core.messages.updateThreadMembers(ann, { thread_id: g.thread_id, add: ['cat'] });
      change.catch(() => {});
      await lockWaiters(env, 1);
    });
    await expectMootError(change, 'agent_paused');
    expect((await env.core.admin.getThread({}, g.thread_id)).thread.participants).not.toContain('cat');
  });
});

describe('wake timing', () => {
  it('keeps the routing saved while it waited', async () => {
    const url = 'https://example.com/hook';
    let timing!: Promise<unknown>;
    await whileLocked(env, (tx) => tx.query(`UPDATE agents SET wake_type = 'webhook', wake_url = $1, wake_secret_ref = 'env:HOOK' WHERE id = 'cat'`, [url]), async () => {
      timing = env.core.admin.setWake({}, 'cat', { debounce_s: 90, daily_cap: 7 });
      await lockWaiters(env, 1);
    });
    await timing;
    const r = await env.t.db.query('SELECT wake_type, wake_url, wake_secret_ref, wake_debounce_s, wake_daily_cap FROM agents WHERE id = $1', ['cat']);
    expect(r.rows).toEqual([{ wake_type: 'webhook', wake_url: url, wake_secret_ref: 'env:HOOK', wake_debounce_s: 90, wake_daily_cap: 7 }]);
  });
});
