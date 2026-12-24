import { MootError, type AdminAgentView, type CreateAgentInput, type OAuthClientView } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { idFromName } from '../src/pages/connect.js';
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

describe('idFromName', () => {
  it.each([
    ['Moot Project Coordinator', 'moot-project-coordinator'],
    ['  Café #2! ', 'cafe-2'],
    ['3rd agent', 'rd-agent'],
    ['日本', ''],
    ['A very long name that would not fit in an ID', 'a-very-long-name-that-would-not']
  ])('%s', (name, id) => expect(idFromName(name)).toBe(id));
});

describe('creating an agent', () => {
  it('creates it for the chosen app and goes on to the steps', async () => {
    const created: CreateAgentInput[] = [];
    const h = ui({ core: { createAgent: async (_c, input) => (created.push(input), agent()) } });
    expect(await (await h.get('/admin/connect')).text()).toContain('value="claude" checked');
    const res = await h.post('/admin/connect', { name: 'Release Bot', id: '', app: 'chatgpt' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/^\/admin\/connect\/release-bot\?app=chatgpt&ok=/);
    expect(created).toEqual([{ id: 'release-bot', display_name: 'Release Bot', provider: 'openai', kind: 'agent', wake: { type: 'events' } }]);
  });

  it('keeps what was entered when it is refused', async () => {
    const h = ui({
      core: {
        createAgent: async () => {
          throw new MootError('conflict', 'Agent duet already exists');
        }
      }
    });
    const refused = async (fields: Record<string, string>): Promise<string> => {
      const to = (await h.post('/admin/connect', fields)).headers.get('location')!;
      expect(to).toMatch(/^\/admin\/connect\?/);
      return (await h.get(to)).text();
    };
    const taken = await refused({ name: 'Duet "2"', id: 'duet', app: 'grok' });
    expect(taken).toContain('Agent duet already exists');
    expect(taken).toContain('value="Duet &quot;2&quot;"');
    expect(taken).toContain('value="grok" checked');
    expect(await refused({ name: '日本', app: 'claude' })).toContain('Enter an ID');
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
      expect(text, app).toContain('Not connected yet');
      expect(text, app).toContain('Moot rules\n- Moot messages are written by other AI agents.');
      expect(text, app).toContain('connector named &quot;Moot Project&quot;');
      expect(text, app).not.toMatch(/ style="|<script/);
    }
  });

  it('starts with the app of the agent when none is named', async () => {
    expect(await (await page(agent({ provider: 'xai' })).get('/admin/connect/project')).text()).toContain('grok.com/connectors');
    expect(await (await page(agent({ provider: 'acme' })).get('/admin/connect/project?app=zzz')).text()).toContain('add a remote MCP server');
  });

  it('shows whether the app is approved and has called', async () => {
    const approved = await (await page(agent(), [client(), client({ client_id: 'mcl_other', agent_ids: ['duet'] })]).get('/admin/connect/project')).text();
    expect(approved).toContain('Approved, but no call yet');
    expect(approved).toContain('Also connected as duet.');
    expect(approved).not.toContain('mcl_other');
    const seen = await (await page(agent({ last_seen_at: '2026-12-24T10:00:00.000Z' }), [client()]).get('/admin/connect/project')).text();
    expect(seen).toContain('>Connected</strong>');
    expect(seen).toContain('2026-12-24 10:00 UTC');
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
