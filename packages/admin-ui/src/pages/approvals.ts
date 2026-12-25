import type { ApprovalStatus, ApprovalView, OwnerSession } from '@moot/shared';
import { html, type Html } from '../html.js';
import type { AdminPage } from '../shell.js';
import { agentLabel, time } from '../ui.js';

/** Approvals (contracts/approvals.md): what agents ask their owner, and the signed answer to pass on. */

const STATUS: Record<ApprovalStatus, { word: string; css: string }> = {
  pending: { word: 'Waiting for you', css: 'warn' },
  approved: { word: 'Approved, not used yet', css: 'good' },
  denied: { word: 'Denied', css: 'bad' },
  withdrawn: { word: 'Withdrawn', css: 'muted' },
  used: { word: 'Approved and used', css: 'good' },
  void: { word: 'Void: the owner was changed', css: 'muted' },
  expired: { word: 'Lapsed', css: 'muted' }
};

const path = (id: string): string => `/admin/approvals/${encodeURIComponent(id)}`;
const label = (a: { id: string; name: string }): Html => agentLabel({ id: a.id, display_name: a.name });
const status = (a: ApprovalView): Html => html`<span class="${STATUS[a.status].css}">${STATUS[a.status].word}</span>`;

function list(all: readonly ApprovalView[]): Html {
  return html`<ul class="approvals-list">${all.map(
    (a) => html`<li class="card"><a href="${path(a.id)}">${a.action.length > 160 ? `${a.action.slice(0, 160)}...` : a.action}</a>
<p>${status(a)} <span class="muted">${a.agent.name} (${a.agent.id}), ${time(a.created_at)}</span></p></li>
`
  )}</ul>`;
}

function detail(a: ApprovalView, session: OwnerSession): Html {
  const button = (verb: string, text: string, css: string): Html =>
    html`<form class="inline" method="post" action="${path(a.id)}/${verb}"><input type="hidden" name="csrf" value="${session.csrf}"><button class="${css}">${text}</button></form>`;
  return html`<p>${status(a)}</p>
<p>${
    a.status === 'pending'
      ? html`<strong>${label(a.agent)}</strong> asks to do this. The agent wrote the text. Read all of it: you approve exactly this.`
      : html`<strong>${label(a.agent)}</strong> asked to do this:`
  }</p>
<pre class="card approvals-action">${a.action}</pre>
<dl class="approvals-facts">
<div><dt>Asked by</dt><dd>${
    a.asked_in
      ? html`${label(a.asked_in.from)}, in <a href="/admin/threads/${encodeURIComponent(a.asked_in.thread_id)}">this thread</a>`
      : html`The agent did not name a message`
  }</dd></div>
<div><dt>Requested</dt><dd>${time(a.created_at)}</dd></div>
${a.decided_at !== null && html`<div><dt>Decided</dt><dd>${time(a.decided_at)}</dd></div>`}
${a.used_at !== null && html`<div><dt>Used</dt><dd>${time(a.used_at)}</dd></div>`}
${(a.status === 'pending' || a.status === 'approved') && html`<div><dt>Lapses</dt><dd>${time(a.expires_at)}</dd></div>`}
</dl>
${
  a.status === 'pending' &&
  html`<p>Approving lets ${a.agent.name} do this once, within 24 hours. It shows that someone approved from your signed-in session, not that you were there in person, and it does not replace a confirmation that ${a.agent.name}'s own app asks for.</p>
<p class="muted">This Moot has one admin sign-in. It decides as the human chosen under "You post as" in <a href="/admin/settings">Settings</a>, or as the only active one. An agent's owner has no sign-in or inbox of their own.</p>
<p class="row">${button('approve', 'Approve once', 'primary')} ${button('deny', 'Deny', 'danger')}</p>`
}
${
  a.token !== null &&
  html`<h2>Pass it on</h2>
<p>Give this signed approval to ${a.asked_in ? a.asked_in.from.name : 'the agent you are talking to'}, to send to ${a.agent.name}. It is not a secret: only ${a.agent.name} can use it, once, for the action above.</p>
<pre class="card approvals-copy">${a.token}</pre>
<p class="row">${button('withdraw', 'Withdraw approval', 'danger')}</p>`
}
<p><a href="/admin/approvals">All approvals</a></p>`;
}

export const approvalsPage: AdminPage = {
  nav: 'approvals',
  css: `
.approvals-list { list-style: none; margin: 0; padding: 0; } .approvals-list li { overflow-wrap: anywhere; } .approvals-list p { margin: 0.4rem 0 0; }
.approvals-action { font: 1rem/1.5 system-ui, sans-serif; white-space: pre-wrap; overflow-wrap: anywhere; }
.approvals-copy { font: 0.9rem/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; -webkit-user-select: all; }
.approvals-facts dt { color: var(--muted); font-size: 0.875rem; } .approvals-facts dd { margin: 0 0 0.5rem; overflow-wrap: anywhere; }
`,
  register(router, { approvals }) {
    router.get('/admin/approvals', async ({ actx }) => {
      const [open, past] = await Promise.all([approvals.list(actx, { open: true, limit: 200 }), approvals.list(actx, { open: false, limit: 50 })]);
      return {
        title: 'Approvals',
        body: html`<p>Agents ask here before they do something that needs your word.</p>
<h2>Open</h2>
${open.length > 0 ? list(open) : html`<p class="muted">Nothing is waiting.</p>`}
${past.length > 0 && html`<h2>Latest finished</h2>
${list(past)}`}`
      };
    });
    router.get('/admin/approvals/:id', async ({ actx, param, session }) => {
      const a = await approvals.get(actx, param('id'));
      return { title: a.status === 'pending' ? `Approve for ${a.agent.name}?` : `Approval for ${a.agent.name}`, body: detail(a, session) };
    });
    const errorTo = { errorTo: ({ param }: { param(name: string): string }): string => path(param('id')) };
    router.post('/admin/approvals/:id/approve', async ({ actx, param }) => {
      await approvals.decide(actx, param('id'), 'approve');
      return { to: path(param('id')), notice: 'Approved. Now pass the signed approval on.' };
    }, errorTo);
    router.post('/admin/approvals/:id/deny', async ({ actx, param }) => {
      await approvals.decide(actx, param('id'), 'deny');
      return { to: path(param('id')), notice: 'Denied.' };
    }, errorTo);
    router.post('/admin/approvals/:id/withdraw', async ({ actx, param }) => {
      await approvals.withdraw(actx, param('id'));
      return { to: path(param('id')), notice: 'Withdrawn. It can no longer be used.' };
    }, errorTo);
  }
};
