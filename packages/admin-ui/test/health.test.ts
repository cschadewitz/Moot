import type { AgentHealth } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { ui } from './helpers.js';

const agent = (id: string, over: Partial<AgentHealth> = {}): AgentHealth => ({
  agent_id: id, display_name: `Name ${id}`, kind: 'agent', status: 'active', paused: false, wake_type: 'webhook',
  last_seen_at: '2026-01-02T03:04:05.000Z', unread: 0, unacked: 0, waiting: 0, oldest_waiting_at: null, last_wake_at: null,
  wakes_pending: 0, wakes_retrying: 0, wakes_dead: 0, last_wake_error: null, level: 'ok', reasons: [], ...over
});
const page = async (agents: AgentHealth[]): Promise<string> => {
  const r = await ui({ health: { agents: async () => agents } }).get('/admin/health');
  expect(r.status).toBe(200);
  return r.text();
};

describe('health page', () => {
  it('lists agents worst first, with the level in words and links', async () => {
    const text = await page([
      agent('a-off', { level: 'off', paused: true }),
      agent('b-ok'),
      agent('c-warn', { level: 'warning', reasons: ['Two wake-ups failed.'] }),
      agent('d-bad', { level: 'problem', reasons: ['Has not read 3 messages.'], unread: 41, unacked: 17 })
    ]);
    const at = ['d-bad', 'c-warn', 'b-ok', 'a-off'].map((id) => text.indexOf(`Name ${id}`));
    expect(at.every((n) => n > 0)).toBe(true);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(text).toMatch(/<dt>Unread<\/dt><dd>41<\/dd>/);
    expect(text).toMatch(/<dt>Read, not acknowledged<\/dt><dd>17<\/dd>/);
    for (const s of ['Problem: 1', 'Warning: 1', 'OK: 1', 'Off: 1', 'Has not read 3 messages.']) expect(text).toContain(s);
    expect(text).toContain('href="/admin/agents/d-bad"');
    expect(text).toContain('href="/admin/threads?agent_id=d-bad"');
    expect(text).toContain('<time datetime="2026-01-02T03:04:05.000Z">2026-01-02 03:04 UTC</time>');
    expect(text).toMatch(/Read at <time datetime="[^"]+">\d{4}-\d\d-\d\d \d\d:\d\d UTC<\/time>/);
  });

  it('says that a polling agent is not woken', async () => {
    const text = await page([agent('p', { wake_type: 'poll', last_seen_at: null })]);
    expect(text).toContain('on its own schedule');
    expect(text).toContain('Not woken');
    expect(text).toContain('<dd>Never</dd>');
  });

  it('escapes names and works without agents, scripts or inline styles', async () => {
    const text = await page([agent('x', { display_name: '<img src=x>' })]);
    expect(text).toContain('&lt;img src=x&gt;');
    expect(text).not.toMatch(/<img|<script| style=|http-equiv/);
    expect(await page([])).toContain('There are no agents yet.');
  });
});
