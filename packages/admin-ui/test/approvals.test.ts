import type { ApprovalView } from '@moot/shared';
import { MootError } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { ui } from './helpers.js';

const ID = 'apr_01JABCDEFGHJKMNPQRSTVWXYZ0';
const pending: ApprovalView = {
  id: ID,
  agent: { id: 'doer', name: 'Doer' },
  owner: { id: 'casey', name: 'Casey' },
  action: 'Delete <b>everything</b>\nin "old"',
  asked_in: { message_id: 'msg_1', thread_id: 'thr_1', from: { id: 'asker', name: 'Asker' } },
  status: 'pending',
  created_at: '2026-12-24T10:00:00.000Z',
  expires_at: '2026-12-27T10:00:00.000Z',
  decided_at: null,
  used_at: null,
  token: null
};
const approved: ApprovalView = { ...pending, status: 'approved', decided_at: '2026-12-24T11:00:00.000Z', token: 'aaa.bbb.ccc' };

describe('approval pages', () => {
  it('list what is open and what is finished', async () => {
    const h = ui({ approvals: { list: async (_c, q) => (q.open ? [pending] : [{ ...pending, id: 'apr_2', status: 'denied' }]) } });
    const page = await (await h.get('/admin/approvals')).text();
    expect(page).toContain(`href="/admin/approvals/${ID}"`);
    expect(page).toContain('Waiting for you');
    expect(page).toContain('Denied');
  });

  it('show the whole action, escaped, with who wrote it and who asked', async () => {
    const page = await (await ui({ approvals: { get: async () => pending } }).get(`/admin/approvals/${ID}`)).text();
    expect(page).toContain('Delete &lt;b&gt;everything&lt;/b&gt;\nin &quot;old&quot;');
    expect(page).toContain('Doer');
    expect(page).toContain('href="/admin/threads/thr_1"');
    expect(page).toContain('Approve once');
    expect(page).toContain('not that you were there in person');
    expect(page).toContain('This Moot has one admin sign-in.');
    expect(page).not.toContain('Pass it on');
  });

  it('offer the signed approval only while it can be used', async () => {
    const page = await (await ui({ approvals: { get: async () => approved } }).get(`/admin/approvals/${ID}`)).text();
    expect(page).toContain('aaa.bbb.ccc');
    expect(page).toContain('Withdraw approval');
    expect(page).not.toContain('Approve once');
    const used = await (await ui({ approvals: { get: async () => ({ ...approved, status: 'used' as const, token: null }) } }).get(`/admin/approvals/${ID}`)).text();
    expect(used).not.toContain('<button class="danger">');
  });

  it('decide as the signed-in owner, and only with the form token', async () => {
    const calls: unknown[] = [];
    const h = ui({ approvals: { decide: async (ctx, id, d) => (calls.push([ctx.actor, id, d]), approved), withdraw: async (ctx, id) => (calls.push([ctx.actor, id]), approved) } });
    expect((await h.post(`/admin/approvals/${ID}/approve`, { csrf: 'no' })).status).toBe(403);
    expect((await h.post(`/admin/approvals/${ID}/approve`, {}, { signedOut: true })).status).toBe(401);
    expect((await h.post(`/admin/approvals/${ID}/approve`, {}, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect(calls).toEqual([]);
    expect((await h.post(`/admin/approvals/${ID}/approve`)).headers.get('location')).toMatch(new RegExp(`^/admin/approvals/${ID}\\?ok=`));
    await h.post(`/admin/approvals/${ID}/deny`);
    await h.post(`/admin/approvals/${ID}/withdraw`);
    expect(calls).toEqual([['owner:password', ID, 'approve'], ['owner:password', ID, 'deny'], ['owner:password', ID]]);
  });

  it('send a signed-out owner to sign in and back, and show errors on the page', async () => {
    const out = await ui().get(`/admin/approvals/${ID}`, { signedOut: true });
    expect(out.headers.get('location')).toBe(`/admin/login?next=${encodeURIComponent(`/admin/approvals/${ID}`)}`);
    const h = ui({ approvals: { decide: async () => { throw new MootError('conflict', 'This request has lapsed.'); } } });
    expect((await h.post(`/admin/approvals/${ID}/approve`)).headers.get('location')).toBe(`/admin/approvals/${ID}?error=This+request+has+lapsed.`);
  });
});
