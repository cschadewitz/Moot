import type { MootErrorCode, PostMessageInput, PostMessageResult, RequestContext, SettingsService } from '@moot/shared';
import { defaultSettings } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postAsOwner, type OwnerPostDeps } from '../src/owner.js';
import { insertThread } from '../src/store.js';
import { addAgent, count, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
const ctx = { ip: '192.0.2.10', actor: 'owner:password' };

beforeAll(async () => {
  env = await setup('moot_core_owner');
  for (const id of ['duet', 'grok', 'gone']) await addAgent(env, id);
  await addAgent(env, 'casey', 'human');
});
afterAll(async () => {
  await env.t.drop();
});

function settingsWith(owner_agent_id: string | null): SettingsService {
  return { get: async () => ({ ...defaultSettings(env.config), owner_agent_id }) } as unknown as SettingsService;
}
/** Records the posts; `join` runs for real. */
function recording(owner: string | null = null): { deps: OwnerPostDeps; posts: Array<{ ctx: RequestContext; input: PostMessageInput }> } {
  const posts: Array<{ ctx: RequestContext; input: PostMessageInput }> = [];
  const postMessage = async (c: RequestContext, input: PostMessageInput): Promise<PostMessageResult> => {
    posts.push({ ctx: c, input });
    return { message_id: 'msg_x', thread_id: 'thr_x', seq: 1, hop: 0, delivered_to: [], thread_kind: 'group', mentioned: [] };
  };
  return {
    posts,
    deps: {
      db: env.t.db,
      messages: {
        postMessage,
        postJoining: async (c, input, join) => {
          await env.t.db.transaction(join);
          return postMessage(c, input);
        }
      },
      settings: settingsWith(owner),
      joinedGroup: async () => {}
    }
  };
}
const inThread = (thread: string, agent: string): Promise<number> =>
  count(env, 'SELECT count(*)::int AS n FROM thread_participants WHERE thread_id = $1 AND agent_id = $2', [thread, agent]);

describe('postAsOwner', () => {
  it('starts a direct thread as the only human, once per idempotency key', async () => {
    const input = { to: ['duet'], subject: 'Hello', body: 'hi', idempotency_key: 'k1' };
    const a = await env.core.admin.postAsOwner(ctx, input);
    const b = await env.core.admin.postAsOwner(ctx, input);
    expect(a).toMatchObject({ hop: 0, delivered_to: ['duet'], thread_kind: 'direct' });
    expect(b.message_id).toBe(a.message_id);
    const d = await env.core.admin.getThread(ctx, a.thread_id);
    expect(d.thread).toMatchObject({ subject: 'Hello', created_by: 'casey', message_count: 1 });
    expect(d.messages[0]).toMatchObject({ from: 'casey', source: 'human' });
    expect((await env.core.admin.listAudit(ctx, { action: 'messages.post' }))[0]).toMatchObject({ agent_id: 'casey', channel: 'admin', ok: true });
  });

  it('joins a direct thread, reaches everyone active in it and reopens it', async () => {
    const duet = await ctxFor(env, 'duet');
    const p = await env.core.messages.postMessage(duet, { to: ['grok', 'gone'], body: 'x' });
    await env.core.admin.updateAgent(ctx, 'gone', { status: 'disabled' });
    await env.core.admin.setThreadStatus(ctx, p.thread_id, 'closed', 'enough');
    expect(await env.core.admin.getThread(ctx, p.thread_id)).toMatchObject({ closed_reason: 'enough', thread: { status: 'closed' } });

    await expectMootError(env.core.admin.postAsOwner(ctx, { thread_id: p.thread_id, body: ' \n' }), 'invalid_request');
    expect(await inThread(p.thread_id, 'casey')).toBe(0);

    const r = await env.core.admin.postAsOwner(ctx, { thread_id: p.thread_id, body: 'carry on' });
    expect(r).toMatchObject({ thread_id: p.thread_id, hop: 0 });
    expect([...r.delivered_to].sort()).toEqual(['duet', 'grok']);
    expect(await inThread(p.thread_id, 'casey')).toBe(1);
    expect(await env.core.admin.getThread(ctx, p.thread_id)).toMatchObject({ closed_reason: null, thread: { status: 'open' } });
    // `to` narrows a direct reply.
    expect((await env.core.admin.postAsOwner(ctx, { thread_id: p.thread_id, to: ['grok'], body: 'you' })).delivered_to).toEqual(['grok']);
  });

  it('goes through the normal rules', async () => {
    await expectMootError(env.core.admin.postAsOwner(ctx, { to: ['nobody'], body: 'x' }), 'unknown_agent');
    await expectMootError(env.core.admin.postAsOwner(ctx, { to: ['duet'], body: 'x'.repeat(20_000) }), 'too_large');
    await expectMootError(env.core.admin.postAsOwner(ctx, { thread_id: 'thr_nope', body: 'x' }), 'not_found');
  });

  it('says so when nobody else in a direct thread can receive', async () => {
    const id = await insertThread(env.t.db, { subject: 'notice', createdBy: 'moot', maxHops: 6, participants: ['moot', 'casey'] });
    const e = await expectMootError(env.core.admin.postAsOwner(ctx, { thread_id: id, body: 'x' }), 'invalid_request');
    expect(e.message).toMatch(/Nobody else/);
  });

  it('joins a group with the usual note, and only when not a member', async () => {
    const id = await insertThread(env.t.db, { kind: 'group', subject: null, createdBy: 'duet', maxHops: 6, participants: ['duet', 'grok'] });
    const first = { thread_id: id, body: 'hello @grok', idempotency_key: 'join-1' };
    expect(await env.core.admin.postAsOwner(ctx, first)).toMatchObject({ delivered_to: ['duet', 'grok'], mentioned: ['grok'] });
    await env.core.admin.postAsOwner(ctx, { thread_id: id, body: 'again' });
    const bodies = async (): Promise<Array<string | null>> => (await env.core.admin.getThread(ctx, id)).messages.map((m) => m.body);
    const all = ['casey joined the group, added by the owner.', 'hello @grok', 'again'];
    expect(await bodies()).toEqual(all);
    expect((await env.core.admin.listAudit(ctx, { action: 'threads.members' })).filter((a) => a.target === id)).toHaveLength(1);

    // Retrying a post that got through does not bring back an owner who has left since.
    await env.core.admin.updateThreadMembers(ctx, { thread_id: id, remove: ['casey'] });
    await env.core.admin.postAsOwner(ctx, first);
    expect(await inThread(id, 'casey')).toBe(0);
    expect(await bodies()).toEqual(all);
  });

  it('joins nothing when the post is refused', async () => {
    for (const kind of ['direct', 'group', 'broadcast'] as const) {
      const id = await insertThread(env.t.db, { kind, subject: null, createdBy: 'duet', maxHops: 6, participants: ['duet', 'grok'] });
      const refused: Array<[string, MootErrorCode]> = [[' ', 'invalid_request'], ['x'.repeat(20_000), 'too_large'], [`key AKIA${'A'.repeat(16)}`, 'secret_detected']];
      for (const [body, code] of refused) await expectMootError(env.core.admin.postAsOwner(ctx, { thread_id: id, body }), code);
      // Refused inside the transaction, after joining.
      await expectMootError(env.core.admin.postAsOwner(ctx, { thread_id: id, body: 'x', to: ['gone'] }), kind === 'group' ? 'invalid_request' : 'unknown_agent');
      expect(await inThread(id, 'casey')).toBe(0);
      expect((await env.core.admin.getThread(ctx, id)).messages).toEqual([]);
      expect((await env.core.admin.listAudit(ctx, { action: 'threads.members' })).filter((a) => a.target === id)).toEqual([]);
    }
  });

  it('joins a broadcast without a note', async () => {
    const id = await insertThread(env.t.db, { kind: 'broadcast', subject: null, createdBy: 'duet', maxHops: 6, participants: ['duet', 'grok'] });
    const r = recording();
    await postAsOwner(r.deps, ctx, { thread_id: id, body: 'thanks' });
    expect(r.posts[0]!.input).toEqual({ thread_id: id, body: 'thanks' });
    expect(await inThread(id, 'casey')).toBe(1);
  });

  it('passes the kind of a new thread on', async () => {
    const r = recording();
    await postAsOwner(r.deps, ctx, { thread_kind: 'group', to: ['duet', 'grok'], subject: 'S', body: 'b', idempotency_key: 'k' });
    expect(r.posts[0]!.input).toEqual({ thread_kind: 'group', to: ['duet', 'grok'], subject: 'S', body: 'b', idempotency_key: 'k' });
  });

  it('needs one human to post as: the setting, or the only one', async () => {
    const post = { to: ['duet'], body: 'x' };
    for (const bad of ['duet', 'nobody']) {
      const r = recording(bad);
      expect((await expectMootError(postAsOwner(r.deps, ctx, post), 'invalid_request')).message).toContain('Settings');
      expect(r.posts).toEqual([]);
    }
    await addAgent(env, 'robin', 'human');
    expect((await expectMootError(env.core.admin.postAsOwner(ctx, post), 'invalid_request')).message).toContain('Settings');
    const chosen = recording('robin');
    await postAsOwner(chosen.deps, ctx, post);
    expect(chosen.posts[0]!.ctx.principal.agentId).toBe('robin');
    for (const id of ['robin', 'casey']) await env.core.admin.updateAgent(ctx, id, { status: 'disabled' });
    expect((await expectMootError(env.core.admin.postAsOwner(ctx, post), 'invalid_request')).message).toContain('no active human');
  });
});

describe('listThreads', () => {
  it('filters by status, kind and agent, and pages without gaps', async () => {
    await env.t.db.query('DELETE FROM threads');
    const mk = (kind: 'direct' | 'group' | 'broadcast', participants: string[]): Promise<string> =>
      insertThread(env.t.db, { kind, subject: kind, createdBy: 'duet', maxHops: 6, participants });
    const direct = await mk('direct', ['duet', 'grok']);
    const group = await mk('group', ['duet', 'grok']);
    const broadcast = await mk('broadcast', ['duet']);
    await env.core.admin.setThreadStatus(ctx, group, 'closed');
    const ids = async (q: object): Promise<string[]> => (await env.core.admin.listThreads(ctx, q)).threads.map((t) => t.id);

    expect(await ids({})).toEqual([broadcast, group, direct]);
    expect(await ids({ status: 'closed' })).toEqual([group]);
    expect(await ids({ kind: 'broadcast' })).toEqual([broadcast]);
    expect(await ids({ agent_id: 'grok' })).toEqual([group, direct]);
    expect(await ids({ agent_id: 'grok', status: 'open' })).toEqual([direct]);
    expect(await ids({ agent_id: 'nobody' })).toEqual([]);

    const one = await env.core.admin.listThreads(ctx, { limit: 2 });
    expect(one.threads).toHaveLength(2);
    const two = await env.core.admin.listThreads(ctx, { limit: 2, before: one.next_cursor! });
    expect([two.threads.map((t) => t.id), two.next_cursor]).toEqual([[direct], null]);
  });

  it('refuses filters it does not know', async () => {
    for (const q of [{ status: 'x' }, { kind: 'x' }, { before: 'x' }, { limit: 'x' }]) {
      await expectMootError(env.core.admin.listThreads(ctx, q as never), 'invalid_request');
    }
  });
});
