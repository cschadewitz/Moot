import { defaultSettings, MootError, SETTING_DEFS, SETTING_KEYS, testConfig, type AdminAgentView, type SettingKey, type SettingsChange, type SettingView, type WakeConfigInput } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { bytes, duration } from '../src/ui.js';
import { ui } from './helpers.js';

const TS = '2026-03-04T05:06:07.000Z';

function agent(over: Partial<AdminAgentView> = {}): AdminAgentView {
  return {
    id: 'helper', display_name: 'Helper', provider: 'example', kind: 'agent', description: null, owner_id: null, can_write: true, can_broadcast: true, can_use_approvals: false,
    status: 'active', paused_at: null,
    wake: { type: 'webhook', url: 'https://wake.example/hook?key=hidden', has_secret: true, secret_ref: null, debounce_s: 5400, daily_cap: null, skip_intents: ['info'] },
    limits: { posts_per_hour: 20, max_body_bytes: 16384, max_recipients: 10 },
    last_seen_at: null, created_at: TS, updated_at: TS, ...over
  };
}

function setup(opts: { agents?: AdminAgentView[]; settings?: Partial<Record<SettingKey, unknown>>; changes?: SettingsChange[] } = {}) {
  const agents = opts.agents ?? [agent()];
  const defaults = defaultSettings(testConfig());
  const calls: Array<[string, ...unknown[]]> = [];
  const get = async (_ctx: unknown, id: string): Promise<AdminAgentView> => {
    const a = agents.find((x) => x.id === id);
    if (!a) throw new MootError('not_found', `Agent ${id} not found`);
    return a;
  };
  const pages = ui({
    core: {
      listAgents: async () => agents,
      getAgent: get,
      updateAgent: async (ctx, id, input) => {
        if (input.display_name === 'Taken') throw new MootError('conflict', 'Another agent has that name');
        calls.push(['updateAgent', ctx.actor, id, input]);
        return get(ctx, id);
      },
      setWake: async (ctx, id, input: Partial<WakeConfigInput>) => {
        calls.push(['setWake', ctx.actor, id, input]);
        return get(ctx, id);
      }
    },
    settings: {
      get: async () => ({ ...defaults, ...opts.settings }) as typeof defaults,
      list: async () =>
        SETTING_KEYS.map((key) => {
          const set = opts.settings !== undefined && key in opts.settings;
          return { key, value: set ? opts.settings![key] : defaults[key], default: defaults[key], updated_at: set ? TS : null, updated_by: set ? 'owner:github' : null } as SettingView;
        }),
      update: async (ctx, patch) => {
        calls.push(['update', ctx.actor, patch]);
        return [];
      },
      changes: async (_ctx, q) => {
        calls.push(['changes', q]);
        return (opts.changes ?? []).filter((c) => q.before_id === undefined || c.id < q.before_id).slice(0, q.limit);
      }
    }
  });
  const page = async (path: string): Promise<string> => (await pages.get(path)).text();
  return { ...pages, page, calls };
}
const location = (r: Response): URL => new URL(r.headers.get('location')!, 'http://localhost:8080');

describe('display helpers', () => {
  it('makes seconds and bytes readable', () => {
    expect([duration(0), duration(1), duration(3600), duration(5400), duration(604_800)]).toEqual(['0 seconds', '1 second', '1 hour', '1 hour 30 minutes', '7 days']);
    expect([bytes(1), bytes(16_384), bytes(1_048_576)]).toEqual(['1 byte', '16 KB', '1 MB']);
  });
});

