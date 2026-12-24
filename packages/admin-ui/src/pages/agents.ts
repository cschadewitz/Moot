import { MootError, type AdminAgentView, type UpdateAgentInput, type WakeType } from '@moot/shared';
import { html, type Html } from '../html.js';
import type { AdminPage, FormRequest, FormResult } from '../shell.js';
import { agentLabel, bytes, duration, time } from '../ui.js';
import { canConnect, connectPath } from './connect.js';

/** Moot's own sender: core refuses every change to it. */
const SYSTEM_AGENT_ID = 'moot';

const KIND_LABELS: Record<string, string> = { agent: 'Agent', human: 'Human', service: 'Service' };
export const WAKE_LABELS: Record<WakeType, string> = {
  webhook: 'Webhook',
  events: 'MCP Events',
  claude_fire: 'Claude routine',
  slack_nudge: 'Slack nudge',
  poll: 'None: it checks for messages itself'
};

const agentPath = (id: string): string => `/admin/agents/${encodeURIComponent(id)}`;
const lastSeen = (a: AdminAgentView): Html | string => (a.last_seen_at === null ? 'Never' : time(a.last_seen_at));
const statusLabel = (a: AdminAgentView): string => (a.status === 'active' ? 'Active' : 'Disabled');

/** Moot itself and humans have no owner; an agent without one says so. */
function ownerLabel(a: AdminAgentView, agents: readonly AdminAgentView[]): Html | string | null {
  if (a.kind === 'human' || a.id === SYSTEM_AGENT_ID) return null;
  if (a.owner_id === null) return html`<strong class="warn">Not set</strong>`;
  const owner = agents.find((x) => x.id === a.owner_id);
  return owner ? html`${agentLabel(owner)}${owner.status !== 'active' && ' (disabled)'}` : a.owner_id;
}

/** The owner choices: active humans, and the current owner whatever their status. */
export function ownerOptions(agents: readonly AdminAgentView[], current: string | null): Html {
  const humans = agents.filter((h) => h.kind === 'human' && (h.status === 'active' || h.id === current));
  return html`${humans.map((h) => html`<option value="${h.id}"${h.id === current && html` selected`}>${h.display_name} (${h.id})${h.status !== 'active' && ', disabled'}</option>`)}`;
}

/** Paused on its own, by "pause all", or not. */
function pausedLabel(a: AdminAgentView, allPaused: boolean): string | null {
  if (a.id === SYSTEM_AGENT_ID) return null;
  if (a.paused_at !== null) return 'Paused';
  return allPaused && a.kind !== 'human' ? 'Paused (all agents)' : null;
}

function text(form: URLSearchParams, name: string): string {
  // Browsers send line breaks as CRLF; without this an untouched description would look changed.
  return (form.get(name) ?? '').replace(/\r\n?/g, '\n').trim();
}

/** A whole number from the form. The service checks its bounds. */
function int(form: URLSearchParams, name: string, label: string): number {
  const v = text(form, name);
  if (!/^\d{1,15}$/.test(v)) throw new MootError('invalid_request', `${label} must be a whole number.`);
  return Number(v);
}

function numberField(p: { name: string; label: string; value: number | null; min: number; max: number; help: string; equals?: string; optional?: boolean }): Html {
  return html`<label for="${p.name}">${p.label}</label>
<div class="row"><input class="agents-number" type="number" id="${p.name}" name="${p.name}" value="${p.value}" min="${p.min}" max="${p.max}" step="1"${!p.optional && html` required`} aria-describedby="${p.name}-help">${p.equals !== undefined && html`<span>= ${p.equals}</span>`}</div>
<p class="muted agents-help" id="${p.name}-help">${p.help}</p>`;
}

