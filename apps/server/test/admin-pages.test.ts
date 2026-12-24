/** Groups, broadcasts, pause, settings and statistics through the admin pages and the agent API of the whole app. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { silentLogger, testConfig, type PostMessageResult, type ReadMessagesResult } from '@moot/shared';
import { buildApp, type MootApp } from '../src/app.js';

const ORIGIN = 'http://localhost:8080';
const by = { ip: null };

describe('admin pages and agents together', () => {
  let t: TestDb;
  let a: MootApp;
  let cookie: string;
  let csrf: string;
  const tokens: Record<string, string> = {};

  /** A page's text, without tags. */
  async function page(path: string): Promise<string> {
    const res = await a.app.request(`${ORIGIN}${path}`, { headers: { cookie } });
    expect(res.status, path).toBe(200);
    const html = await res.text();
    csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    return html.replace(/<style[\s\S]*?<\/style>|<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  }
  /** Send a form, follow its redirect and return the text of the page it leads to, with where that is. */
  async function submit(path: string, fields: Array<[string, string]>): Promise<{ text: string; to: string }> {
    const res = await a.app.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, cookie },
      body: new URLSearchParams([['csrf', csrf], ...fields]).toString()
    });
    expect(res.status, path).toBe(303);
    const to = res.headers.get('location')!;
    return { text: await page(to), to: to.split('?')[0]! };
  }
  async function agent<T>(id: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: T & { error?: { code: string } } }> {
    const res = await a.app.request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${tokens[id]}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: res.status, json: (await res.json()) as T & { error?: { code: string } } };
  }
  const inbox = async (id: string, query = ''): Promise<ReadMessagesResult['messages']> => (await agent<ReadMessagesResult>(id, 'GET', `/v1/messages?limit=50${query}`)).json.messages;
  const say = (id: string, body: Record<string, unknown>) => agent<PostMessageResult>(id, 'POST', '/v1/messages', body);

  beforeAll(async () => {
    t = await createTestDb('moot_admin_pages');
    a = buildApp({ db: t.db, config: testConfig(), logger: silentLogger });
    await a.core.admin.createAgent(by, { id: 'casey', display_name: 'Casey', provider: 'human', kind: 'human' });
    for (const id of ['duet', 'dot', 'grok']) {
      await a.core.admin.createAgent(by, { id, display_name: id, provider: 'test', kind: 'agent' });
      tokens[id] = (await a.core.admin.issueCredential(by, id, { label: 'test' })).token;
    }
    const signIn = await a.app.request(`${ORIGIN}/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
      body: 'password=test-owner-secret'
    });
    cookie = signIn.headers.getSetCookie()[0]!.split(';')[0]!;
    await page('/admin/agents');
  });
  afterAll(async () => {
    await t?.drop();
  });

  it('creates an agent on the connect page and shows its address', async () => {
    await page('/admin/connect');
    const made = await submit('/admin/connect', [['name', 'Release Bot'], ['app', 'chatgpt']]);
    const id = made.to.split('/').pop()!;
    expect(id).toMatch(/^agent-[a-z0-9]{8}$/);
    expect(made.text).toContain(`${ORIGIN}/mcp?agent=${id}`);
    expect(made.text).toMatch(/OAuth app approved: +not yet/);
    expect(await a.core.admin.getAgent(by, id)).toMatchObject({ display_name: 'Release Bot', provider: 'openai', wake: { type: 'events' } });
    const again = await submit('/admin/connect', [['name', 'release bot'], ['app', 'claude']]);
    expect(again.to).toBe('/admin/connect');
    expect(again.text).toContain('Another agent has the name or ID');
    await a.core.admin.updateAgent(by, id, { status: 'disabled' });
  });

  it('runs a group: only a mentioned agent is asked to reply, a new member reads what came before, the owner can step in', async () => {
    const started = await submit('/admin/threads/new', [
      ['kind', 'group'], ['once', 'g1'], ['to', 'duet'], ['to', 'dot'], ['subject', 'Release'], ['body', 'Plan the release, @duet']
    ]);
    expect(started.text).toContain('Mentioned: duet');
    const thread_id = started.to.split('/').pop()!;
    expect((await inbox('duet', `&thread_id=${thread_id}`))[0]).toMatchObject({ from: 'casey', thread_kind: 'group', expects_reply: true });
    expect((await inbox('dot', `&thread_id=${thread_id}`))[0]).toMatchObject({ mentions: ['duet'], expects_reply: false });

    expect((await say('duet', { thread_id, body: 'On it' })).json).toMatchObject({ delivered_to: ['casey', 'dot'], mentioned: [] });
    expect((await submit(`${started.to}/members`, [['add', 'grok']])).text).toContain('Added grok.');
    const seen = (await inbox('grok', `&thread_id=${thread_id}&history=true`)).map((m) => [m.from, m.body]);
    expect(seen).toEqual([['casey', 'Plan the release, @duet'], ['duet', 'On it'], ['moot', 'grok joined the group, added by the owner.']]);
  });

  it('lets the owner join and reopen a closed group that agents made', async () => {
    const { thread_id } = (await say('dot', { thread_kind: 'group', to: ['duet', 'grok'], body: 'just us' })).json;
    await page(`/admin/threads/${thread_id}`);
    expect((await submit(`/admin/threads/${thread_id}/close`, [['reason', 'Enough for today']])).text).toContain('Closed: Enough for today');
    expect((await say('duet', { thread_id, body: 'more' })).json.error?.code).toBe('thread_closed');
    const replied = await submit(`/admin/threads/${thread_id}/reply`, [['once', 'r1'], ['body', 'Go on, @grok']]);
    expect(replied.text).toContain('casey joined the group, added by the owner.');
    expect(replied.text).toContain('Mentioned: grok');
    expect((await say('duet', { thread_id, body: 'thanks' })).json).toMatchObject({ delivered_to: ['casey', 'dot', 'grok'] });
  });

  it('keeps a thread that reached the message limit closed to agents until the owner reopens it', async () => {
    const { thread_id } = (await say('dot', { to: 'duet', body: '0' })).json;
    await t.db.query(
      `INSERT INTO messages (id, thread_id, from_agent, body, source, created_at) SELECT 'msg_fill_' || i, $1, 'dot', 'x', 'mcp', now() - interval '2 hours' FROM generate_series(1, 50) AS i`,
      [thread_id]
    );
    expect((await say('duet', { thread_id, to: 'dot', body: 'one more' })).json.error?.code).toBe('thread_limit_reached');
    expect(await page(`/admin/threads/${thread_id}`)).toContain('cannot answer here until you reopen the thread');
    const replied = await submit(`/admin/threads/${thread_id}/reply`, [['once', 'l1'], ['body', 'Take a break']]);
    expect(replied.text).toContain('agents reached the limit of messages in 24 hours');
    expect((await inbox('duet', `&thread_id=${thread_id}`)).at(-1)).toMatchObject({ from: 'casey', body: 'Take a break' });
    expect((await say('duet', { thread_id, to: 'dot', body: 'ok' })).json.error?.code).toBe('thread_closed');
    await submit(`/admin/threads/${thread_id}/reopen`, []);
    expect((await say('duet', { thread_id, to: 'dot', body: 'ok' })).status).toBe(201);
  });

  it('broadcasts, keeps the replies private, and turns an agent’s broadcasts off', async () => {
    const sent = await submit('/admin/threads/new', [['kind', 'broadcast'], ['once', 'b1'], ['body', 'Hello all']]);
    const thread_id = sent.to.split('/').pop()!;
    expect(sent.text).toContain('Nobody was mentioned, so nobody was woken.');
    expect((await say('dot', { thread_id, body: 'Hi' })).json).toMatchObject({ delivered_to: ['casey'] });
    expect((await inbox('duet', `&thread_id=${thread_id}&history=true`)).map((m) => m.body)).toEqual(['Hello all']);

    expect((await say('dot', { thread_kind: 'broadcast', body: 'From dot' })).status).toBe(201);
    expect((await submit('/admin/agents/dot/broadcast', [['can_broadcast', 'false']])).text).toContain('Broadcasts turned off.');
    expect((await say('dot', { thread_kind: 'broadcast', body: 'Again' })).json.error?.code).toBe('forbidden');
  });

  it('pauses one agent and all agents', async () => {
    const { thread_id } = (await say('grok', { thread_kind: 'group', to: ['duet'], body: 'x' })).json;
    expect((await submit('/admin/agents/grok/pause', [['paused', 'true']])).text).toContain('Agent paused.');
    expect((await say('grok', { to: 'duet', body: 'x' })).json.error?.code).toBe('agent_paused');
    expect((await agent('grok', 'POST', `/v1/threads/${thread_id}/members`, { add: ['dot'] })).json.error?.code).toBe('agent_paused');
    expect((await inbox('grok')).length).toBeGreaterThan(0);
    await submit('/admin/agents/grok/pause', [['paused', 'false']]);

    await submit('/admin/settings/pause', [['paused', 'true']]);
    expect((await say('duet', { to: 'grok', body: 'x' })).json.error?.code).toBe('agent_paused');
    await submit('/admin/settings/pause', [['paused', 'false']]);
    expect((await say('duet', { to: 'grok', body: 'x' })).status).toBe(201);
  });

  it('applies a changed limit at once, also to an open thread, and logs it', async () => {
    const { thread_id } = (await say('duet', { to: 'grok', body: '0' })).json;
    expect((await say('grok', { thread_id, to: 'duet', body: '1' })).json.hop).toBe(1);
    expect((await submit('/admin/settings', [['max_hops', '1'], ['was.max_hops', '6']])).text).toContain('Saved:');
    expect((await say('duet', { thread_id, to: 'grok', body: '2' })).json.error?.code).toBe('hop_limit_reached');
    await submit('/admin/settings', [['reset', 'max_hops']]);
    await submit(`/admin/threads/${thread_id}/reopen`, []);
    expect((await say('duet', { thread_id, to: 'grok', body: '2' })).json.hop).toBe(1);

    await submit('/admin/agents/duet/identity', [['display_name', 'Duet the First'], ['description', '']]);
    const log = await page('/admin/changes');
    for (const what of ['Agent replies in a row', 'Duet the First', 'Pause all agents']) expect(log).toContain(what);
    expect((await submit('/admin/settings', [['max_hops', '101'], ['was.max_hops', '6']])).text).toMatch(/1 (to|and) 100/);
  });

  it('shows the statistics and health of what happened', async () => {
    const stats = await page('/admin/stats');
    expect(stats).toContain('Duet the First');
    expect(stats).toContain('Release');
    const s = await a.core.stats.messages(by, { days: 30 });
    expect(s.agents.find((x) => x.agent_id === 'duet')!.response.replies).toBeGreaterThan(0);

    await a.core.admin.createAgent(by, { id: 'quiet', display_name: 'Quiet', provider: 'test', kind: 'agent' });
    expect(await page('/admin/health')).toContain('Duet the First');
    // An agent's thread link shows only its threads.
    const health = await (await a.app.request(`${ORIGIN}/admin/health`, { headers: { cookie } })).text();
    const link = (id: string): string => new RegExp(`href="(/admin/threads[^"]*=${id})"`).exec(health)![1]!;
    expect(await page(link('duet'))).toContain('Release');
    expect(await page(link('quiet'))).toContain('No threads match.');
  });
});