describe('agents', () => {
  it('shows who owns an agent, and changes it', async () => {
    const casey = agent({ id: 'casey', display_name: '<i>Casey</i>', kind: 'human' });
    const left = agent({ id: 'left', display_name: 'Left', kind: 'human', status: 'disabled' });
    const { page, post, calls } = setup({
      agents: [casey, left, agent({ owner_id: 'casey' }), agent({ id: 'orphan', display_name: 'Orphan' }), agent({ id: 'theirs', display_name: 'Theirs', owner_id: 'left' })]
    });
    const list = await page('/admin/agents');
    expect(list).toContain('<td>&lt;i&gt;Casey&lt;/i&gt; <span class="muted">(casey)</span></td>');
    expect(list).toContain('<strong class="warn">Not set</strong>');
    expect(await page('/admin/agents/helper')).toContain('<option value="casey" selected>&lt;i&gt;Casey&lt;/i&gt; (casey)</option></select>');
    // A disabled owner stays shown, but cannot be chosen for another agent.
    expect(await page('/admin/agents/theirs')).toContain('<option value="left" selected>Left (left), disabled</option>');
    expect(await page('/admin/agents/orphan')).not.toContain('value="left"');
    expect(await page('/admin/agents/casey')).not.toContain('name="owner"');
    await post('/admin/agents/orphan/owner', { owner: 'casey' });
    await post('/admin/agents/orphan/owner', { owner: '' });
    expect(calls.map((c) => c[3])).toEqual([{ owner_id: 'casey' }, { owner_id: null }]);
  });

  it('lists every agent, escaped, with pause and last seen', async () => {
    const { page } = setup({
      agents: [agent({ display_name: '<b>Helper</b>', paused_at: TS }), agent({ id: 'other', display_name: 'Other', status: 'disabled', last_seen_at: TS }), agent({ id: 'moot', display_name: 'Moot', kind: 'service' })]
    });
    const text = await page('/admin/agents');
    expect(text).toContain('<a href="/admin/agents/helper">&lt;b&gt;Helper&lt;/b&gt;</a>');
    expect(text).toContain('<strong class="warn">Paused</strong>');
    expect(text).toContain('Disabled');
    expect(text).toContain(`<time datetime="${TS}">2026-03-04 05:06 UTC</time>`);
    expect(text).toContain('/admin/agents/moot');
  });

  it('shows pause all on everyone but humans and moot', async () => {
    const { page } = setup({
      settings: { paused: true },
      agents: [agent(), agent({ id: 'feed', kind: 'service' }), agent({ id: 'pat', kind: 'human' }), agent({ id: 'moot', kind: 'service' })]
    });
    expect((await page('/admin/agents')).match(/Paused \(all agents\)/g)).toHaveLength(2);
    expect(await page('/admin/agents/helper')).toContain('this one stays paused until that is lifted too');
  });

  it('shows one agent with its ID fixed and without its wake URL', async () => {
    const text = await setup({ agents: [agent({ description: '</textarea><script>' })] }).page('/admin/agents/helper');
    expect(text).toContain('<code>helper</code> <span class="muted">(never changes)</span>');
    expect(text).not.toContain('name="id"');
    expect(text).not.toContain('wake.example');
    expect(text).not.toContain('<script>');
    expect(text).toContain('= 1 hour 30 minutes');
    expect(text).toContain('= 16 KB');
  });

  it('answers 404 for an unknown agent', async () => {
    expect((await setup().get('/admin/agents/nobody')).status).toBe(404);
  });

  it('shows moot without any form of its own', async () => {
    const text = await setup({ agents: [agent({ id: 'moot', display_name: 'Moot', kind: 'service' })] }).page('/admin/agents/moot');
    expect(text).toContain('It cannot be changed.');
    expect(text).not.toContain('action="/admin/agents');
  });

  it('offers no timing for an agent that is not woken, and no broadcast switch for a human', async () => {
    const text = await setup({ agents: [agent({ kind: 'human', wake: { ...agent().wake, type: 'poll' } })] }).page('/admin/agents/helper');
    expect(text).not.toContain('/wake"');
    expect(text).not.toContain('/broadcast"');
  });

  it('saves the name and description, with an empty description cleared', async () => {
    const { post, calls } = setup();
    const r = await post('/admin/agents/helper/identity', { display_name: ' New name ', description: 'one\r\ntwo' });
    expect([location(r).pathname, location(r).searchParams.get('ok')]).toEqual(['/admin/agents/helper', 'Name and description saved.']);
    await post('/admin/agents/helper/identity', { display_name: 'New name', description: ' ' });
    expect(calls).toEqual([
      ['updateAgent', 'owner:password', 'helper', { display_name: 'New name', description: 'one\ntwo' }],
      ['updateAgent', 'owner:password', 'helper', { display_name: 'New name', description: null }]
    ]);
  });

  it('returns a refused change to the agent page with the reason', async () => {
    const u = location(await setup().post('/admin/agents/helper/identity', { display_name: 'Taken', description: '' }));
    expect([u.pathname, u.searchParams.get('error')]).toEqual(['/admin/agents/helper', 'Another agent has that name']);
  });

  it('saves limits, and refuses anything but whole numbers', async () => {
    const { post, calls } = setup();
    await post('/admin/agents/helper/limits', { posts_per_hour: '0', max_body_bytes: '2048', max_recipients: '3' });
    const bad = await post('/admin/agents/helper/limits', { posts_per_hour: '', max_body_bytes: '2048', max_recipients: '3' });
    expect(location(bad).searchParams.get('error')).toBe('Posts per hour must be a whole number.');
    expect(calls).toEqual([['updateAgent', 'owner:password', 'helper', { limits: { posts_per_hour: 0, max_body_bytes: 2048, max_recipients: 3 } }]]);
  });

  it('saves wake timing and nothing about the type, URL or secret', async () => {
    const { post, calls } = setup();
    await post('/admin/agents/helper/wake', { debounce_s: '60', daily_cap: '', url: 'https://evil.example', type: 'poll' });
    await post('/admin/agents/helper/wake', { debounce_s: '60', daily_cap: '4' });
    expect(calls).toEqual([
      ['setWake', 'owner:password', 'helper', { debounce_s: 60, daily_cap: null }],
      ['setWake', 'owner:password', 'helper', { debounce_s: 60, daily_cap: 4 }]
    ]);
  });

  it('switches broadcasts and pause, and ignores an incomplete form', async () => {
    const { post, calls } = setup();
    await post('/admin/agents/helper/broadcast', { can_broadcast: 'false' });
    await post('/admin/agents/helper/pause', { paused: 'true' });
    expect(location(await post('/admin/agents/helper/pause')).searchParams.get('error')).toContain('incomplete');
    await post('/admin/agents/helper/approvals', { can_use_approvals: 'true' });
    expect(calls.map((c) => c[3])).toEqual([{ can_broadcast: false }, { paused: true }, { can_use_approvals: true }]);
  });
});

