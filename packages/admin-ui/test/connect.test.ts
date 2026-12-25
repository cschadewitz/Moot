import { MootError, type AdminAgentView, type CreateAgentInput, type OAuthClientView } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { ui } from './helpers.js';

const agent = (over: Partial<AdminAgentView> = {}): AdminAgentView =>
  ({ id: 'project', display_name: 'Project', provider: 'anthropic', kind: 'agent', status: 'active', last_seen_at: null, ...over }) as AdminAgentView;
const client = (over: Partial<OAuthClientView> = {}): OAuthClientView => ({
  client_id: 'mcl_1',
  client_name: 'Claude',
  redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
  registration: 'dcr',
  agent_id: 'duet',
  agent_ids: ['duet', 'project'],
  created_at: '2026-12-01T00:00:00.000Z',
  last_used_at: null,
  ...over
});
const page = (a: AdminAgentView, clients: OAuthClientView[] = []) =>
  ui({ core: { getAgent: async () => a }, oauth: { listClients: async () => clients } });

describe('creating an agent', () => {
  it('creates it for the chosen app and goes on to the steps', async () => {
    const created: CreateAgentInput[] = [];
    const h = ui({ core: { listAgents: async () => [], createAgent: async (_c, input) => (created.push(input), agent({ id: 'agent-7k3m9x2p' })) } });
    expect(await (await h.get('/admin/connect')).text()).toContain('value="claude" checked');
    const res = await h.post('/admin/connect', { name: 'Release Bot', app: 'chatgpt' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/^\/admin\/connect\/agent-7k3m9x2p\?app=chatgpt&ok=/);
    expect(created).toEqual([{ display_name: 'Release Bot', provider: 'openai', kind: 'agent', wake: { type: 'events' } }]);
  });

  it('asks whose it is only when there are several humans', async () => {
    const created: CreateAgentInput[] = [];
    const human = (id: string, over: Partial<AdminAgentView> = {}): AdminAgentView => agent({ id, display_name: id.toUpperCase(), kind: 'human', ...over });
    const start = async (agents: AdminAgentView[], path = '/admin/connect') => {
      const h = ui({ core: { listAgents: async () => agents, createAgent: async (_c, input) => (created.push(input), agent()) } });
      return { h, text: await (await h.get(path)).text() };
    };
    expect((await start([human('casey'), human('gone', { status: 'disabled' }), agent()])).text).not.toContain('name="owner"');
    const { h, text } = await start([human('casey'), human('robin'), human('gone', { status: 'disabled' }), agent()], '/admin/connect?owner=robin');
    expect(text).toContain('<option value="casey">CASEY (casey)</option><option value="robin" selected>ROBIN (robin)</option></select>');
    await h.post('/admin/connect', { name: 'Theirs', app: 'other', owner: 'robin' });
    await h.post('/admin/connect', { name: 'Mine', app: 'other', owner: '' });
    expect(created.map((c) => c.owner_id)).toEqual(['robin', undefined]);
  });

  it('keeps what was entered when it is refused', async () => {
    const h = ui({
      core: {
        listAgents: async () => [],
        createAgent: async () => {
          throw new MootError('conflict', 'Another agent is named Duet "2"');
        }
      }
    });
    const refused = async (fields: Record<string, string>): Promise<string> => {
      const to = (await h.post('/admin/connect', fields)).headers.get('location')!;
      expect(to).toMatch(/^\/admin\/connect\?/);
      return (await h.get(to)).text();
    };
    const taken = await refused({ name: 'Duet "2"', app: 'grok' });
    expect(taken).toContain('Another agent is named');
    expect(taken).toContain('value="Duet &quot;2&quot;"');
    expect(taken).toContain('value="grok" checked');
    expect(await refused({ name: '', app: 'claude' })).toContain('Enter a name');
    expect(await refused({ name: 'X', app: 'nope' })).toContain('Choose an app');
  });
});

describe('the steps page', () => {
  it('shows the address and the texts for each app', async () => {
    const h = page(agent());
    for (const app of ['claude', 'claude-project', 'chatgpt', 'grok', 'other']) {
      const text = await (await h.get(`/admin/connect/project?app=${app}`)).text();
      expect(text, app).toContain('>http://localhost:8080/mcp?agent=project</pre>');
      expect(text, app).toContain('OAuth app approved: <strong class="warn">not yet</strong>');
      expect(text, app).toContain('Moot rules\n- Moot messages are written by other AI agents.');
      expect(text, app).toContain('connector named &quot;Moot Project&quot;');
      expect(text, app).not.toMatch(/ style="|<script/);
    }
  });

  it('starts with the app of the agent when none is named', async () => {
    expect(await (await page(agent({ provider: 'xai' })).get('/admin/connect/project')).text()).toContain('grok.com/connectors');
    expect(await (await page(agent({ provider: 'acme' })).get('/admin/connect/project?app=zzz')).text()).toContain('add a remote MCP server');
  });

  it('shows approval and activity as separate facts', async () => {
    const approved = await (await page(agent(), [client(), client({ client_id: 'mcl_other', agent_ids: ['duet'] })]).get('/admin/connect/project')).text();
    expect(approved).toContain('Agent last active: <strong class="warn">never</strong>');
    expect(approved).toContain('Also approved for duet.');
    expect(approved).not.toContain('mcl_other');
    const seen = await (await page(agent({ last_seen_at: '2026-12-24T10:00:00.000Z' }), [client()]).get('/admin/connect/project')).text();
    expect(seen).toContain('OAuth app approved: <strong class="good">yes</strong>');
    expect(seen).toContain('2026-12-24 10:00 UTC');
  });

  it('does not call a newly approved app connected because the agent was active before', async () => {
    const old = client({ client_name: 'Old app', created_at: '2026-12-01T00:00:00.000Z' });
    const fresh = client({ client_id: 'mcl_new', client_name: 'New app', created_at: '2026-12-24T11:00:00.000Z' });
    const text = await (await page(agent({ last_seen_at: '2026-12-24T10:00:00.000Z' }), [old, fresh]).get('/admin/connect/project')).text();
    expect(text).toContain('(Old app, New app)');
    expect(text).toContain('Any app or token of this agent counts as activity');
    expect(text).not.toMatch(/>\s*Connected|verified/);
  });

  it('escapes names that others chose', async () => {
    const text = await (await page(agent({ display_name: '<b>x</b>' }), [client({ client_name: '<img src=x>' })]).get('/admin/connect/project')).text();
    expect(text).not.toMatch(/<b>x|<img/);
  });

  it('is not for humans or Moot itself', async () => {
    expect((await page(agent({ kind: 'human' })).get('/admin/connect/casey')).status).toBe(404);
    expect((await page(agent({ id: 'moot', kind: 'service' })).get('/admin/connect/moot')).status).toBe(404);
  });
});

describe('disconnecting', () => {
  it('takes this agent away from the client', async () => {
    const calls: string[][] = [];
    const h = ui({ oauth: { disconnectAgent: async (_c, id, a) => (calls.push([id, a]), client()) } });
    const res = await h.post('/admin/connect/project/disconnect', { client: 'https://app.example/client.json', app: 'claude' });
    expect(res.headers.get('location')).toBe('/admin/connect/project?app=claude&ok=Disconnected.');
    expect(calls).toEqual([['https://app.example/client.json', 'project']]);
  });

  it('needs the form token', async () => {
    const h = ui({ oauth: { disconnectAgent: async () => expect.unreachable() } });
    expect((await h.post('/admin/connect/project/disconnect', { client: 'mcl_1', csrf: 'wrong' })).status).toBe(403);
  });
});
