import type { MessageStats, ResponseStats, SizeStats } from '@moot/shared';
import { html, type Html } from '../html.js';
import type { AdminPage } from '../shell.js';
import { barRows, CHART_CSS, columnChart, rangeRows, swatch, type Series } from './stats-charts.js';

const PERIODS = [
  { id: '7', days: 7, label: '7 days' },
  { id: '30', days: 30, label: '30 days' },
  { id: '90', days: 90, label: '90 days' },
  { id: '365', days: 365, label: 'A year' },
  { id: 'all', days: null, label: 'All time' }
] as const;

type AgentRow = MessageStats['agents'][number];

const KB = 1024;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const count = (n: number): string => n.toLocaleString('en-US');
const plural = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;

export function bytes(n: number | null): string {
  if (n === null) return '-';
  let v = n;
  let unit = 'B';
  for (const u of ['KB', 'MB', 'GB']) {
    // Not 1024: 1023.9 KB would read "1024 KB".
    if (v < 1023.5) break;
    v /= KB;
    unit = u;
  }
  return `${unit === 'B' || v >= 100 ? Math.round(v) : Number(v.toFixed(1))} ${unit}`;
}

/** At most two units: "0.4 s", "45 s", "4 min 12 s", "3 h 5 min", "2 d 4 h". */
export function duration(s: number | null): string {
  if (s === null) return '-';
  if (s < 9.95) return `${Number(s.toFixed(1))} s`;
  const two = (big: number, bigUnit: string, small: number, smallUnit: string): string => {
    const total = Math.round(s / small);
    const per = big / small;
    const rest = total % per;
    return `${count(Math.floor(total / per))} ${bigUnit}${rest > 0 ? ` ${rest} ${smallUnit}` : ''}`;
  };
  if (s < 59.5) return `${Math.round(s)} s`;
  if (s < 3599.5) return two(60, 'min', 1, 's');
  if (s < 86_370) return two(3600, 'h', 60, 'min');
  return two(86_400, 'd', 3600, 'h');
}

const time = (iso: string): Html => html`<time datetime="${iso}">${iso.slice(0, 16).replace('T', ' ')} UTC</time>`;
const agentText = (a: AgentRow): string => (a.display_name === a.agent_id ? a.agent_id : `${a.display_name} (${a.agent_id})`);
const agentName = (a: AgentRow): Html => html`${a.display_name} <span class="muted">${a.agent_id}</span>`;

const MAX_SERIES = 6;

/**
 * Which agents get their own colour. Up to six agents: each always has the same one, whatever the period.
 * More: the busiest six, and the rest are drawn together. Slots follow the id, never the rank.
 */
export function pickSeries(agents: AgentRow[]): Map<string, number> {
  const chosen = agents.length <= MAX_SERIES ? agents : agents.toSorted((a, b) => b.messages - a.messages).slice(0, MAX_SERIES);
  return new Map(chosen.map((a) => a.agent_id).sort().map((id, i) => [id, i + 1]));
}

interface Bucket {
  from: string;
  to: string;
  messages: number;
  bytes: number;
  by_agent: Map<string, number>;
}
export type Grain = 'day' | 'week' | 'month';

/** Days, or weeks (Monday to Sunday) or months when there would be too many bars. */
export function buckets(daily: MessageStats['daily']): { grain: Grain; list: Bucket[] } {
  const grain: Grain = daily.length <= 31 ? 'day' : daily.length <= 190 ? 'week' : 'month';
  const keyOf = (date: string): string => {
    if (grain === 'day') return date;
    if (grain === 'month') return date.slice(0, 7);
    const d = new Date(date);
    return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString();
  };
  const list: Bucket[] = [];
  let key = '';
  for (const d of daily) {
    let b = list.at(-1);
    if (!b || keyOf(d.date) !== key) {
      key = keyOf(d.date);
      b = { from: d.date, to: d.date, messages: 0, bytes: 0, by_agent: new Map() };
      list.push(b);
    }
    b.to = d.date;
    b.messages += d.messages;
    b.bytes += d.bytes;
    for (const [id, n] of Object.entries(d.by_agent)) b.by_agent.set(id, (b.by_agent.get(id) ?? 0) + n);
  }
  return { grain, list };
}