describe('settings', () => {
  it('shows every setting with its default, bounds, unit and last change', async () => {
    const text = await setup({ settings: { max_hops: 9 } }).page('/admin/settings');
    for (const key of SETTING_KEYS) expect(text, key).toContain(SETTING_DEFS[key].label);
    expect(text).toMatch(/name="max_hops"[^>]* value="9" min="1" max="100"/);
    expect(text).toContain('Default: 6 replies. Allowed: 1 to 100 replies.');
    expect(text).toContain(`Changed by Owner (GitHub sign-in), <time datetime="${TS}">`);
    // Only a setting that was changed can be reset.
    expect(text.match(/name="reset"/g)).toHaveLength(1);
  });

  it('shows a readable time beside seconds, warns about deletion and lists the fixed limits', async () => {
    const text = await setup({ settings: { wake_no_read_alert_seconds: 5400 } }).page('/admin/settings');
    expect(text).toContain('= 1 hour 30 minutes');
    expect(text).toContain('604,800 seconds (7 days)');
    expect(text).toContain('deletes older message text for good');
    expect(text).toContain('Limits that cannot be changed here');
    expect(text).toContain('Edge rate limit');
  });

  it('offers only active humans to post as, and keeps showing a stored one that no longer fits', async () => {
    const text = await setup({
      settings: { owner_agent_id: 'gone' },
      agents: [agent(), agent({ id: 'pat', display_name: 'Pat', kind: 'human' }), agent({ id: 'gone', kind: 'human', status: 'disabled' })]
    }).page('/admin/settings');
    expect(text).toContain('<option value="pat">Pat (pat)</option>');
    expect(text).toContain('<option value="gone" selected>gone (not an active human)</option>');
    expect(text).not.toContain('<option value="helper"');
  });

  it('submits only what changed since the page was made', async () => {
    const { post, calls } = setup();
    const r = await post('/admin/settings', {
      'was.max_hops': '6', max_hops: '8', 'was.ack_max_ids': '100', ack_max_ids: '100', 'was.owner_agent_id': '', owner_agent_id: 'pat',
      'was.read_max_limit': '40', read_max_limit: '30', reset: 'read_max_limit', paused: 'true', unknown: '1'
    });
    expect(calls).toEqual([['update', 'owner:password', { owner_agent_id: 'pat', max_hops: 8, read_max_limit: null }]]);
    expect(location(r).searchParams.get('ok')).toBe('Saved: You post as, Agent replies in a row, Items per read, most.');
  });

  it('changes nothing when nothing was changed or a number is not one', async () => {
    const { post, calls } = setup();
    expect(location(await post('/admin/settings', { 'was.max_hops': '6', max_hops: '6' })).searchParams.get('ok')).toBe('Nothing was changed.');
    expect(location(await post('/admin/settings', { 'was.max_hops': '6', max_hops: '1.5' })).searchParams.get('error')).toBe('Agent replies in a row must be a whole number.');
    expect(calls).toEqual([]);
  });

  it('pauses and resumes all agents with its own control', async () => {
    const { page, post, calls } = setup();
    expect(await page('/admin/settings')).toContain('This stops every agent and service at once');
    await post('/admin/settings/pause', { paused: 'true' });
    await post('/admin/settings/pause', { paused: 'false' });
    expect(calls.map((c) => c[2])).toEqual([{ paused: true }, { paused: false }]);
    expect(await setup({ settings: { paused: true } }).page('/admin/settings')).toContain('Resume all agents');
  });
});