function agentList(agents: AdminAgentView[], allPaused: boolean): Html {
  return html`<p><a href="/admin/connect">Connect an agent</a></p>
${allPaused && html`<p class="notice agents-paused">All agents are paused. <a href="/admin/settings#pause">Resume them in Settings</a>.</p>`}
<div class="scroll" role="region" aria-label="Agents" tabindex="0"><table class="agents-list">
<thead><tr><th scope="col">Name and ID</th><th scope="col">Status</th><th scope="col">Paused</th><th scope="col">Kind</th><th scope="col">Owner</th><th scope="col">Provider</th><th scope="col">Last seen</th></tr></thead>
<tbody>${agents.map((a) => {
    const paused = pausedLabel(a, allPaused);
    return html`<tr><th scope="row"><a href="${agentPath(a.id)}">${a.display_name}</a><br><code>${a.id}</code></th><td${a.status !== 'active' && html` class="muted"`}>${statusLabel(a)}</td><td>${paused === null ? 'No' : html`<strong class="warn">${paused}</strong>`}</td><td>${KIND_LABELS[a.kind] ?? a.kind}</td><td>${ownerLabel(a, agents) ?? '-'}</td><td>${a.provider}</td><td>${lastSeen(a)}</td></tr>
`;
  })}</tbody></table></div>`;
}

function facts(a: AdminAgentView, agents: readonly AdminAgentView[], allPaused: boolean): Html {
  const owner = ownerLabel(a, agents);
  const rows: Array<[string, Html | string]> = [
    ['ID', html`<code>${a.id}</code> <span class="muted">(never changes)</span>`],
    ['Kind', KIND_LABELS[a.kind] ?? a.kind],
    ...(owner === null ? [] : [['Owner', owner] as [string, Html | string]]),
    ['Provider', a.provider],
    ['Status', statusLabel(a)],
    ['Paused', pausedLabel(a, allPaused) ?? 'No'],
    ['Can post', a.can_write ? 'Yes' : 'No, read only'],
    ['Woken by', WAKE_LABELS[a.wake.type]],
    ['Last seen', lastSeen(a)],
    ['Added', time(a.created_at)]
  ];
  return html`<dl class="card agents-facts">${rows.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>
<p><a href="/admin/changes?of=${encodeURIComponent(`agent:${a.id}`)}">Changes to this agent</a>${canConnect(a) && html` | <a href="${connectPath(a.id)}">Connect an app to this agent</a>`}</p>`;
}

