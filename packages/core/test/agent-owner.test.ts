import type { AdminAgentView } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addAgent, ctxFor, expectMootError, lockWaiters, setup, whileLocked, type Env } from './helpers.js';

let env: Env;
const ctx = { ip: '192.0.2.10', actor: 'owner:password' };
const admin = () => env.core.admin;
const ownerOf = async (id: string): Promise<string | null> => (await admin().getAgent(ctx, id)).owner_id;

beforeAll(async () => {
  env = await setup('moot_core_agent_owner');
});
afterAll(async () => {
  await env.t.drop();
});

describe('the owner of an agent', () => {
  // One story: each test builds on the agents of the one before.
  it('is nobody while there is no human, then the only human by default', async () => {
    await addAgent(env, 'early');
    await addAgent(env, 'casey', 'human');
    await addAgent(env, 'grok');
    await addAgent(env, 'mailer', 'service');
    await addAgent(env, 'nobodys', 'agent', { owner_id: null });
    expect([await ownerOf('early'), await ownerOf('casey'), await ownerOf('grok'), await ownerOf('mailer'), await ownerOf('nobodys')]).toEqual([null, null, 'casey', 'casey', null]);
    expect((await env.core.agents.get('grok'))?.ownerId).toBe('casey');
  });

  it('with several humans is the one the owner posts as, or the one named', async () => {
    await addAgent(env, 'robin', 'human');
    await addAgent(env, 'unclear');
    expect(await ownerOf('unclear')).toBeNull();
    await env.core.settings.update(ctx, { owner_agent_id: 'casey' });
    await addAgent(env, 'mine');
    await addAgent(env, 'theirs', 'agent', { owner_id: 'robin' });
    expect([await ownerOf('mine'), await ownerOf('theirs')]).toEqual(['casey', 'robin']);
  });

  it('must be an active human, and a human or Moot itself has none', async () => {
    await addAgent(env, 'left', 'human');
    await admin().updateAgent(ctx, 'left', { status: 'disabled' });
    for (const owner_id of ['grok', 'moot', 'missing', 'left', '', 'x'.repeat(65), 5 as unknown as string]) {
      await expectMootError(admin().updateAgent(ctx, 'grok', { owner_id }), 'invalid_request');
      await expectMootError(addAgent(env, 'refused', 'agent', { owner_id }), 'invalid_request');
    }
    await expectMootError(admin().updateAgent(ctx, 'robin', { owner_id: 'casey' }), 'invalid_request');
    await expectMootError(addAgent(env, 'refused', 'human', { owner_id: 'casey' }), 'invalid_request');
    await expectMootError(admin().updateAgent(ctx, 'moot', { owner_id: 'casey' }), 'forbidden');
    expect(await ownerOf('grok')).toBe('casey');
  });

  it('is logged when it changes, and stays when it is disabled later', async () => {
    await admin().updateAgent(ctx, 'grok', { owner_id: 'robin' });
    await admin().updateAgent(ctx, 'robin', { status: 'disabled' });
    // Saving the same owner again is no change, so it is not refused.
    const same: AdminAgentView = await admin().updateAgent(ctx, 'grok', { owner_id: 'robin' });
    expect(same.owner_id).toBe('robin');
    const log = await env.core.settings.changes(ctx, { target: 'grok', target_type: 'agent' });
    expect(log.map((c) => [c.actor, c.field, c.old_value, c.new_value])).toEqual([['owner:password', 'owner_id', 'casey', 'robin']]);
  });

  it('is shown to agents with its name, also when it is disabled', async () => {
    const { agents } = await env.core.messages.listAgents(await ctxFor(env, 'mine'));
    const owner = (id: string): unknown => agents.find((a) => a.id === id)!.owner;
    expect(owner('mine')).toEqual({ id: 'casey', name: 'CASEY' });
    expect(owner('grok')).toEqual({ id: 'robin', name: 'ROBIN' });
    expect([owner('casey'), owner('moot'), owner('nobodys')]).toEqual([null, null, null]);
  });

  describe('when the human is disabled at the same moment', () => {
    /** Named, and by default: casey is the human the owner posts as. */
    const assignments = [
      ['named', () => admin().updateAgent(ctx, 'early', { owner_id: 'casey' })],
      ['default', () => admin().createAgent(ctx, { id: 'racer', display_name: 'Racer', provider: 'test', kind: 'agent' })]
    ] as const;
    const reset = async (): Promise<void> => {
      await admin().updateAgent(ctx, 'casey', { status: 'active' });
      await admin().updateAgent(ctx, 'early', { owner_id: null });
      await env.t.db.query(`DELETE FROM agents WHERE id = 'racer'`);
    };

    it.each(assignments)('a disable that came first is seen (%s)', async (how, assign) => {
      await reset();
      let done!: Promise<unknown>;
      await whileLocked(env, (tx) => tx.query(`UPDATE agents SET status = 'disabled' WHERE id = 'casey'`), async () => {
        done = assign().catch((e: unknown) => e);
        await lockWaiters(env, 1);
      });
      if (how === 'named') await expectMootError(done.then((e) => Promise.reject(e)), 'invalid_request');
      else expect(await done).toMatchObject({ id: 'racer', owner_id: null });
      expect(await ownerOf('early')).toBeNull();
    });

    it.each(assignments)('a disable that comes second waits, and the owner stays (%s)', async (how, assign) => {
      await reset();
      let done!: Promise<unknown[]>;
      // Stops the assignment at its write, after it chose the owner. Row locks can still be taken.
      await whileLocked(env, (tx) => tx.query('LOCK TABLE agents IN SHARE MODE'), async () => {
        const assigned = assign();
        await lockWaiters(env, 1);
        await expect(env.t.db.query(`SELECT 1 FROM agents WHERE id = 'casey' FOR NO KEY UPDATE NOWAIT`)).rejects.toThrow('could not obtain lock');
        done = Promise.all([assigned, admin().updateAgent(ctx, 'casey', { status: 'disabled' })]);
        await lockWaiters(env, 2);
      });
      await done;
      expect(await ownerOf(how === 'named' ? 'early' : 'racer')).toBe('casey');
      expect((await admin().getAgent(ctx, 'casey')).status).toBe('disabled');
    });
  });
});
