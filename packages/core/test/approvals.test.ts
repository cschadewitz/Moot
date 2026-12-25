import { LIMITS } from '@moot/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addAgent, count, ctxFor, expectMootError, lockWaiters, setup, whileLocked, type Env } from './helpers.js';

const OWNER = { actor: 'owner:github' };
const ACTION = 'Delete the backup "2025-01" from the storage bucket "old".';

let env: Env;
beforeAll(async () => {
  env = await setup('core_approvals');
  await addAgent(env, 'casey', 'human');
  await addAgent(env, 'mallory', 'human');
  await env.core.settings.update({}, { owner_agent_id: 'casey' });
  for (const id of ['asker', 'doer']) {
    await addAgent(env, id);
    await env.core.admin.updateAgent({}, id, { owner_id: 'casey', can_use_approvals: true });
  }
});
afterAll(async () => {
  await env.t.drop();
});
beforeEach(async () => {
  await env.t.db.query('DELETE FROM approvals');
});

const request = async (action = ACTION, extra: { message_id?: string } = {}, as = 'doer') =>
  env.core.approvals.requestApproval(await ctxFor(env, as), { action, ...extra });
const use = async (approval: string, as = 'doer') => env.core.approvals.useApproval(await ctxFor(env, as), { approval });
const approved = async () => {
  const { approval_id } = await request();
  return env.core.approvalAdmin.decide(OWNER, approval_id, 'approve');
};

