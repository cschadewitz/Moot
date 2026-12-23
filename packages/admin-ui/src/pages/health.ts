import type { AgentHealth, WakeType } from '@moot/shared';
import { html, type Html } from '../html.js';
import type { AdminPage } from '../shell.js';

type Level = AgentHealth['level'];

/** Worst first. Each level has its own word and icon shape, so colour is never the only sign. */
const LEVELS: Record<Level, { word: string; css: string; icon: Html }> = {
  problem: {
    word: 'Problem',
    css: 'bad',
    icon: html`<path d="M6 1h8l5 5v8l-5 5H6l-5-5V6z" fill="currentColor"/><path class="health-mark" d="M7 7l6 6M13 7l-6 6"/>`
  },
  warning: {
    word: 'Warning',
    css: 'warn',
    icon: html`<path d="M10 1.5L19.5 18.5H.5z" fill="currentColor"/><path class="health-mark" d="M10 7.5v5M10 15.4v.2"/>`
  },
  ok: {
    word: 'OK',
    css: 'good',
    icon: html`<circle cx="10" cy="10" r="9" fill="currentColor"/><path class="health-mark" d="M6 10.5l2.8 2.8L14 7.5"/>`
  },
  off: { word: 'Off', css: 'muted', icon: html`<circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M6 10h8" stroke="currentColor" stroke-width="2"/>` }
};
const ORDER = Object.keys(LEVELS) as Level[];

const WOKEN_BY: Record<WakeType, string> = {
  webhook: 'Woken by a webhook.',
  events: 'Woken by MCP Events.',
  claude_fire: 'Woken by starting its Claude Code routine.',
  slack_nudge: 'Woken by a Slack message.',
  poll: 'Checks for messages on its own schedule. Moot does not wake it, so gaps between visits are normal.'
};

function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'just now';
  const [n, unit] = min < 60 ? [min, 'minute'] : min < 48 * 60 ? [Math.floor(min / 60), 'hour'] : [Math.floor(min / 1440), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

const time = (iso: string): Html => html`<time datetime="${iso}">${iso.slice(0, 16).replace('T', ' ')} UTC</time>`;
const when = (iso: string | null, now: Date): Html =>
  iso === null ? html`Never` : html`${ago(now.getTime() - Date.parse(iso))}<br><span class="muted health-small">${time(iso)}</span>`;

const icon = (level: Level): Html =>
  html`<svg class="health-icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">${LEVELS[level].icon}</svg>`;

function card(a: AgentHealth, now: Date): Html {
  const id = encodeURIComponent(a.agent_id);
  const level = LEVELS[a.level];
  const fact = (label: string, value: Html | number): Html => html`<div><dt>${label}</dt><dd>${value}</dd></div>`;
  return html`<li class="card health-agent">
<h2><span class="health-level ${level.css}">${icon(a.level)} ${level.word}</span> <span>${a.display_name} <span class="muted health-id">${a.agent_id}</span></span></h2>
${a.reasons.length > 0 && html`<ul class="health-reasons">${a.reasons.map((r) => html`<li>${r}</li>`)}</ul>`}
<dl>
${fact('Last seen', when(a.last_seen_at, now))}
${fact('Unread', a.unread)}
${fact('Unread, needs a reply', a.waiting)}
${fact('Read, not acknowledged', a.unacked)}
${fact('Last wake-up', a.wake_type === 'poll' && a.last_wake_at === null ? html`Not woken` : when(a.last_wake_at, now))}
${fact('Wake-ups retrying', a.wakes_retrying)}
${fact('Given up (7 days)', a.wakes_dead)}
</dl>
<p class="muted health-small">${WOKEN_BY[a.wake_type]}</p>
<p class="row health-links"><a href="/admin/agents/${id}">Settings<span class="visually-hidden"> of ${a.display_name}</span></a>
<a href="/admin/threads?agent_id=${id}">Threads<span class="visually-hidden"> of ${a.display_name}</span></a></p>
</li>`;
}

export const healthPage: AdminPage = {
  nav: 'health',
  css: `
.health-list { list-style: none; margin: 0; padding: 0; }
.health-agent h2 { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; margin: 0 0 0.5rem; overflow-wrap: anywhere; }
.health-agent h2 > span { min-width: 0; }
.health-level { display: inline-flex; align-items: center; gap: 0.35rem; white-space: nowrap; }
.health-icon { flex: none; }
.health-mark { fill: none; stroke: var(--card); stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
.health-id { font-weight: 400; font-size: 0.9rem; }
.health-small { font-size: 0.875rem; }
.health-reasons { margin: 0 0 0.75rem; padding-left: 1.25rem; overflow-wrap: anywhere; }
.health-agent dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr)); gap: 0.6rem 1rem; margin: 0 0 0.6rem; }
.health-agent dt { color: var(--muted); font-size: 0.875rem; }
.health-agent dd { margin: 0; font-variant-numeric: tabular-nums; }
.health-agent p { margin: 0; }
.health-agent .health-links { margin-top: 0.4rem; }
`,
  register(router, { health }) {
    router.get('/admin/health', async ({ actx }) => {
      const now = new Date();
      const agents = [...(await health.agents(actx))].sort(
        (a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level) || a.display_name.localeCompare(b.display_name) || a.agent_id.localeCompare(b.agent_id)
      );
      const totals = ORDER.map((level) => ({ level, n: agents.filter((a) => a.level === level).length })).filter((t) => t.n > 0);
      return {
        title: 'Health',
        body: html`<p class="muted">Read at ${time(now.toISOString())}. Reload the page for newer data.</p>
${
  agents.length === 0
    ? html`<p>There are no agents yet.</p>`
    : html`<p class="row">${totals.map((t) => html`<span class="health-level ${LEVELS[t.level].css}">${icon(t.level)} ${LEVELS[t.level].word}: ${t.n}</span>`)}</p>
<ul class="health-list">${agents.map((a) => card(a, now))}</ul>`
}`
      };
    });
  }
};
