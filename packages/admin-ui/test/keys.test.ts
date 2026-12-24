import { MootError, type AdminAgentView } from '@moot/shared';
import { describe, expect, it, vi } from 'vitest';
import { ui } from './helpers.js';

const agent = (id: string, over: Partial<AdminAgentView> = {}): AdminAgentView => ({ id, display_name: `<${id}>`, status: 'active', kind: 'agent', ...over }) as AdminAgentView;
const at = '2026-12-24T10:00:00.000Z';

const app = () => {
  const keys = {
    listSigningKeys: vi.fn(async () => [
      { kid: 'kid-now', status: 'active' as const, created_at: at, retired_at: null, revoked_at: null },
      { kid: 'kid-bad', status: 'revoked' as const, created_at: at, retired_at: null, revoked_at: at }
    ]),
    listAgentKeys: vi.fn(async () => [{ kid: 'kid-amy', agent_id: 'amy', label: '<b>laptop</b>', created_at: at, revoked_at: null }]),
    rotateSigningKey: vi.fn(async () => ({}) as never),
    revokeSigningKey: vi.fn(async () => ({}) as never),
    addAgentKey: vi.fn(async (_ctx: unknown, id: string) => ({ agent_id: id }) as never),
    revokeAgentKey: vi.fn(async () => ({ agent_id: 'amy' }) as never)
  };
  return { keys, ...ui({ keys, core: { listAgents: async () => [agent('amy'), agent('moot'), agent('off', { status: 'disabled' })] } }) };
};

describe('keys page', () => {
  it('shows both kinds of keys, escaped, and offers no action on a revoked one', async () => {
    const res = await app().get('/admin/keys?agent=amy');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('kid-now');
    expect(text).toContain('Revoke key kid-now');
    expect(text).not.toContain('Revoke key kid-bad');
    expect(text).toContain('&lt;b&gt;laptop&lt;/b&gt;');
    expect(text).toContain('<option value="amy" selected>');
    expect(text).not.toContain('<option value="moot"');
    expect(text).not.toContain('<option value="off"');
  });

  it('rotates, adds and revokes, and revokes nothing without the ticked box', async () => {
    const a = app();
    await a.post('/admin/keys/signing/rotate');
    expect(a.keys.rotateSigningKey).toHaveBeenCalledOnce();
    await a.post('/admin/keys/agent/add', { agent: 'amy', registration: 'a.b.c', label: '' });
    expect(a.keys.addAgentKey).toHaveBeenCalledWith(expect.anything(), 'amy', { registration: 'a.b.c', label: null });
    for (const [path, fn] of [['signing', a.keys.revokeSigningKey], ['agent', a.keys.revokeAgentKey]] as const) {
      const no = await a.post(`/admin/keys/${path}/revoke`, { kid: 'k' });
      expect(no.headers.get('location')).toMatch(/^\/admin\/keys\?error=/);
      expect(fn).not.toHaveBeenCalled();
      const yes = await a.post(`/admin/keys/${path}/revoke`, { kid: 'k', confirm: 'yes' });
      expect(yes.headers.get('location')).toMatch(/^\/admin\/keys\?ok=/);
      expect(fn).toHaveBeenCalledWith(expect.anything(), 'k');
    }
  });

  it('shows what is wrong with a registration, and needs the sign-in and the form token', async () => {
    const a = app();
    a.keys.addAgentKey.mockRejectedValueOnce(new MootError('invalid_request', 'made for a different agent'));
    const r = await a.post('/admin/keys/agent/add', { agent: 'amy', registration: 'x' });
    expect(decodeURIComponent(r.headers.get('location')!.replace(/\+/g, ' '))).toContain('made for a different agent');
    expect((await a.post('/admin/keys/signing/rotate', { csrf: 'wrong' })).status).toBe(403);
    expect((await a.post('/admin/keys/signing/rotate', {}, { signedOut: true })).status).toBe(401);
    expect((await a.get('/admin/keys', { signedOut: true })).status).toBe(303);
    expect(a.keys.rotateSigningKey).not.toHaveBeenCalled();
  });
});
