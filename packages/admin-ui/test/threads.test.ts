import { defaultSettings, MootError, testConfig, type AdminAgentView, type AdminThreadDetail, type CoreAdmin, type MootSettings, type OwnerPostInput, type PostMessageResult, type ThreadView } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { MENTIONS_JS } from '../src/mentions-script.js';
import { messageText } from '../src/pages/threads/detail.js';
import { ui } from './helpers.js';

const AT = '2026-01-02T03:04:05.000Z';

function agent(id: string, over: Partial<AdminAgentView> = {}): AdminAgentView {
  return {
    id,
    display_name: id.toUpperCase(),
    provider: 'test',
    kind: 'agent',
    description: null,
    can_write: true,
    can_broadcast: true,
    can_use_approvals: false,
    status: 'active',
    paused_at: null,
    wake: { type: 'poll', url: null, has_secret: false, secret_ref: null, debounce_s: 0, daily_cap: null, skip_intents: [] },
    limits: { posts_per_hour: 20, max_body_bytes: 16384, max_recipients: 10 },
    last_seen_at: null,
    created_at: AT,
    updated_at: AT,
    ...over
  };
}
const AGENTS = [agent('casey', { kind: 'human' }), agent('duet'), agent('grok'), agent('moot', { kind: 'service' }), agent('off', { status: 'disabled' })];

function thread(over: Partial<ThreadView> = {}): ThreadView {
  return { id: 'thr_1', kind: 'direct', subject: 'Plan', participants: ['duet', 'grok'], status: 'open', created_by: 'duet', created_at: AT, last_message_at: AT, message_count: 1, unread_count: 0, max_hops: 6, ...over };
}
type Msg = AdminThreadDetail['messages'][number];
function msg(n: number, over: Partial<Msg> = {}): Msg {
  return {
    id: `msg_${n}`,
    seq: n,
    thread_id: 'thr_1',
    from: 'duet',
    to: ['grok'],
    body: `text ${n}`,
    hop: 1,
    created_at: AT,
    source: 'mcp',
    untrusted: true,
    thread_kind: 'direct',
    mentions: [],
    mention_names: [],
    signed_by: 'moot',
    expects_reply: true,
    recipients: [{ agent_id: 'grok', delivered_at: AT, acked_at: null, woken_at: AT, expects_reply: true }],
    ...over
  };
}

function setup(o: { detail?: Partial<AdminThreadDetail>; agents?: AdminAgentView[]; settings?: Partial<MootSettings>; core?: Partial<CoreAdmin> } = {}) {
  const posts: OwnerPostInput[] = [];
  const app = ui({
    settings: { get: async () => ({ ...defaultSettings(testConfig()), ...o.settings }) },
    core: {
      listAgents: async () => o.agents ?? AGENTS,
      getThread: async () => ({ thread: thread(), messages: [msg(1)], ...o.detail }),
      postAsOwner: async (_c, input): Promise<PostMessageResult> => {
        posts.push(input);
        return { message_id: 'msg_9', thread_id: 'thr_1', seq: 9, hop: 0, delivered_to: ['duet', 'grok'], thread_kind: input.thread_kind ?? 'direct', mentioned: [] };
      },
      ...o.core
    }
  });
  const page = async (path: string): Promise<string> => (await app.get(path)).text();
  return { ...app, posts, page };
}
/** The page as text, for sentences that contain markup. */
const plain = (s: string): string => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
const notice = (r: Response, kind = 'ok'): string | null => new URL(r.headers.get('location')!, 'http://x').searchParams.get(kind);

describe('thread list', () => {
  it('passes filters on and keeps them in the paging links', async () => {
    const seen: unknown[] = [];
    const { page } = setup({
      core: {
        listThreads: async (_c, q) => {
          seen.push(q);
          return { threads: [thread({ subject: '<b>x</b>', status: 'closed' })], next_cursor: 'abc' };
        }
      }
    });
    const text = await page('/admin/threads?status=closed&kind=group&agent=grok&before=cur');
    expect(seen).toEqual([{ status: 'closed', kind: 'group', agent_id: 'grok', before: 'cur' }]);
    expect(text).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(text).toContain('href="/admin/threads?status=closed&amp;kind=group&amp;agent=grok&amp;before=abc"');
    expect(text).toContain('<option value="grok" selected>');
    await page('/admin/threads?status=&kind=nonsense');
    expect(seen[1]).toEqual({});
  });
});

