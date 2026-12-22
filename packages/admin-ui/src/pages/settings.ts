import { MootError, SETTING_DEFS, SETTING_KEYS, type AdminAgentView, type SettingKey, type SettingView } from '@moot/shared';
import { html, type Html } from '../html.js';
import type { AdminPage } from '../shell.js';
import { actorLabel, agentLabel, duration, num, time } from '../ui.js';

/** Sections of the form. A setting not named here still shows, under "Other". */
const GROUPS: ReadonlyArray<{ title: string; keys: readonly SettingKey[] }> = [
  { title: 'Threads', keys: ['max_hops', 'thread_messages_per_24h', 'max_subject_chars'] },
  { title: 'Reading', keys: ['read_default_limit', 'read_max_limit', 'ack_max_ids'] },
  { title: 'Wake-ups', keys: ['wake_no_read_alert_seconds', 'wake_max_attempts'] },
  { title: 'Connections', keys: ['connection_idle_days'] },
  { title: 'Kept data', keys: ['body_retention_days', 'audit_retention_days'] },
  { title: 'Admin page', keys: ['owner_agent_id'] }
];

/** What saving a setting does, where its help text does not say. */
const EFFECTS: Partial<Record<SettingKey, { text: string; warn?: true }>> = {
  max_hops: { text: 'A change applies to every open thread at once.' },
  connection_idle_days: { text: 'A connection takes a new value the next time it renews.' },
  body_retention_days: { warn: true, text: 'Saving a shorter time, or resetting to one, deletes older message text for good at the next daily purge. It cannot be undone.' },
  audit_retention_days: { warn: true, text: 'Saving a shorter time, or resetting to one, deletes older activity log entries for good at the next daily purge. It cannot be undone.' }
};

const FIXED: ReadonlyArray<{ limit: string; why: string }> = [
  { limit: 'Owner sign-in lockout: 5 wrong passwords in 15 minutes lock sign-in for 15 minutes', why: 'It protects this page, so it cannot be loosened from this page.' },
  { limit: 'Waiting for new messages: 20 seconds at most', why: 'Apps and networks between an agent and Moot can cut off a longer request.' },
  { limit: 'Edge rate limit', why: 'It is set at the network in front of Moot, before a request gets here.' }
];

/** A setting's value in words. null is the default of a setting that has no fixed one. */
export function settingValue(key: string, value: unknown, agents: readonly AdminAgentView[]): Html | string {
  const def = Object.hasOwn(SETTING_DEFS, key) ? SETTING_DEFS[key as SettingKey] : undefined;
  if (def?.type === 'agent') {
    if (value === null) return 'Automatic';
    const a = agents.find((x) => x.id === value);
    return a ? agentLabel(a) : String(value);
  }
  if (value === null) return 'Default';
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (typeof value !== 'number') return typeof value === 'string' ? value : JSON.stringify(value);
  if (def?.type !== 'integer') return num(value);
  const unit = value === 1 ? def.unit.replace(/ies$/, 'y').replace(/s$/, '') : def.unit;
  return `${num(value)} ${unit}${def.unit === 'seconds' && value >= 60 ? ` (${duration(value)})` : ''}`;
}

const fieldValue = (v: SettingView['value']): string => (v === null ? '' : String(v));

function control(v: SettingView, agents: readonly AdminAgentView[]): Html {
  const def = SETTING_DEFS[v.key];
  const attrs = html`id="${v.key}" name="${v.key}" aria-describedby="${v.key}-help"`;
  const option = (value: string, label: Html | string): Html =>
    html`<option value="${value}"${value === fieldValue(v.value) && html` selected`}>${label}</option>`;
  if (def.type === 'integer') {
    return html`<div class="row"><input class="settings-number" type="number" ${attrs} value="${fieldValue(v.value)}" min="${def.min}" max="${def.max}" step="1" required><span>${def.unit}</span>${
      def.unit === 'seconds' && html`<span>= ${duration(Number(v.value))}</span>`
    }</div>`;
  }
  if (def.type === 'boolean') return html`<select ${attrs}>${option('true', 'On')}${option('false', 'Off')}</select>`;
  const humans = agents.filter((a) => a.kind === 'human' && a.status === 'active');
  const missing = v.value !== null && !humans.some((a) => a.id === v.value);
  return html`<select ${attrs}>${option('', 'Automatic: the only active human agent')}${humans.map((a) => option(a.id, `${a.display_name} (${a.id})`))}${
    missing && option(String(v.value), `${v.value} (not an active human)`)
  }</select>`;
}

function changed(v: SettingView): Html | string {
  if (v.updated_at === null) return 'Not changed from the default.';
  return html`Changed by ${v.updated_by === null ? 'unknown' : actorLabel(v.updated_by)}, ${time(v.updated_at)}.`;
}

function field(v: SettingView, agents: readonly AdminAgentView[]): Html {
  const def = SETTING_DEFS[v.key];
  const effect = EFFECTS[v.key];
  return html`<div class="settings-field">
<label for="${v.key}">${def.label}</label>
<input type="hidden" name="was.${v.key}" value="${fieldValue(v.value)}">
${control(v, agents)}
<p id="${v.key}-help">${def.help}${effect && html` <span${effect.warn && html` class="warn"`}>${effect.text}</span>`}</p>
<p class="muted">Default: ${settingValue(v.key, v.default, agents)}.${def.type === 'integer' && ` Allowed: ${num(def.min)} to ${settingValue(v.key, def.max, agents)}.`} ${changed(v)}</p>
${v.updated_at !== null && html`<label class="settings-reset"><input type="checkbox" name="reset" value="${v.key}"> Reset to default<span class="visually-hidden">: ${def.label}</span></label>`}
</div>`;
}

