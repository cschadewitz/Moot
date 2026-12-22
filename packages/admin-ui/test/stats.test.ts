import type { MessageStats, StatsQuery } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { buckets, bytes, duration, pickSeries } from '../src/pages/stats.js';
import { columnChart, tickStep } from '../src/pages/stats-charts.js';
import { ui } from './helpers.js';

type Agent = MessageStats['agents'][number];
const NONE = { replies: 0, avg_s: null, median_s: null, max_s: null, min_s: null };
const size = (measured: number, total_bytes: number, max_bytes: number | null) => ({ measured, total_bytes, avg_bytes: measured ? total_bytes / measured : null, max_bytes });
const agent = (id: string, messages: number, over: Partial<Agent> = {}): Agent => ({
  agent_id: id, display_name: id.toUpperCase(), kind: 'agent', messages, size: size(messages, messages * 100, messages ? 100 : null), response: NONE, ...over
});
const day = (date: string, by_agent: Record<string, number> = {}): MessageStats['daily'][number] => {
  const messages = Object.values(by_agent).reduce((a, b) => a + b, 0);
  return { date, messages, bytes: messages * 100, by_agent };
};
const days = (from: string, n: number, by_agent: Record<string, number> = {}) =>
  Array.from({ length: n }, (_, i) => day(new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10), by_agent));

function sample(over: Partial<MessageStats> = {}): MessageStats {
  return {
    range: { from: '2026-03-09T00:00:00.000Z', to: '2026-03-10T15:04:05.000Z', days: 2 },
    all: { messages: 1234, size: size(1200, 2048 * 1200, 16_384), response: { replies: 3, avg_s: 110, median_s: 20, max_s: 7500, min_s: 0.4 } },
    agents: [
      agent('ann', 1200, { response: { replies: 3, avg_s: 110, median_s: 20, max_s: 7500, min_s: 0.4 } }),
      agent('hal', 34, { kind: 'human' }),
      agent('zed', 0)
    ],
    threads: [
      { thread_id: 'thr_1', subject: 'Plan', kind: 'group', messages: 30, size: size(30, 3000, 200) },
      { thread_id: 'thr_2', subject: null, kind: 'direct', messages: 2, size: size(0, 0, null) }
    ],
    thread_count: 60,
    daily: [day('2026-03-09', { ann: 3 }), day('2026-03-10', { ann: 5, hal: 2 })],
    ...over
  };
}

async function page(s: MessageStats, path = '/admin/stats'): Promise<{ text: string; asked: StatsQuery[] }> {
  const asked: StatsQuery[] = [];
  const { get } = ui({ stats: { messages: async (_ctx, q) => (asked.push(q), s) } });
  const r = await get(path);
  expect(r.status).toBe(200);
  return { text: await r.text(), asked };
}

describe('stats page', () => {
  it('asks for the chosen period, and for 30 days when there is none or a wrong one', async () => {
    for (const [path, want] of [['', 30], ['?days=7', 7], ['?days=90', 90], ['?days=365', 365], ['?days=all', null], ['?days=junk', 30]] as const) {
      const { text, asked } = await page(sample(), `/admin/stats${path}`);
      expect(asked).toEqual([{ days: want }]);
      expect(text).toContain(`<a href="/admin/stats?days=${want ?? 'all'}" aria-current="page">`);
    }
  });

  it('shows every figure for all, per agent and per thread', async () => {
    const { text } = await page(sample());
    const row = (start: string): string => text.slice(text.indexOf(start)).split('</tr>')[0]!.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
    expect(row('<tr class="stats-all">')).toBe('|All|1,234|2.3 MB|2 KB|16 KB|3|1 min 50 s|20 s|2 h 5 min|0.4 s|');
    expect(row('<tr><th scope="row">ANN')).toBe('|ANN |ann|1,200|117 KB|100 B|100 B|3|1 min 50 s|20 s|2 h 5 min|0.4 s|');
    expect(row('<tr><th scope="row">HAL')).toContain('Not measured for a person');
    expect(row('<tr><th scope="row"><a href="/admin/threads/thr_1">')).toBe('|Plan|group|30|2.9 KB|100 B|200 B|');
    expect(row('<tr><th scope="row"><a href="/admin/threads/thr_2">')).toBe('|No subject|direct|2|-|-|-|');
    expect(text).toContain('The 2 busiest of 60 threads.');
    expect(text).toContain('size known for 1,200');
    expect(text).toContain('That is its schedule, not a fault.');
  });

  it('repeats the numbers of the charts in hover texts and a table', async () => {
    const { text } = await page(sample());
    expect(text).toContain('<title>2026-03-10: 7 messages\n5 ANN (ann)\n2 HAL (hal)</title>');
    expect(text).toContain('<title>ANN (ann): median 20 s, from 0.4 s to 2 h 5 min, 3 replies</title>');
    expect(text).toContain('<tr><th scope="row">2026-03-10</th><td class="num">7</td><td class="num">700 B</td><td class="num">5</td><td class="num">2</td></tr>');
  });

  it('escapes names and subjects, and uses no scripts or style attributes', async () => {
    const evil = `</title><script>"x'`;
    const s = sample({ agents: [agent('ann', 5, { display_name: evil }), agent('bob', 2, { display_name: evil })] });
    s.threads[0]!.subject = evil;
    const { text } = await page(s);
    expect(text).not.toContain('<script');
    expect(text).toContain('&lt;/title&gt;&lt;script&gt;');
    expect(text).not.toMatch(/\sstyle=|\son\w+=|NaN|Infinity|undefined/);
  });

  it('helps when there is nothing to show', async () => {
    const none = sample({ all: { messages: 0, size: size(0, 0, null), response: NONE }, agents: [agent('ann', 0)], threads: [], thread_count: 0, daily: [] });
    const month = await page(none);
    expect(month.text).toContain('No messages in this period.');
    expect(month.text).toContain('<a href="/admin/stats?days=all">all time</a>');
    const all = await page({ ...none, range: { ...none.range, from: null, days: null } }, '/admin/stats?days=all');
    expect(all.text).toContain('No messages yet.');
    expect(all.text).toContain('href="/admin/threads/new"');
    expect(all.text).not.toContain('stats-chart');
  });

  it('draws messages without known sizes or measured replies', async () => {
    const s = sample({ daily: [{ date: '2026-03-10', messages: 1, bytes: 0, by_agent: { ann: 1 } }], agents: [agent('ann', 1, { size: size(0, 0, null) })] });
    s.all = { messages: 1, size: size(0, 0, null), response: NONE };
    const { text } = await page(s);
    expect(text).toContain('No agent answered a message in this period.');
    expect(text).not.toMatch(/NaN|Infinity/);
  });
});