describe('thread page', () => {
  it('shows messages as plain text, with who read them', async () => {
    const { page } = setup({ detail: { messages: [msg(1, { body: ' <script>x</script>\nhttps://evil.example' }), msg(2, { from: 'grok', in_reply_to: 'msg_1', body: '', hop: 2, intent: 'reply' })] } });
    const text = await page('/admin/threads/thr_1');
    expect(text).toContain('<div class="threads-text" dir="auto"> &lt;script&gt;x&lt;/script&gt;\nhttps://evil.example</div>');
    expect(text).not.toContain('href="https://evil');
    expect(text).toContain('To GROK (grok): woken, read, not acked');
    expect(text).toContain('Text removed');
    expect(text).toContain('<a href="#m-1">Replies to #1</a>');
    expect(text).toContain('Reply chain: 2 of 6');
  });

  it('marks a mention by name, but not part of a longer name', () => {
    expect(messageText('@Release Bot go. @Grok Two, @grok', ['agent-1', 'release bot', 'grok'], ['Grok Two']).text).toBe(
      '<mark>@Release Bot</mark> go. @Grok Two, <mark>@grok</mark>'
    );
  });

  it('still shows who was mentioned after an agent gets a longer name that fits the text', async () => {
    const old = msg(1, { body: '@Release Bot can wait', mentions: ['agent-1'], mention_names: ['Release'] });
    const agents = [...AGENTS, agent('agent-1', { display_name: 'Renamed' }), agent('agent-2', { display_name: 'Release Bot' })];
    const text = await setup({ agents, detail: { thread: thread({ kind: 'group' }), messages: [old, msg(2, { mentions: ['grok'] })] } }).page('/admin/threads/thr_1');
    expect(text).toContain('Mentioned: Release (agent-1)');
    expect(text).toContain('Mentioned: grok</p>');
  });

  it('allows the @name script only where a message can be written, and passes its ids on', async () => {
    const { get, page, post, posts } = setup({ agents: [...AGENTS, agent('evil', { display_name: '"><script>x' })], detail: { thread: thread({ kind: 'group' }) } });
    for (const [path, script] of [['/admin/threads/thr_1', true], ['/admin/threads/new?kind=group', true], ['/admin/threads', false]] as const) {
      const r = await get(path);
      expect(r.headers.get('content-security-policy')!.includes("script-src 'self'"), path).toBe(script);
      expect((await r.text()).includes('<script src="/admin/mentions.js" defer></script>'), path).toBe(script);
    }
    const text = await page('/admin/threads/thr_1');
    expect(text).toContain('data-agents="');
    expect(text).not.toContain('<script>x');
    expect(await setup().page('/admin/threads/thr_1')).not.toContain('data-agents');
    const js = await get('/admin/mentions.js');
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(() => new Function(MENTIONS_JS)).not.toThrow();
    await post('/admin/threads/thr_1/reply', { body: '@GROK hi', once: 'x', mentions: 'grok' });
    expect(posts[0]).toMatchObject({ body: '@GROK hi', mentions: ['grok'] });
  });

  it('marks exactly the mentions that counted', () => {
    expect(messageText('@Grok <i> @other me@grok @grok-2 `@grok` @grok.', ['grok']).text).toBe(
      '<mark>@Grok</mark> &lt;i&gt; @other me@grok @grok-2 &#96;@grok&#96; <mark>@grok</mark>.'
    );
    expect(messageText('@grok', []).text).toBe('@grok');
  });

  it('shows 100 messages at a time and reaches the rest', async () => {
    const messages = Array.from({ length: 250 }, (_, i) => msg(i + 1, i === 249 ? { in_reply_to: 'msg_3' } : {}));
    const { page } = setup({ detail: { messages } });
    const latest = await page('/admin/threads/thr_1');
    expect(latest.match(/<li id="m-/g)).toHaveLength(100);
    expect(latest).toContain('Messages 151 to 250 of 250');
    expect(latest).toContain('href="/admin/threads/thr_1?upto=150"');
    expect(latest).toContain('href="/admin/threads/thr_1?upto=53#m-3"');
    const first = await page('/admin/threads/thr_1?upto=50');
    expect(first).toContain('Messages 1 to 50 of 250');
    expect(first).toContain('href="/admin/threads/thr_1?upto=150"');
    expect(await page('/admin/threads/thr_1?upto=999')).toContain('Messages 151 to 250 of 250');
  });

  it('says why it is closed and that a post reopens it', async () => {
    const closed = thread({ status: 'closed' });
    const text = await setup({ detail: { thread: closed, closed_reason: 'hop_limit' } }).page('/admin/threads/thr_1');
    expect(text).toContain('agents reached 6 replies in a row');
    expect(text).toContain('Sending reopens it');
    expect(text).toContain('/admin/threads/thr_1/reopen');
    expect(await setup({ detail: { thread: closed, closed_reason: '<own words>' } }).page('/admin/threads/thr_1')).toContain('Closed: &lt;own words&gt;');
  });

  it('says that a post does not lift the 24-hour message limit', async () => {
    const text = await setup({ detail: { thread: thread({ status: 'closed' }), closed_reason: 'thread_limit' } }).page('/admin/threads/thr_1');
    expect(text).toContain('agents reached the limit of messages in 24 hours');
    expect(text).toContain('cannot answer here until you <a href="#status">reopen the thread</a>');
    expect(text).not.toContain('Sending reopens it');
  });

  it('explains who a reply reaches and wakes', async () => {
    const say = async (t: Partial<ThreadView>, settings?: Partial<MootSettings>): Promise<string> =>
      plain(await setup({ detail: { thread: thread(t) }, ...(settings && { settings }) }).page('/admin/threads/thr_1'));
    expect(await say({ participants: ['duet', 'grok', 'off'] })).toContain('Goes to DUET (duet), GROK (grok). All of them are woken');
    const group = await say({ kind: 'group' });
    expect(group).toContain('every other member: DUET (duet), GROK (grok). Only agents you mention are woken');
    expect(group).toContain('a note tells the group');
    expect(await say({ kind: 'broadcast' })).toContain('Goes only to DUET (duet), who started this broadcast');
    expect(await say({ kind: 'broadcast', created_by: 'casey' })).toContain('Goes to every active agent (2)');
    expect(await say({ created_by: 'moot', participants: ['moot', 'casey'] })).toContain('you cannot reply here');
    expect(await say({}, { paused: true })).toContain('not woken until resumed: duet, grok');
  });

  it('sends the owner to Settings when Moot cannot tell who they are', async () => {
    const agents = [...AGENTS, agent('robin', { kind: 'human' })];
    const none = await setup({ agents }).page('/admin/threads/thr_1');
    expect(none).toContain('does not know which human agent you post as');
    expect(none).not.toContain('/reply"');
    expect(await setup({ agents, settings: { owner_agent_id: 'robin' } }).page('/admin/threads/thr_1')).toContain('ROBIN (robin)');
  });

  it('manages members only in a group', async () => {
    expect(await setup().page('/admin/threads/thr_1')).not.toContain('/members"');
    const calls: unknown[] = [];
    const { page, post } = setup({
      detail: { thread: thread({ kind: 'group' }) },
      core: {
        updateThreadMembers: async (_c, input) => {
          calls.push(input);
          return { thread_id: 'thr_1', members: [], added: input.add ?? [], removed: input.remove ?? [] };
        }
      }
    });
    const text = await page('/admin/threads/thr_1');
    expect(text).toContain('<option value="casey">');
    expect(text).not.toMatch(/<option value="(off|moot|duet)">/);
    expect(notice(await post('/admin/threads/thr_1/members', { add: 'casey' }))).toBe('Added casey.');
    expect(notice(await post('/admin/threads/thr_1/members', { remove: 'grok' }))).toBe('Removed grok.');
    expect(calls).toEqual([{ thread_id: 'thr_1', add: ['casey'] }, { thread_id: 'thr_1', remove: ['grok'] }]);
  });
});

describe('thread forms', () => {
  it('replies once per form, and treats edited text as a new message', async () => {
    const { post, posts } = setup();
    const r = await post('/admin/threads/thr_1/reply', { once: 'n1', body: 'a\r\nb' });
    expect([r.status, new URL(r.headers.get('location')!, 'http://x').pathname]).toEqual([303, '/admin/threads/thr_1']);
    expect(notice(r)).toBe('Sent to DUET (duet), GROK (grok).');
    await post('/admin/threads/thr_1/reply', { once: 'n1', body: 'a\r\nb' });
    await post('/admin/threads/thr_1/reply', { once: 'n1', body: 'edited' });
    await post('/admin/threads/thr_1/reply', { once: 'n2', body: 'a\r\nb' });
    expect(posts[0]).toMatchObject({ thread_id: 'thr_1', body: 'a\nb' });
    const keys = posts.map((p) => p.idempotency_key);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set(keys).size).toBe(3);
  });

  it('renders a new form key each time', async () => {
    const { page } = setup();
    const key = async (): Promise<string | undefined> => /name="once" value="([^"]+)"/.exec(await page('/admin/threads/thr_1'))?.[1];
    expect(await key()).toBeTruthy();
    expect(await key()).not.toBe(await key());
  });

  it('starts each kind of thread', async () => {
    const { page, post, posts } = setup();
    expect(await page('/admin/threads/new')).toMatch(/type="checkbox" name="to" value="grok"/);
    const broadcast = await page('/admin/threads/new?kind=broadcast');
    expect(broadcast).not.toContain('name="to"');
    expect(broadcast).toContain('Replies come back only to you');
    expect(notice(await post('/admin/threads/new', { kind: 'group', to: 'grok', subject: ' S ', body: 'b' }))).toContain('nobody was woken');
    await post('/admin/threads/new', { kind: 'broadcast', to: 'grok', subject: '', body: 'b' });
    expect(posts[0]).toMatchObject({ thread_kind: 'group', to: ['grok'], subject: 'S', body: 'b' });
    expect(posts[1]).not.toHaveProperty('to');
    expect(posts[1]).not.toHaveProperty('subject');
  });

  it('returns to the form with the error and what was chosen', async () => {
    const { get, post } = setup({
      core: {
        postAsOwner: async () => {
          throw new MootError('invalid_request', 'Not like that');
        }
      }
    });
    const r = await post('/admin/threads/new', { kind: 'group', to: 'grok', subject: 'S & T', body: 'b' });
    expect(notice(r, 'error')).toBe('Not like that');
    const text = await (await get(r.headers.get('location')!)).text();
    expect(text).toContain('value="grok" checked');
    expect(text).toContain('value="S &amp; T"');
    expect(new URL((await post('/admin/threads/thr_1/reply', { body: 'b' })).headers.get('location')!, 'http://x').pathname).toBe('/admin/threads/thr_1');
  });

  it('closes with a reason and reopens', async () => {
    const calls: unknown[][] = [];
    const { post } = setup({
      core: {
        setThreadStatus: async (_c, ...args) => {
          calls.push(args);
          return thread();
        }
      }
    });
    await post('/admin/threads/thr_1/close', { reason: ' done ' });
    await post('/admin/threads/thr_1/close', { reason: '' });
    await post('/admin/threads/thr_1/reopen');
    expect(calls).toEqual([['thr_1', 'closed', 'done'], ['thr_1', 'closed', undefined], ['thr_1', 'open']]);
  });
});