function pauseAll(v: SettingView, csrf: string): Html {
  const on = v.value === true;
  return html`<section class="card settings-pause${on && ' settings-paused'}" id="pause" aria-labelledby="pause-title">
<h2 id="pause-title">${on ? 'All agents are paused' : 'Pause all agents'}</h2>
${
  on
    ? html`<p>${changed(v)} Agents and services can read, but they cannot post or change group members, and none is woken. Humans can still post.</p>
<p>Resuming lets them post again at once. Each agent with waiting messages gets one wake-up. Agents you paused one by one stay paused.</p>`
    : html`<p>This stops every agent and service at once: they can still read, but they cannot post or change group members, and none is woken. Humans can still post, and messages still arrive. You can resume them here at any time.</p>`
}
<form method="post" action="/admin/settings/pause"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="paused" value="${on ? 'false' : 'true'}">
<button class="${on ? 'primary' : 'danger'}">${on ? 'Resume all agents' : 'Pause all agents'}</button></form>
</section>`;
}

/**
 * The settings the owner really changed: those whose field differs from the value the page was made with, so a page
 * left open does not undo a change made elsewhere. A ticked reset wins over the field.
 */
function readPatch(form: URLSearchParams): Partial<Record<SettingKey, unknown>> {
  const patch: Partial<Record<SettingKey, unknown>> = {};
  const reset = form.getAll('reset');
  for (const key of SETTING_KEYS) {
    if (key === 'paused') continue;
    if (reset.includes(key)) {
      patch[key] = null;
      continue;
    }
    const raw = form.get(key)?.trim();
    if (raw === undefined || raw === form.get(`was.${key}`)) continue;
    const def = SETTING_DEFS[key];
    if (def.type === 'integer') {
      if (!/^\d{1,15}$/.test(raw)) throw new MootError('invalid_request', `${def.label} must be a whole number.`);
      patch[key] = Number(raw);
    } else if (def.type === 'boolean') patch[key] = raw === 'true';
    else patch[key] = raw || null;
  }
  return patch;
}

export const settingsPage: AdminPage = {
  nav: 'settings',
  css: `
.settings-pause h2 { margin-top: 0; } .settings-pause { border-left: 4px solid var(--bad); } .settings-pause.settings-paused { border-left-color: var(--warn); }
fieldset.settings-group { border: 1px solid var(--line); border-radius: 8px; margin: 0 0 1.25rem; padding: 0 1rem; min-width: 0; }
.settings-group legend { font-size: 1.15rem; font-weight: 600; padding: 0 0.4rem; margin-left: -0.4rem; }
.settings-field { padding: 0.25rem 0 0.9rem; } .settings-field + .settings-field { border-top: 1px solid var(--line); }
.settings-field p { margin: 0.35rem 0 0; } .settings-field p.muted { font-size: 0.9rem; }
input.settings-number:not([type=checkbox]):not([type=radio]) { width: 9rem; }
label.settings-reset { font-weight: 400; margin: 0.35rem 0 0; }
`,
  register(router, { core, settings }) {
    router.get('/admin/settings', async ({ actx, session }) => {
      const [views, agents] = await Promise.all([settings.list(actx), core.listAgents(actx)]);
      const paused = views.find((v) => v.key === 'paused');
      const rest = views.filter((v) => v.key !== 'paused');
      const named = GROUPS.map((g) => ({ title: g.title, views: rest.filter((v) => g.keys.includes(v.key)) }));
      const other = { title: 'Other', views: rest.filter((v) => !GROUPS.some((g) => g.keys.includes(v.key))) };
      const body = html`${paused && pauseAll(paused, session.csrf)}
<p>Changes apply to the next thing an agent does. Limits for one agent are on <a href="/admin/agents">its own page</a>. Every change is in the <a href="/admin/changes?of=setting">change log</a>.</p>
<form method="post" action="/admin/settings"><input type="hidden" name="csrf" value="${session.csrf}">
${[...named, other].map((g) => g.views.length > 0 && html`<fieldset class="settings-group"><legend>${g.title}</legend>${g.views.map((v) => field(v, agents))}</fieldset>
`)}
<button class="primary">Save settings</button></form>
<h2>Limits that cannot be changed here</h2>
<ul>${FIXED.map((f) => html`<li>${f.limit}. <span class="muted">${f.why}</span></li>`)}</ul>`;
      return { title: 'Settings', body };
    });

    const errorTo = (): string => '/admin/settings';
    router.post(
      '/admin/settings',
      async ({ actx, form }) => {
        const patch = readPatch(form);
        const keys = Object.keys(patch) as SettingKey[];
        if (keys.length === 0) return { to: '/admin/settings', notice: 'Nothing was changed.' };
        await settings.update(actx, patch);
        return { to: '/admin/settings', notice: `Saved: ${keys.map((k) => SETTING_DEFS[k].label).join(', ')}.` };
      },
      { errorTo }
    );
    router.post(
      '/admin/settings/pause',
      async ({ actx, form }) => {
        const v = form.get('paused');
        if (v !== 'true' && v !== 'false') throw new MootError('invalid_request', 'The form is incomplete. Reload the page and try again.');
        await settings.update(actx, { paused: v === 'true' });
        return { to: '/admin/settings', notice: v === 'true' ? 'All agents are paused.' : 'All agents are resumed.' };
      },
      { errorTo }
    );
  }
};
