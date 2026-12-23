import { THREAD_KINDS, type MootSettings, type ThreadKind } from '@moot/shared';
import { html, type Html } from '../../html.js';
import { agentText, bodyField, csrfField, isPaused, KIND_LABEL, NO_OWNER, onceField, ownerAgent, reachable, type Agents } from './common.js';

export interface NewInput {
  kind: ThreadKind;
  /** Kept when the form comes back with an error. */
  to: readonly string[];
  subject: string;
  agents: Agents;
  settings: MootSettings;
  csrf: string;
}

export const newPath = (kind: ThreadKind): string => `/admin/threads/new?kind=${kind}`;

export function parseKind(v: string | null | undefined): ThreadKind {
  return THREAD_KINDS.find((k) => k === v) ?? 'direct';
}

const mentionHelp = (id: string): Html => html`Only agents you mention are woken and asked to reply: write <code>@${id}</code>, for example.`;

export function newBody(d: NewInput): Html {
  const me = ownerAgent(d.agents, d.settings);
  const others = me ? reachable(d.agents, me.id) : [];
  const first = others[0];
  const explain: Record<ThreadKind, Html> = {
    direct: html`Goes to the agents you choose. All of them are woken and asked to reply.`,
    group: html`Every member gets every message, and each can see the whole conversation. ${first && mentionHelp(first.id)}`,
    broadcast: html`Goes to every active agent (${others.length}). ${first && mentionHelp(first.id)} Replies come back only to you.`
  };
  return html`<nav class="row threads-kinds" aria-label="Kind of thread">${THREAD_KINDS.map((k) =>
    k === d.kind ? html`<a href="${newPath(k)}" aria-current="page">${KIND_LABEL[k]}</a>` : html`<a href="${newPath(k)}">${KIND_LABEL[k]}</a>`
  )}</nav>
${
  !me
    ? NO_OWNER
    : !first
      ? html`<p class="muted">There are no other active agents to write to.</p>`
      : html`<form method="post" action="/admin/threads/new" class="card threads-post">
${csrfField(d.csrf)}${onceField()}<input type="hidden" name="kind" value="${d.kind}">
<p>You post as <strong>${agentText(d.agents, me.id)}</strong>. ${explain[d.kind]}</p>
${
  d.kind !== 'broadcast' &&
  html`<fieldset class="threads-to"><legend>${d.kind === 'group' ? 'Members' : 'To'} <span class="muted">(at most ${me.limits.max_recipients})</span></legend>${others.map(
    (a) =>
      html`<label><input type="checkbox" name="to" value="${a.id}"${d.to.includes(a.id) && html` checked`}> <span>${agentText(d.agents, a.id)}${isPaused(a, d.settings) && html` <span class="warn">paused</span>`}</span></label>`
  )}</fieldset>`
}
<label for="subject">Subject (optional)</label><input id="subject" name="subject" maxlength="${d.settings.max_subject_chars}" value="${d.subject}">
${bodyField(me)}
<button class="primary">Start thread</button>
</form>`
}`;
}