describe('the whole flow', () => {
  it('carries an approval from the owner through the asking agent to the one that acts', async () => {
    const asker = await ctxFor(env, 'asker');
    const doer = await ctxFor(env, 'doer');
    const ask = await env.core.messages.postMessage(asker, { to: 'doer', body: 'Please delete the old backup' });
    const req = await request(ACTION, { message_id: ask.message_id });
    expect(req).toMatchObject({ status: 'pending', action: ACTION, owner: { id: 'casey' }, approve_url: `${env.config.publicBaseUrl}/admin/approvals/${req.approval_id}` });
    expect(await use(req.approval_id)).toMatchObject({ authorized: false, status: 'pending' });

    const seen = await env.core.approvalAdmin.get(OWNER, req.approval_id);
    expect(seen).toMatchObject({ action: ACTION, agent: { id: 'doer' }, asked_in: { from: { id: 'asker' }, thread_id: ask.thread_id }, token: null });

    const { token } = await env.core.approvalAdmin.decide(OWNER, req.approval_id, 'approve');
    // The signed approval passes through a normal message, secret scan included.
    await env.core.messages.postMessage(asker, { thread_id: ask.thread_id, to: 'doer', body: `Approved: ${token}` });
    const got = (await env.core.messages.readMessages(doer, { thread_id: ask.thread_id })).messages.at(-1)!;

    const r = await use(got.body.replace('Approved: ', ''));
    expect(r).toMatchObject({ authorized: true, status: 'used', action: ACTION, approved_by: { id: 'casey' } });
    expect(await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE action IN ('approvals.request', 'admin.approval.approve', 'approvals.use') AND target = $1 AND ok`, [req.approval_id])).toBe(3);
  });

  it('signs who may act, on what, who approved and until when', async () => {
    const a = await approved();
    const v = await env.core.signing.verify('moot-approval+jwt', a.token);
    expect(v).toMatchObject({ ok: true, claims: { iss: env.config.publicBaseUrl, sub: 'doer', jti: a.id, owner: 'casey' } });
    if (v.ok) expect(Number(v.claims.exp) - Number(v.claims.iat)).toBe(LIMITS.approvalTtlMs / 1000);
    expect(await env.core.signing.verify('moot-identity+jwt', a.token)).toMatchObject({ ok: false });
  });
});

describe('what does not work', () => {
  it('a forged, altered or foreign token', async () => {
    const a = await approved();
    const [h, p, s] = a.token!.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
    const altered = Buffer.from(JSON.stringify({ ...claims, exp: Number(claims.exp) + 9999 })).toString('base64url');
    await expectMootError(use(`${h}.${altered}.${s}`), 'invalid_request');
    await expectMootError(use('the owner said yes'), 'invalid_request');
    const { token } = await env.core.signing.sign('moot-identity+jwt', claims);
    await expectMootError(use(token), 'invalid_request');
    // Signed by Moot, but for another text than the one on record.
    const other = await env.core.signing.sign('moot-approval+jwt', { ...claims, action_sha256: '0'.repeat(64) });
    await expectMootError(use(other.token), 'not_found');
    expect(await use(a.token!)).toMatchObject({ authorized: true });
  });

  it('another agent using it, by token or id', async () => {
    const a = await approved();
    await expectMootError(use(a.token!, 'asker'), 'not_found');
    await expectMootError(use(a.id, 'asker'), 'not_found');
    expect(await use(a.id)).toMatchObject({ authorized: true });
  });

  it('a second use, also at the same moment', async () => {
    const a = await approved();
    const all = await Promise.all([use(a.token!), use(a.id), use(a.token!), use(a.id)]);
    expect(all.filter((r) => r.authorized)).toHaveLength(1);
    for (const r of all.filter((x) => !x.authorized)) {
      expect(r.status).toBe('used');
      expect(r).not.toHaveProperty('action');
    }
  });

  it('a denied, withdrawn or lapsed one', async () => {
    const denied = await request('one');
    expect((await env.core.approvalAdmin.decide(OWNER, denied.approval_id, 'deny')).token).toBeNull();
    expect(await use(denied.approval_id)).toMatchObject({ authorized: false, status: 'denied' });
    await expectMootError(env.core.approvalAdmin.decide(OWNER, denied.approval_id, 'approve'), 'conflict');

    const a = await approved();
    expect((await env.core.approvalAdmin.withdraw(OWNER, a.id)).token).toBeNull();
    expect(await use(a.token!)).toMatchObject({ authorized: false, status: 'withdrawn' });

    const b = await approved();
    await env.t.db.query(`UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = $1`, [b.id]);
    expect(await use(b.id)).toMatchObject({ authorized: false, status: 'expired' });
    await expectMootError(env.core.approvalAdmin.withdraw(OWNER, b.id), 'conflict');

    const late = await request('two');
    await env.t.db.query(`UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = $1`, [late.approval_id]);
    await expectMootError(env.core.approvalAdmin.decide(OWNER, late.approval_id, 'approve'), 'conflict');
  });

  it('withdrawing after use', async () => {
    const a = await approved();
    await use(a.id);
    await expectMootError(env.core.approvalAdmin.withdraw(OWNER, a.id), 'conflict');
  });

  it('a decision by anyone but the signed-in owner', async () => {
    const { approval_id } = await request();
    for (const ctx of [{}, { actor: 'admin-token' }, { actor: 'casey' }]) await expectMootError(env.core.approvalAdmin.decide(ctx, approval_id, 'approve'), 'forbidden');
    expect((await env.core.approvalAdmin.get({}, approval_id)).status).toBe('pending');
  });
});

describe('ownership', () => {
  const setOwner = (owner_id: string | null) => env.core.admin.updateAgent({}, 'doer', { owner_id });

  it('needs an active owner to ask', async () => {
    await setOwner(null);
    await expectMootError(request(), 'conflict');
    await setOwner('mallory');
    await env.core.admin.updateAgent({}, 'mallory', { status: 'disabled' });
    await expectMootError(request(), 'conflict');
    await env.core.admin.updateAgent({}, 'mallory', { status: 'active' });
    // Someone else's agent: the signed-in owner cannot decide for them.
    const theirs = await request();
    await expectMootError(env.core.approvalAdmin.decide(OWNER, theirs.approval_id, 'approve'), 'forbidden');
    await setOwner('casey');
    await expectMootError(env.core.approvalAdmin.decide(OWNER, theirs.approval_id, 'approve'), 'conflict');
  });

  it('voids requests and approvals for good when the owner changes, and takes a fresh request', async () => {
    const a = await approved();
    const pending = await request('other');
    await setOwner('mallory');
    expect(await use(a.token!)).toMatchObject({ authorized: false, status: 'void' });
    // Back with the owner who approved it: still void, by token and by id.
    await setOwner('casey');
    for (const x of [a.token!, a.id]) expect(await use(x)).toMatchObject({ authorized: false, status: 'void' });
    expect(await env.core.approvalAdmin.get(OWNER, a.id)).toMatchObject({ status: 'void', token: null });
    await expectMootError(env.core.approvalAdmin.decide(OWNER, pending.approval_id, 'approve'), 'conflict');
    expect(await env.core.approvalAdmin.list(OWNER, { open: true })).toEqual([]);

    const again = await request('other');
    expect(again.approval_id).not.toBe(pending.approval_id);
    await env.core.approvalAdmin.decide(OWNER, again.approval_id, 'approve');
    // Saving the same owner again is no change.
    await setOwner('casey');
    expect(await use(again.approval_id)).toMatchObject({ authorized: true });
  });

  it('waits for a change of the owner in progress, then goes by it', async () => {
    const a = await approved();
    const { approval_id } = await request('other');
    let results: Promise<unknown>[] = [];
    await whileLocked(env, (tx) => tx.query(`UPDATE agents SET status = 'disabled' WHERE id = 'casey'`), async () => {
      results = [use(a.id), expectMootError(env.core.approvalAdmin.decide(OWNER, approval_id, 'approve'), 'forbidden')];
      await lockWaiters(env, 2);
    });
    expect((await Promise.all(results))[0]).toMatchObject({ authorized: false });
    await env.core.admin.updateAgent({}, 'casey', { status: 'active' });
    expect((await env.core.approvalAdmin.get(OWNER, approval_id)).status).toBe('pending');
  });

  it('stops a paused agent', async () => {
    const a = await approved();
    await env.core.admin.updateAgent({}, 'doer', { paused: true });
    await expectMootError(use(a.id), 'agent_paused');
    await expectMootError(request('else'), 'agent_paused');
    await env.core.admin.updateAgent({}, 'doer', { paused: false });
    expect(await use(a.id)).toMatchObject({ authorized: true });
  });
});

describe('the switch', () => {
  it('is off for a new agent, and stops asking and using', async () => {
    await addAgent(env, 'fresh');
    await env.core.admin.updateAgent({}, 'fresh', { owner_id: 'casey' });
    await expectMootError(request(ACTION, {}, 'fresh'), 'forbidden');
    const a = await approved();
    expect((await env.core.admin.updateAgent({}, 'doer', { can_use_approvals: false })).can_use_approvals).toBe(false);
    await expectMootError(use(a.token!), 'forbidden');
    await env.core.admin.updateAgent({}, 'doer', { can_use_approvals: true });
    expect(await use(a.token!)).toMatchObject({ authorized: true });
    await expectMootError(env.core.admin.updateAgent({}, 'casey', { can_use_approvals: true }), 'invalid_request');
  });

  it('shows in the principal of a credential', async () => {
    const { token } = await env.core.admin.issueCredential({}, 'fresh', {});
    expect((await env.core.staticTokens.verify(token, {}))!.canUseApprovals).toBe(false);
    await env.core.admin.updateAgent({}, 'fresh', { can_use_approvals: true });
    expect((await env.core.staticTokens.verify(token, {}))!.canUseApprovals).toBe(true);
  });
});

describe('requests', () => {
  it('refuse text the owner could misread, and secrets', async () => {
    for (const c of ['\u202e', '\u200b', '\u2028', '\u0007', '\ue000', '\u3164', '\u2066']) await expectMootError(request(`Send 1${c}00 to Bob`), 'invalid_request');
    for (const a of ['', ' \n ', 'x'.repeat(LIMITS.maxApprovalActionChars + 1)]) await expectMootError(request(a), 'invalid_request');
    await expectMootError(request(`Use ghp_${'a'.repeat(36)}`), 'secret_detected');
    expect((await request('Línea 1\r\n\tdos, 日本語 👍')).action).toBe('Línea 1\n\tdos, 日本語 👍');
  });

  it('name only a message the agent received', async () => {
    const m = await env.core.messages.postMessage(await ctxFor(env, 'asker'), { to: 'casey', body: 'private' });
    await expectMootError(request(ACTION, { message_id: m.message_id }), 'invalid_request');
  });

  it('return the open request when asked again, and stop at the limit', async () => {
    const [a, b] = await Promise.all([request(), request()]);
    expect(b.approval_id).toBe(a.approval_id);
    for (let i = 1; i < LIMITS.maxOpenApprovals; i++) await request(`action ${i}`);
    await expectMootError(request('one more'), 'conflict');
    expect((await request()).approval_id).toBe(a.approval_id);
    expect(await env.core.approvalAdmin.list(OWNER, { open: true })).toHaveLength(LIMITS.maxOpenApprovals);
    expect(await env.core.approvalAdmin.list(OWNER, { open: false })).toHaveLength(0);
  });

  it('are deleted with the activity log', async () => {
    const { approval_id } = await request();
    await env.t.db.query(`UPDATE approvals SET created_at = now() - interval '181 days' WHERE id = $1`, [approval_id]);
    const { approval_id: kept } = await request('new');
    await env.core.admin.purge({});
    expect((await env.t.db.query<{ id: string }>('SELECT id FROM approvals')).rows.map((r) => r.id)).toEqual([kept]);
  });
});