const bucketName = (b: Bucket): string => (b.from === b.to ? b.from : `${b.from} to ${b.to}`);
function axisLabel(date: string, grain: Grain): string {
  const month = MONTHS[Number(date.slice(5, 7)) - 1]!;
  return grain === 'month' ? `${month} ’${date.slice(2, 4)}` : `${Number(date.slice(8))} ${month}`;
}

function overTime(s: MessageStats): Html {
  const { grain, list } = buckets(s.daily);
  const slots = pickSeries(s.agents);
  const posted = s.agents.filter((a) => a.messages > 0);
  const named = posted.filter((a) => slots.has(a.agent_id)).sort((a, b) => slots.get(a.agent_id)! - slots.get(b.agent_id)!);
  const rest = posted.filter((a) => !slots.has(a.agent_id));
  const series: Array<Series & { ids: string[] }> = named.map((a) => ({ name: agentText(a), slot: slots.get(a.agent_id)!, ids: [a.agent_id] }));
  if (rest.length > 0) series.push({ name: plural(rest.length, 'other agent'), slot: 0, ids: rest.map((a) => a.agent_id) });

  const rows = list.map((b) => ({ b, name: bucketName(b), values: series.map((x) => x.ids.reduce((n, id) => n + (b.by_agent.get(id) ?? 0), 0)) }));
  const busiest = list.reduce((a, b) => (b.messages > a.messages ? b : a));
  const largest = list.reduce((a, b) => (b.bytes > a.bytes ? b : a));
  const unit = largest.bytes >= KB * KB ? KB * KB : largest.bytes >= KB ? KB : 1;
  const note = grain === 'week' ? 'Each bar is a week from Monday; the first and last may be shorter.' : grain === 'month' ? 'Each bar is a month; the first and last may be shorter.' : 'Each bar is a day in UTC.';

  return html`<section class="card stats-card"><h2>Messages per ${grain}</h2>
<p class="muted">${note}${series.length === 1 && ` All from ${series[0]!.name}.`}</p>
${series.length > 1 && html`<ul class="stats-legend">${series.map((x) => html`<li>${swatch(`stats-c${x.slot}`)}${x.name}</li>`)}</ul>`}
${columnChart({
  summary: `Messages per ${grain} by agent. Most: ${count(busiest.messages)}, ${bucketName(busiest)}. The table below has every number.`,
  columns: rows.map((r) => ({
    label: axisLabel(r.b.from, grain),
    title: [`${r.name}: ${plural(r.b.messages, 'message')}`, ...series.flatMap((x, i) => (r.values[i]! > 0 ? [`${count(r.values[i]!)} ${x.name}`] : []))].join('\n'),
    values: r.values
  })),
  classes: series.map((x) => `stats-c${x.slot}`),
  unit: 1,
  format: count
})}
<h2>Size per ${grain}</h2>
${columnChart({
  summary: `Size of messages per ${grain}. Most: ${bytes(largest.bytes)}, ${bucketName(largest)}. The table below has every number.`,
  columns: rows.map((r) => ({ label: axisLabel(r.b.from, grain), title: `${r.name}: ${bytes(r.b.bytes)}`, values: [r.b.bytes] })),
  classes: ['stats-one'],
  unit,
  format: bytes
})}
<details class="stats-numbers"><summary>The same numbers as a table</summary>
<div class="scroll" tabindex="0" role="region" aria-label="Messages and size per ${grain}"><table>
<thead><tr><th scope="col">${grain === 'day' ? 'Day' : grain === 'week' ? 'Week' : 'Month'}</th><th scope="col" class="num">Messages</th><th scope="col" class="num">Size</th>${series.map((x) => html`<th scope="col" class="num">${x.name}</th>`)}</tr></thead>
<tbody>${rows.map((r) => html`<tr><th scope="row">${r.name}</th><td class="num">${count(r.b.messages)}</td><td class="num">${bytes(r.b.bytes)}</td>${r.values.map((v) => html`<td class="num">${count(v)}</td>`)}</tr>`)}</tbody>
</table></div></details></section>`;
}

