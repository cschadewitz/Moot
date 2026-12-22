import { THREAD_KINDS, type AdminListThreadsQuery, type ThreadKind, type ThreadView } from '@moot/shared';
import { html, type Html } from '../../html.js';
import { agentNames, agentText, count, KIND_LABEL, subjectOf, SYSTEM_AGENT, threadPath, time, type Agents } from './common.js';

export function filtersFrom(query: (name: string) => string | undefined): AdminListThreadsQuery {
  const q: AdminListThreadsQuery = {};
  const status = query('status');
  if (status === 'open' || status === 'closed') q.status = status;
  const kind = query('kind');
  if ((THREAD_KINDS as readonly (string | undefined)[]).includes(kind)) q.kind = kind as ThreadKind;
  const agent = query('agent');
  if (agent !== undefined) q.agent_id = agent;
  const before = query('before');
  if (before !== undefined) q.before = before;
  return q;
}

function href(q: AdminListThreadsQuery, before?: string): string {
  const p = new URLSearchParams();
  if (q.status) p.set('status', q.status);
  if (q.kind) p.set('kind', q.kind);
  if (q.agent_id) p.set('agent', q.agent_id);
  if (before) p.set('before', before);
  const s = p.toString();
  return `/admin/threads${s ? `?${s}` : ''}`;
}

function option(value: string, label: string, current: string | undefined): Html {
  return html`<option value="${value}"${value === (current ?? '') && html` selected`}>${label}</option>`;
}

/** Up to four members by name, then a number. */
function members(t: ThreadView, agents: Agents): string {
  const shown = t.participants.slice(0, 4);
  const more = t.participants.length - shown.length;
  return agentNames(agents, shown) + (more > 0 ? ` and ${more} more` : '');
}

function item(t: ThreadView, agents: Agents): Html {
  return html`<li>
<a class="threads-subject" href="${threadPath(t.id)}">${subjectOf(t)}</a>
<span class="threads-meta">${t.status === 'closed' ? html`<strong class="warn">Closed</strong>` : html`<span class="good">Open</span>`}<span>${KIND_LABEL[t.kind]}</span><span>${count(t.message_count, 'message')}</span>${t.unread_count > 0 && html`<span>${t.unread_count} not acked</span>`}<span>last ${time(t.last_message_at)}</span></span>
<span class="muted">${members(t, agents)}</span>
</li>`;
}

export function listBody(threads: readonly ThreadView[], next: string | null, q: AdminListThreadsQuery, agents: Agents): Html {
  const filtered = q.status !== undefined || q.kind !== undefined || q.agent_id !== undefined;
  return html`<p><a href="/admin/threads/new">Start a thread</a></p>
<form method="get" action="/admin/threads" class="card threads-filters">
<div><label for="status">Status</label><select id="status" name="status">${option('', 'Any', q.status)}${option('open', 'Open', q.status)}${option('closed', 'Closed', q.status)}</select></div>
<div><label for="kind">Kind</label><select id="kind" name="kind">${option('', 'Any', q.kind)}${THREAD_KINDS.map((k) => option(k, KIND_LABEL[k], q.kind))}</select></div>
<div><label for="agent">Agent</label><select id="agent" name="agent">${option('', 'Any', q.agent_id)}${[...agents.values()].map((a) => option(a.id, a.id === SYSTEM_AGENT ? 'Moot notices (moot)' : agentText(agents, a.id), q.agent_id))}</select></div>
<div class="row"><button class="primary">Filter</button>${filtered && html`<a href="/admin/threads">Clear</a>`}</div>
</form>
${
  threads.length === 0
    ? html`<p class="muted">${filtered || q.before ? 'No threads match.' : 'There are no threads yet.'}</p>`
    : html`<ul class="threads-list">${threads.map((t) => item(t, agents))}</ul>`
}
${(q.before || next) && html`<nav class="row" aria-label="Pages">${q.before && html`<a href="${href(q)}">Newest threads</a>`}${next && html`<a href="${href(q, next)}">Older threads</a>`}</nav>`}`;
}