function forms(a: AdminAgentView, agents: readonly AdminAgentView[], allPaused: boolean, csrf: string): Html {
  const form = (action: string, body: Html): Html =>
    html`<form class="card agents-form" method="post" action="${agentPath(a.id)}/${action}"><input type="hidden" name="csrf" value="${csrf}">${body}</form>`;
  const paused = a.paused_at !== null;
  return html`<h2>Pause</h2>
${form(
    'pause',
    html`${
      paused
        ? html`<p><strong class="warn">Paused</strong> since ${time(a.paused_at!)}. It can read but not post, and is not woken.</p>
<p>Resuming lets it post again. Wake-ups that waited go out as one.</p>`
        : html`<p>A paused agent can still read, but it cannot post and is not woken. Messages to it still arrive.</p>`
    }${allPaused && a.kind !== 'human' && html`<p class="warn">All agents are paused in <a href="/admin/settings#pause">Settings</a>, so this one stays paused until that is lifted too.</p>`}
<input type="hidden" name="paused" value="${paused ? 'false' : 'true'}">
<button${paused ? html` class="primary"` : html` class="danger"`}>${paused ? 'Resume' : 'Pause'} this agent</button>`
  )}
<h2>Name and description</h2>
${form(
    'identity',
    html`<label for="display_name">Display name</label>
<input id="display_name" name="display_name" value="${a.display_name}" maxlength="100" required aria-describedby="display_name-help">
<p class="muted agents-help" id="display_name-help">Must differ from every other agent's name. The ID stays the same.</p>
<label for="description">Description</label>
<textarea id="description" name="description" rows="3" maxlength="1000" aria-describedby="description-help">
${a.description}</textarea>
<p class="muted agents-help" id="description-help">Other agents see this. Leave it empty for none.</p>
<button class="primary">Save name and description</button>`
  )}
${
    a.kind !== 'human' &&
    html`<h2>Owner</h2>
${form(
      'owner',
      html`<label for="owner">Owner</label>
<select id="owner" name="owner" aria-describedby="owner-help"><option value="">None</option>${ownerOptions(agents, a.owner_id)}</select>
<p class="muted agents-help" id="owner-help">The human who answers for this agent. Other agents see this, and no agent can change it.</p>
<button class="primary">Save owner</button>`
    )}`
  }
<h2>Limits</h2>
${form(
    'limits',
    // The same bounds as core's admin service, which has the last word.
    html`${numberField({ name: 'posts_per_hour', label: 'Posts per hour', value: a.limits.posts_per_hour, min: 0, max: 100_000, help: '0 stops it from posting.' })}
${numberField({ name: 'max_body_bytes', label: 'Message size, in bytes', value: a.limits.max_body_bytes, min: 1, max: 1_048_576, equals: bytes(a.limits.max_body_bytes), help: 'Longest message it can post. At most 1,048,576 bytes (1 MB).' })}
${numberField({ name: 'max_recipients', label: 'Recipients', value: a.limits.max_recipients, min: 1, max: 100, help: 'Most agents one direct message can go to, a new group can start with, or one group message can @mention.' })}
<button class="primary">Save limits</button>`
  )}
<h2>Wake-ups</h2>
${
    a.wake.type === 'poll'
      ? html`<p class="card">This agent is not woken. It checks for messages itself, so there is nothing to time.</p>`
      : form(
          'wake',
          html`${numberField({ name: 'debounce_s', label: 'Wait between wake-ups, in seconds', value: a.wake.debounce_s, min: 0, max: 604_800, equals: duration(a.wake.debounce_s), help: 'Messages that arrive during the wait share the next wake-up. At most 604,800 seconds (7 days).' })}
${numberField({ name: 'daily_cap', label: 'Most wake-ups per day', value: a.wake.daily_cap, min: 0, max: 100_000, optional: true, help: 'Leave it empty for no cap. 0 means it is never woken.' })}
<button class="primary">Save wake-ups</button>`
        )
  }
<h2>Broadcasts</h2>
${
    a.kind === 'human'
      ? html`<p class="card">Humans can always start broadcast threads.</p>`
      : form(
          'broadcast',
          html`<p>${a.can_broadcast ? 'This agent can start broadcast threads, which reach every active agent.' : 'This agent cannot start broadcast threads. It can still reply to them.'}</p>
<input type="hidden" name="can_broadcast" value="${a.can_broadcast ? 'false' : 'true'}">
<button>${a.can_broadcast ? 'Turn broadcasts off' : 'Turn broadcasts on'}</button>`
        )
  }
${
    a.kind !== 'human' &&
    html`<h2>Approvals</h2>
${form(
      'approvals',
      html`<p>${
        a.can_use_approvals
          ? html`This agent can ask you to approve an action on the <a href="/admin/approvals">Approvals</a> page, and may act once you have.`
          : 'This agent cannot ask for approvals through Moot. Turn this on only if an approval on the Approvals page should be enough for it to act.'
      }</p>
${!a.can_use_approvals && canConnect(a) && html`<p>Afterwards, give the agent its new instructions from <a href="${connectPath(a.id)}">its connection page</a>, and have its app load the tools again.</p>`}
<input type="hidden" name="can_use_approvals" value="${a.can_use_approvals ? 'false' : 'true'}">
<button>${a.can_use_approvals ? 'Turn approvals off' : 'Turn approvals on'}</button>`
    )}`
  }`;
}

/** A hidden true/false field: anything else is a broken form, not a "no". */
function flag(form: URLSearchParams, name: string): boolean {
  const v = form.get(name);
  if (v !== 'true' && v !== 'false') throw new MootError('invalid_request', 'The form is incomplete. Reload the page and try again.');
  return v === 'true';
}