describe('change log', () => {
  const change = (over: Partial<SettingsChange>): SettingsChange => ({ id: 1, ts: TS, actor: 'admin-token', target_type: 'setting', target: 'max_hops', field: 'value', old_value: 6, new_value: 8, ...over });

  it('shows who changed what, from and to, in words', async () => {
    const text = await setup({
      changes: [
        change({ id: 5, target: 'wake_no_read_alert_seconds', old_value: 3600, new_value: null }),
        change({ id: 4, target_type: 'agent', target: 'helper', field: 'limits.max_body_bytes', old_value: 16384, new_value: 2048 }),
        change({ id: 3, target_type: 'agent', target: 'removed', field: 'display_name', old_value: 'A', new_value: '<i>B</i>' }),
        change({ id: 2, target: 'retired_setting', old_value: { a: 1 }, new_value: 'x' }),
        change({ id: 6, target_type: 'agent', target: 'helper', field: 'wake.type', old_value: 'poll', new_value: 'webhook' }),
        change({ id: 7, target_type: 'agent', target: 'helper', field: 'wake.url', old_value: null, new_value: 'set' }),
        change({ id: 1, target: 'paused', old_value: false, new_value: true })
      ]
    }).page('/admin/changes');
    expect(text).toContain('3,600 seconds (1 hour)</td><td data-label="To">Default');
    expect(text).toContain('Helper <span class="muted">(helper)</span>: Message size');
    expect(text).toContain('16,384 bytes (16 KB)</td><td data-label="To">2,048 bytes (2 KB)');
    expect(text).toContain('removed: Display name');
    expect(text).toContain('&lt;i&gt;B&lt;/i&gt;');
    expect(text).toContain('retired_setting');
    expect(text).toContain('Off</td><td data-label="To">On');
    expect(text).toContain('checks for messages itself</td><td data-label="To">Webhook');
    expect(text).toContain('None</td><td data-label="To">Set');
    expect(text).toContain('Admin token');
  });

  it('filters by type and target, and ignores a filter it does not know', async () => {
    const { page, calls } = setup();
    expect(await page('/admin/changes?of=agent%3Ahelper')).toContain('<option value="agent:helper" selected>');
    await page('/admin/changes?of=setting');
    await page('/admin/changes?of=nonsense&before_id=x');
    expect(calls.map((c) => c[1])).toEqual([{ target_type: 'agent', target: 'helper', limit: 51 }, { target_type: 'setting', limit: 51 }, { limit: 51 }]);
  });

  it('pages with before_id and keeps the filter', async () => {
    const { page } = setup({ changes: Array.from({ length: 60 }, (_, i) => change({ id: 60 - i })) });
    const first = await page('/admin/changes?of=setting');
    expect(first).toContain('<a href="/admin/changes?of=setting&amp;before_id=11">Older</a>');
    expect(first).not.toContain('>Newest<');
    const second = await page('/admin/changes?of=setting&before_id=11');
    expect(second.match(/data-label="When"/g)).toHaveLength(10);
    expect(second).toContain('<a href="/admin/changes?of=setting">Newest</a>');
    expect(second).not.toContain('>Older<');
  });
});