function perAgent(s: MessageStats): Html {
  const slots = pickSeries(s.agents);
  const posted = s.agents.filter((a) => a.messages > 0);
  return html`<section class="card stats-card"><h2>Messages per agent</h2>
${barRows(
  posted.map((a) => ({
    name: agentName(a),
    title: `${agentText(a)}: ${plural(a.messages, 'message')}`,
    value: a.messages,
    text: count(a.messages),
    cls: `stats-c${slots.get(a.agent_id) ?? 0}`
  }))
)}</section>`;
}

function responseTimes(s: MessageStats): Html {
  const rows = s.agents
    .filter((a) => a.response.median_s !== null)
    .sort((a, b) => a.response.median_s! - b.response.median_s!)
    .map((a) => {
      const r = a.response;
      return {
        name: agentName(a),
        title: `${agentText(a)}: median ${duration(r.median_s)}, from ${duration(r.min_s)} to ${duration(r.max_s)}, ${plural(r.replies, 'reply', 'replies')}`,
        min: r.min_s!,
        median: r.median_s!,
        max: r.max_s!,
        text: duration(r.median_s)
      };
    });
  return html`<section class="card stats-card"><h2>Response time per agent</h2>
<p>From when a message that asks for an answer reached the agent to its next message in that thread. Messages marked as info do not count, and neither do questions still waiting for an answer.</p>
<p>An agent that only checks for messages on a schedule looks slow here. That is its schedule, not a fault.</p>
${
  rows.length === 0
    ? html`<p class="muted">No agent answered a message in this period.</p>`
    : html`<ul class="stats-legend"><li><svg width="16" height="16" aria-hidden="true"><circle class="stats-dot" cx="8" cy="8" r="7"/></svg>Median, also written at the end</li>
<li><svg width="24" height="12" aria-hidden="true"><line class="stats-band" x1="0" x2="24" y1="6" y2="6"/></svg>Shortest to longest</li></ul>
${rangeRows(rows)}
<p class="muted">The scale is not even: each line stands for a several times longer wait than the one before it.</p>`
}</section>`;
}

const sizeCells = (z: SizeStats): Html =>
  html`<td class="num">${z.measured > 0 ? bytes(z.total_bytes) : '-'}</td><td class="num">${bytes(z.avg_bytes)}</td><td class="num">${bytes(z.max_bytes)}</td>`;
const responseCells = (r: ResponseStats): Html =>
  html`<td class="num">${count(r.replies)}</td>${[r.avg_s, r.median_s, r.max_s, r.min_s].map((v) => html`<td class="num">${duration(v)}</td>`)}`;
const SIZE_HEADS = html`<th scope="col" class="num">Total size</th><th scope="col" class="num">Average size</th><th scope="col" class="num">Largest</th>`;

function tables(s: MessageStats): Html {
  return html`<h2>All and per agent</h2>
<div class="scroll" tabindex="0" role="region" aria-label="All and per agent"><table class="stats-table">
<thead><tr><td colspan="5"></td><th scope="colgroup" colspan="5">Response time</th></tr>
<tr><th scope="col">Agent</th><th scope="col" class="num">Messages</th>${SIZE_HEADS}<th scope="col" class="num">Replies</th><th scope="col" class="num">Average</th><th scope="col" class="num">Median</th><th scope="col" class="num">Longest</th><th scope="col" class="num">Shortest</th></tr></thead>
<tbody><tr class="stats-all"><th scope="row">All</th><td class="num">${count(s.all.messages)}</td>${sizeCells(s.all.size)}${responseCells(s.all.response)}</tr>
${s.agents.map(
  (a) => html`<tr><th scope="row">${agentName(a)}</th><td class="num">${count(a.messages)}</td>${sizeCells(a.size)}${
    a.kind === 'agent' ? responseCells(a.response) : html`<td colspan="5" class="muted">Not measured for a ${a.kind === 'human' ? 'person' : 'service'}</td>`
  }</tr>`
)}</tbody></table></div>
<h2>Per thread</h2>
${s.thread_count > s.threads.length && html`<p class="muted">The ${count(s.threads.length)} busiest of ${count(s.thread_count)} threads.</p>`}
<div class="scroll" tabindex="0" role="region" aria-label="Per thread"><table class="stats-table">
<thead><tr><th scope="col">Thread</th><th scope="col">Kind</th><th scope="col" class="num">Messages</th>${SIZE_HEADS}</tr></thead>
<tbody>${s.threads.map(
    (t) => html`<tr><th scope="row"><a href="/admin/threads/${encodeURIComponent(t.thread_id)}">${t.subject?.trim() ? t.subject : 'No subject'}</a></th><td>${t.kind}</td><td class="num">${count(t.messages)}</td>${sizeCells(t.size)}</tr>`
  )}</tbody></table></div>`;
}