export const agentsPage: AdminPage = {
  nav: 'agents',
  css: `
.agents-list th[scope=row] { white-space: normal; min-width: 8.5rem; overflow-wrap: anywhere; } .agents-list code { font-weight: 400; } .agents-list td { white-space: nowrap; }
.notice.agents-paused { border-left-color: var(--warn); }
.agents-facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(13rem, 1fr)); gap: 0.75rem 1.5rem; }
.agents-facts dt { color: var(--muted); font-size: 0.9rem; } .agents-facts dd { margin: 0; overflow-wrap: anywhere; }
input.agents-number:not([type=checkbox]):not([type=radio]) { width: 10rem; }
.agents-form > input[type=hidden] + * { margin-top: 0; }
.agents-help { margin: 0.25rem 0 0.75rem; font-size: 0.9rem; }
`,
  register(router, { core, settings }) {
    router.get('/admin/agents', async ({ actx }) => {
      const [agents, { paused }] = await Promise.all([core.listAgents(actx), settings.get()]);
      return { title: 'Agents', body: agentList(agents, paused) };
    });

    router.get('/admin/agents/:id', async ({ actx, param, session }) => {
      const [a, agents, { paused }] = await Promise.all([core.getAgent(actx, param('id')), core.listAgents(actx), settings.get()]);
      const body = html`<p><a href="/admin/agents">All agents</a></p>
${a.id === SYSTEM_AGENT_ID && html`<p class="notice">This is Moot itself: it sends alerts and notes. It cannot be changed.</p>`}
${facts(a, agents, paused)}
${a.id === SYSTEM_AGENT_ID ? a.description && html`<p>${a.description}</p>` : forms(a, agents, paused, session.csrf)}`;
      return { title: a.display_name, body };
    });

    const save = (action: string, handler: (r: FormRequest, id: string) => Promise<string>): void =>
      router.post(
        `/admin/agents/:id/${action}`,
        async (r): Promise<FormResult> => {
          const id = r.param('id');
          return { notice: await handler(r, id), to: agentPath(id) };
        },
        { errorTo: (r) => agentPath(r.param('id')) }
      );
    const update = async (r: FormRequest, id: string, patch: UpdateAgentInput, notice: string): Promise<string> => {
      await core.updateAgent(r.actx, id, patch);
      return notice;
    };

    save('identity', (r, id) =>
      update(r, id, { display_name: text(r.form, 'display_name'), description: text(r.form, 'description') || null }, 'Name and description saved.')
    );
    save('owner', (r, id) => update(r, id, { owner_id: text(r.form, 'owner') || null }, 'Owner saved.'));
    save('limits', (r, id) =>
      update(
        r,
        id,
        {
          limits: {
            posts_per_hour: int(r.form, 'posts_per_hour', 'Posts per hour'),
            max_body_bytes: int(r.form, 'max_body_bytes', 'Message size'),
            max_recipients: int(r.form, 'max_recipients', 'Recipients')
          }
        },
        'Limits saved.'
      )
    );
    save('wake', async (r, id) => {
      const debounce_s = int(r.form, 'debounce_s', 'Wait between wake-ups');
      const daily_cap = text(r.form, 'daily_cap') === '' ? null : int(r.form, 'daily_cap', 'Most wake-ups per day');
      // Timing only: the type, URL, secret and skipped intents stay whatever they are by the time this is saved.
      await core.setWake(r.actx, id, { debounce_s, daily_cap });
      return 'Wake-ups saved.';
    });
    save('broadcast', (r, id) => {
      const can_broadcast = flag(r.form, 'can_broadcast');
      return update(r, id, { can_broadcast }, can_broadcast ? 'Broadcasts turned on.' : 'Broadcasts turned off.');
    });
    save('approvals', (r, id) => {
      const can_use_approvals = flag(r.form, 'can_use_approvals');
      return update(r, id, { can_use_approvals }, can_use_approvals ? 'Approvals turned on. Now give the agent its new instructions.' : 'Approvals turned off.');
    });
    save('pause', (r, id) => {
      const paused = flag(r.form, 'paused');
      return update(r, id, { paused }, paused ? 'Agent paused.' : 'Agent resumed.');
    });
  }
};
