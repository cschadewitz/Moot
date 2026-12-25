import { SETTING_DEFS, SETTING_KEYS, type AdminAgentView, type SettingKey, type SettingsChange, type WakeType } from '@moot/shared';
import { html, type Html } from '../html.js';
import type { AdminPage } from '../shell.js';
import { actorLabel, agentLabel, bytes, duration, num, time } from '../ui.js';
import { WAKE_LABELS } from './agents.js';
import { settingValue } from './settings.js';

const PAGE_SIZE = 50;

const AGENT_FIELDS: Record<string, string> = {
  display_name: 'Display name',
  description: 'Description',
  provider: 'Provider',
  owner_id: 'Owner',
  can_write: 'Can post',
  can_broadcast: 'Can start broadcasts',
  can_use_approvals: 'Can use approvals',
  status: 'Status',
  paused: 'Paused',
  'limits.posts_per_hour': 'Posts per hour',
  'limits.max_body_bytes': 'Message size',
  'limits.max_recipients': 'Recipients',
  key: 'Signing key',
  'wake.type': 'Woken by',
  'wake.debounce_s': 'Wait between wake-ups',
  'wake.daily_cap': 'Most wake-ups per day',
  'wake.skip_intents': 'Not woken for',
  'wake.url': 'Wake-up address',
  'wake.secret': 'Wake-up secret'
};

function agentValue(field: string, v: unknown): string {
  if (v === null) return field === 'wake.daily_cap' ? 'No cap' : 'None';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') return field === 'wake.debounce_s' ? duration(v) : field === 'limits.max_body_bytes' ? `${num(v)} bytes (${bytes(v)})` : num(v);
  if (Array.isArray(v)) return v.length > 0 ? v.map(String).join(', ') : 'None';
  if (typeof v !== 'string') return JSON.stringify(v);
  if (field === 'wake.type' && Object.hasOwn(WAKE_LABELS, v)) return WAKE_LABELS[v as WakeType];
  // Fixed words, not text someone wrote.
  return ['status', 'wake.url', 'wake.secret'].includes(field) ? v.charAt(0).toUpperCase() + v.slice(1) : v;
}

interface Filter {
  target_type?: 'setting' | 'agent';
  target?: string;
}

/** `of` is "setting", "agent", "setting:<key>" or "agent:<id>"; anything else shows everything. */
function readFilter(of: string | undefined): Filter {
  const m = /^(setting|agent)(?::(.{1,64}))?$/.exec(of ?? '');
  if (!m) return {};
  return { target_type: m[1] as 'setting' | 'agent', ...(m[2] !== undefined ? { target: m[2] } : {}) };
}
const filterText = (f: Filter): string => (f.target_type === undefined ? '' : f.target === undefined ? f.target_type : `${f.target_type}:${f.target}`);

const isSetting = (key: string): key is SettingKey => Object.hasOwn(SETTING_DEFS, key);

function filterForm(current: string, agents: readonly AdminAgentView[]): Html {
  const option = (value: string, label: string): Html => html`<option value="${value}"${value === current && html` selected`}>${label}</option>`;
  const listed = ['', 'setting', 'agent', ...SETTING_KEYS.map((k) => `setting:${k}`), ...agents.map((a) => `agent:${a.id}`)];
  return html`<form class="changes-filter" method="get" action="/admin/changes"><label for="of">Show</label>
<div class="row"><select id="of" name="of">${option('', 'Everything')}${option('setting', 'All settings')}${option('agent', 'All agents')}${!listed.includes(current) && option(current, current)}
<optgroup label="One setting">${SETTING_KEYS.map((k) => option(`setting:${k}`, SETTING_DEFS[k].label))}</optgroup>
<optgroup label="One agent">${agents.map((a) => option(`agent:${a.id}`, `${a.display_name} (${a.id})`))}</optgroup></select>
<button>Show</button></div></form>`;
}

function row(c: SettingsChange, agents: readonly AdminAgentView[]): Html {
  const agent = c.target_type === 'agent' ? agents.find((a) => a.id === c.target) : undefined;
  const what =
    c.target_type === 'setting'
      ? isSetting(c.target) ? SETTING_DEFS[c.target].label : c.target
      : html`${agent ? agentLabel(agent) : c.target}: ${AGENT_FIELDS[c.field] ?? c.field}`;
  const value = (v: unknown): Html | string => (c.target_type === 'setting' ? settingValue(c.target, v, agents) : agentValue(c.field, v));
  return html`<tr><td data-label="When">${time(c.ts)}</td><td data-label="Who">${actorLabel(c.actor)}</td><td data-label="What">${what}</td><td data-label="From">${value(c.old_value)}</td><td data-label="To">${value(c.new_value)}</td></tr>
`;
}

export const changesPage: AdminPage = {
  nav: 'changes',
  css: `
.changes-filter { margin: 0 0 1.25rem; } .changes-filter select { flex: 1 1 14rem; }
.changes-list td { overflow-wrap: anywhere; white-space: pre-line; } .changes-list td:first-child { white-space: nowrap; }
@media (max-width: 45rem) {
  .changes-list, .changes-list tbody, .changes-list tr, .changes-list td { display: block; }
  .changes-list thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .changes-list tr { border-bottom: 1px solid var(--line); padding: 0.6rem 0; }
  .changes-list td { border: 0; padding: 0.1rem 0 0.1rem 4rem; position: relative; }
  .changes-list td::before { content: attr(data-label); color: var(--muted); position: absolute; left: 0; }
}
`,
  register(router, { core, settings }) {
    router.get('/admin/changes', async ({ actx, query }) => {
      const filter = readFilter(query('of'));
      const of = filterText(filter);
      const before = /^\d{1,15}$/.test(query('before_id') ?? '') ? Number(query('before_id')) : undefined;
      const [found, agents] = await Promise.all([
        // One more than fits, to know whether there is an older page.
        settings.changes(actx, { ...filter, limit: PAGE_SIZE + 1, ...(before !== undefined ? { before_id: before } : {}) }),
        core.listAgents(actx)
      ]);
      const shown = found.slice(0, PAGE_SIZE);
      const link = (extra: Record<string, string>): string => {
        const q = new URLSearchParams({ ...(of ? { of } : {}), ...extra }).toString();
        return `/admin/changes${q && `?${q}`}`;
      };
      const body = html`${filterForm(of, agents)}
${
  shown.length === 0
    ? html`<p class="muted">${before !== undefined ? 'No older changes.' : of ? 'No changes to this yet.' : 'No changes yet.'}</p>`
    : html`<table class="changes-list"><thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">From</th><th scope="col">To</th></tr></thead>
<tbody>${shown.map((c) => row(c, agents))}</tbody></table>`
}
<p class="row">${before !== undefined && html`<a href="${link({})}">Newest</a>`}${found.length > PAGE_SIZE && html`<a href="${link({ before_id: String(shown.at(-1)!.id) })}">Older</a>`}</p>`;
      return { title: 'Change log', body };
    });
  }
};