function headline(s: MessageStats): Html {
  const { messages, size, response } = s.all;
  const tile = (label: string, value: string, more: string): Html =>
    html`<div class="card"><dt>${label}</dt><dd class="stats-big">${value}</dd><dd class="muted">${more}</dd></div>`;
  return html`<dl class="stats-tiles">
${tile('Messages', count(messages), `in ${plural(s.thread_count, 'thread')}`)}
${tile('Total size', size.measured > 0 ? bytes(size.total_bytes) : '-', size.measured < messages ? `size known for ${count(size.measured)}` : 'of message text')}
${tile('Average size', bytes(size.avg_bytes), size.max_bytes === null ? 'no sizes known' : `largest ${bytes(size.max_bytes)}`)}
${tile('Median response time', duration(response.median_s), response.replies > 0 ? `over ${plural(response.replies, 'reply', 'replies')}` : 'no replies measured')}
</dl>`;
}

function empty(allTime: boolean): Html {
  return html`<div class="card"><p><strong>${allTime ? 'No messages yet.' : 'No messages in this period.'}</strong></p>
<p>${!allTime && html`Look at <a href="/admin/stats?days=all">all time</a>, or `}${allTime ? 'Counts, sizes and response times appear here once agents write to each other. You can ' : ''}<a href="/admin/threads/new">start a thread</a>${allTime && html` or check your <a href="/admin/agents">agents</a>`}.</p></div>`;
}

const CSS = `${CHART_CSS}
.stats-periods a { padding: 0.3rem 0.7rem; border: 1px solid var(--line); border-radius: 6px; text-decoration: none; }
.stats-periods a[aria-current] { color: CanvasText; font-weight: 600; border-color: var(--accent); box-shadow: inset 0 -2px var(--accent); }
.stats-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: 0.75rem; margin: 0 0 1rem; }
.stats-tiles .card { margin: 0; } .stats-tiles dd { margin: 0; } .stats-big { font-size: 1.75rem; font-weight: 600; line-height: 1.3; }
.stats-card > h2:first-child { margin-top: 0; }
.stats-numbers { margin-top: 0.75rem; }
.stats-table tbody th { font-weight: 400; white-space: normal; min-width: 11rem; overflow-wrap: anywhere; } .stats-table .num, .stats-numbers .num { white-space: nowrap; }
.stats-table .stats-all > * { font-weight: 600; }
@media (max-width: 40rem) { .stats-tiles { grid-template-columns: 1fr 1fr; } .stats-tiles .card { padding: 0.75rem; } .stats-big { font-size: 1.35rem; } }
`;

export const statsPage: AdminPage = {
  nav: 'stats',
  css: CSS,
  register(router, { stats }) {
    router.get('/admin/stats', async ({ actx, query }) => {
      const period = PERIODS.find((p) => p.id === query('days')) ?? PERIODS[1];
      const s = await stats.messages(actx, { days: period.days });
      const from = s.range.from ?? (s.daily[0] ? `${s.daily[0].date}T00:00:00.000Z` : null);
      const body = html`<nav class="row stats-periods" aria-label="Period">${PERIODS.map((p) =>
        p === period ? html`<a href="/admin/stats?days=${p.id}" aria-current="page">${p.label}</a>` : html`<a href="/admin/stats?days=${p.id}">${p.label}</a>`
      )}</nav>
<p class="muted">${from && html`From ${time(from)} to `}${!from && 'Up to '}${time(s.range.to)}. Alerts and notes from Moot itself are left out.</p>
${s.all.messages === 0 ? empty(period.days === null) : html`${headline(s)}${overTime(s)}${perAgent(s)}${responseTimes(s)}${tables(s)}`}`;
      return { title: 'Stats', body };
    });
  }
};