describe('chart data', () => {
  it('groups days into weeks from Monday, then months, and keeps the totals', () => {
    expect(buckets(days('2026-03-01', 31)).grain).toBe('day');
    // 2026-03-04 is a Wednesday.
    const weeks = buckets(days('2026-03-04', 90, { ann: 2, bob: 1 }));
    expect([weeks.grain, weeks.list.length]).toEqual(['week', 14]);
    expect(weeks.list.slice(0, 2).map((b) => [b.from, b.to, b.messages])).toEqual([['2026-03-04', '2026-03-08', 15], ['2026-03-09', '2026-03-15', 21]]);
    expect(weeks.list.reduce((n, b) => n + b.by_agent.get('ann')!, 0)).toBe(180);
    const months = buckets(days('2025-03-11', 365, { ann: 1 }));
    expect([months.grain, months.list.length, months.list[1]!.from, months.list[1]!.messages]).toEqual(['month', 13, '2025-04-01', 30]);
  });

  it('keeps an agent on its colour whatever its rank, and groups the rest past six', () => {
    expect([...pickSeries([agent('zed', 9), agent('ann', 1)])]).toEqual([['ann', 1], ['zed', 2]]);
    expect([...pickSeries([agent('ann', 9), agent('zed', 1)])]).toEqual([['ann', 1], ['zed', 2]]);
    const eight = pickSeries(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'].map((id, i) => agent(id, i)));
    expect([...eight.keys()]).toEqual(['a3', 'a4', 'a5', 'a6', 'a7', 'a8']);
  });

  it('stacks bars to the right height', () => {
    const { text } = columnChart({ summary: 's', columns: [{ label: 'a', title: 't', values: [5, 0, 5] }], classes: ['x', 'y', 'z'], unit: 1, format: String });
    // The axis ends at 10 = 180 px, from y 8 to 188; each half is 90 px, with a 2 px gap between them.
    expect(text).toContain('class="stats-bar x" x="10%" width="80%" y="100" height="88"');
    expect(text).toContain('<svg y="8" width="100%" height="90"><rect class="stats-bar z"');
    expect(text).not.toContain('stats-bar y');
  });

  it('chooses round axis steps in whole units', () => {
    expect([1, 5, 23, 101, 4321].map((m) => tickStep(m, 1))).toEqual([1, 1, 5, 50, 1000]);
    expect(tickStep(300 * 1024, 1024)).toBe(100 * 1024);
  });

  it('writes sizes and durations in readable units', () => {
    expect([null, 0, 1023, 1024, 1536, 1_048_575, 5 * 1024 * 1024].map(bytes)).toEqual(['-', '0 B', '1023 B', '1 KB', '1.5 KB', '1 MB', '5 MB']);
    expect([null, 0, 0.42, 9.97, 59.7, 60, 252, 3599.8, 3600, 11_100, 86_399, 187_200].map(duration)).toEqual([
      '-', '0 s', '0.4 s', '10 s', '1 min', '1 min', '4 min 12 s', '1 h', '1 h', '3 h 5 min', '1 d', '2 d 4 h'
    ]);
  });
});
