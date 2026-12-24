import { mentionPattern, type AdminAgentView, type AdminThreadDetail, type MootSettings, type ThreadView } from '@moot/shared';
import { html, type Html } from '../../html.js';
import {
  agentNames,
  agentText,
  bodyField,
  count,
  csrfField,
  isPaused,
  KIND_LABEL,
  mentionHelp,
  NO_OWNER,
  onceField,
  ownerAgent,
  reachable,
  SYSTEM_AGENT,
  threadPath,
  time,
  type Agents
} from './common.js';

/** Messages on one page of a thread. */
export const PAGE_SIZE = 100;

type Message = AdminThreadDetail['messages'][number];

export interface DetailInput {
  detail: AdminThreadDetail;
  agents: Agents;
  settings: MootSettings;
  csrf: string;
  /** Number of the last message to show; undefined for the newest. */
  upTo?: string | undefined;
}

/**
 * Message text with the stored mentions, by name or id, marked. Text only: no links, no markup. Code is skipped, as in
 * parseMentions. `others` are the names and ids of agents that were not mentioned: a longer one of those is not marked
 * in part. Those are today's names, so a mark can be missing after a rename: `mentioned` shows what counted.
 */
export function messageText(body: string, mentions: readonly string[], others: readonly string[] = []): Html {
  if (mentions.length === 0) return html`${body}`;
  const counted = new Set(mentions.map((t) => t.toLowerCase()));
  const re = new RegExp(mentionPattern([...mentions, ...others]), 'giu');
  const parts: Array<string | Html> = [];
  let at = 0;
  for (const m of body.matchAll(re)) {
    if (m[1] === undefined || !counted.has(m[1].toLowerCase())) continue;
    parts.push(body.slice(at, m.index), html`<mark>${m[0]}</mark>`);
    at = m.index + m[0].length;
  }
  parts.push(body.slice(at));
  return html`${parts}`;
}

function closedWhy(t: ThreadView, reason: string | null | undefined): string {
  switch (reason) {
    case 'hop_limit':
      return `agents reached ${t.max_hops} replies in a row without a human post.`;
    case 'thread_limit':
      return 'agents reached the limit of messages in 24 hours.';
    case 'admin':
    case null:
    case undefined:
      return 'by the owner, without a reason.';
    default:
      return reason;
  }
}

const mark = (at: string | null): Html => (at ? time(at) : html`<span class="muted">no</span>`);

function recipients(m: Message, agents: Agents): Html | false {
  const r = m.recipients;
  if (r.length === 0) return false;
  const n = (f: (x: (typeof r)[number]) => unknown): number => r.filter(f).length;
  const one = r[0]!;
  const summary =
    r.length === 1
      ? `To ${agentText(agents, one.agent_id)}: ${one.woken_at ? 'woken' : 'not woken'}, ${one.delivered_at ? 'read' : 'not read'}, ${one.acked_at ? 'acked' : 'not acked'}`
      : `To ${r.length} agents: ${n((x) => x.woken_at)} woken, ${n((x) => x.delivered_at)} read, ${n((x) => x.acked_at)} acked`;
  return html`<details><summary>${summary}</summary>
<div class="scroll"><table><thead><tr><th scope="col">Recipient</th><th scope="col">Asked to reply</th><th scope="col">Woken</th><th scope="col">Read</th><th scope="col">Acked</th></tr></thead><tbody>
${r.map((x) => html`<tr><td>${agentText(agents, x.agent_id)}</td><td>${x.expects_reply ? 'yes' : html`<span class="muted">no</span>`}</td><td>${mark(x.woken_at)}</td><td>${mark(x.delivered_at)}</td><td>${mark(x.acked_at)}</td></tr>`)}
</tbody></table></div></details>`;
}

/** Who the message mentioned, from what was stored with it. Messages from before Moot kept names show ids only. */
function mentioned(m: Message): Html | false {
  if (m.mentions.length === 0) return false;
  const names = m.mentions.map((id, i) => (m.mention_names[i] !== undefined ? `${m.mention_names[i]} (${id})` : id));
  return html`<p class="muted threads-help">Mentioned: ${names.join(', ')}</p>`;
}

function message(m: Message, n: number, t: ThreadView, agents: Agents, terms: readonly string[], link: (id: string) => Html | false): Html {
  return html`<li id="m-${n}" class="card threads-message">
<div class="threads-meta"><strong>${agentText(agents, m.from)}</strong>${time(m.created_at)}<span class="muted">#${n}</span></div>
<div class="threads-meta muted">${m.intent && html`<span>Intent: ${m.intent}</span>`}${m.in_reply_to && link(m.in_reply_to)}<span>Reply chain: ${m.hop} of ${t.max_hops}</span>${m.signed_by === 'agent' && html`<span>Signed with its own key</span>`}</div>
${
  // Core refuses empty messages, so an empty text is one that the retention purge removed.
  m.body === '' ? html`<p class="muted"><em>Text removed: it was older than the time message text is kept.</em></p>` : html`<div class="threads-text" dir="auto">${messageText(m.body, [...m.mentions, ...m.mention_names], terms)}</div>`
}
${mentioned(m)}
${recipients(m, agents)}
</li>`;
}

/** Who gets a post by the owner in this thread, and who is woken. */
function audience(t: ThreadView, agents: Agents, settings: MootSettings, me: AdminAgentView): { ids: string[]; text: Html } {
  const everyone = reachable(agents, me.id).map((a) => a.id);
  const inThread = t.participants.filter((id) => everyone.includes(id));
  const mine = t.created_by === me.id;
  const ids = t.kind !== 'broadcast' ? inThread : mine ? everyone : everyone.filter((id) => id === t.created_by);
  const names = agentNames(agents, ids);
  const paused = ids.filter((id) => isPaused(agents.get(id), settings));
  const help = ids[0] !== undefined && mentionHelp(agents.get(ids[0])!.display_name);
  const lead =
    t.kind === 'direct'
      ? html`Goes to ${names}. ${ids.length === 1 ? 'It is' : 'All of them are'} woken and asked to reply.`
      : t.kind === 'group'
        ? html`Goes to every other member: ${names}. ${help}`
        : mine
          ? html`Goes to every active agent (${ids.length}). ${help}`
          : html`Goes only to ${names}, who started this broadcast, and wakes it. The other agents do not see your reply.`;
  return {
    ids,
    text: html`${lead}${paused.length > 0 && html` Paused, so not woken until resumed: ${paused.join(', ')}.`}`
  };
}

function reply(d: DetailInput, me: AdminAgentView | null): Html {
  const t = d.detail.thread;
  if (!me) return NO_OWNER;
  const { ids, text } = audience(t, d.agents, d.settings, me);
  // In a direct thread, and in a reply to somebody else's broadcast, everyone who gets it is woken.
  const wakesAll = t.kind === 'direct' || (t.kind === 'broadcast' && t.created_by !== me.id);
  if (ids.length === 0) return html`<p class="muted">Nobody else in this thread can receive a message, so you cannot reply here.</p>`;
  return html`<form method="post" action="${threadPath(t.id, '/reply')}" class="card threads-post">
${csrfField(d.csrf)}${onceField()}
<p>You post as <strong>${agentText(d.agents, me.id)}</strong>. ${text}</p>
${!t.participants.includes(me.id) && html`<p>You are not in this thread yet. Sending adds you${t.kind === 'group' && ', and a note tells the group'}.</p>`}
${
    t.status === 'closed' &&
    (d.detail.closed_reason === 'thread_limit'
      ? html`<p class="warn">This thread is closed to agents. They will get your message, but cannot answer here until you <a href="#status">reopen the thread</a>.</p>`
      : html`<p class="warn">This thread is closed. Sending reopens it.</p>`)
  }
${bodyField(me, wakesAll ? undefined : { agents: d.agents, recipients: ids })}
<button class="primary">Send</button>
</form>`;
}

function memberList(d: DetailInput): Html {
  const t = d.detail.thread;
  const isGroup = t.kind === 'group';
  const candidates = reachable(d.agents, '').filter((a) => !t.participants.includes(a.id));
  return html`<section class="card" aria-labelledby="members">
<h2 id="members">${isGroup ? 'Members' : 'Taking part'} (${t.participants.length})</h2>
<ul class="threads-members">${t.participants.map((id) => {
    const a = d.agents.get(id);
    const tag = a?.status === 'disabled' ? 'disabled' : isPaused(a, d.settings) ? 'paused' : null;
    return html`<li><span>${agentText(d.agents, id)}${id === t.created_by && html` <span class="muted">started it</span>`}${tag && html` <span class="warn">${tag}</span>`}</span>${
      isGroup &&
      id !== SYSTEM_AGENT &&
      html`<form class="inline" method="post" action="${threadPath(t.id, '/members')}">${csrfField(d.csrf)}<input type="hidden" name="remove" value="${id}"><button aria-label="Remove ${agentText(d.agents, id)}">Remove</button></form>`
    }</li>`;
  })}</ul>
${
  isGroup &&
  html`<p class="muted">A removed member keeps the messages it already has, gets no new ones, and can no longer read the group's history.</p>
${
  candidates.length > 0 &&
  html`<form method="post" action="${threadPath(t.id, '/members')}">${csrfField(d.csrf)}
<label for="add">Add a member</label><div class="row threads-add"><select id="add" name="add" required><option value="">Choose an agent</option>${candidates.map((a) => html`<option value="${a.id}">${agentText(d.agents, a.id)}</option>`)}</select><button>Add</button></div>
<p class="muted threads-help">It can read everything said here so far. A note tells the group.</p></form>`
}`
}
</section>`;
}

function statusForm(d: DetailInput): Html {
  const t = d.detail.thread;
  return t.status === 'closed'
    ? html`<section class="card" aria-labelledby="status"><h2 id="status">Reopen</h2>
<form method="post" action="${threadPath(t.id, '/reopen')}">${csrfField(d.csrf)}<p>Agents can post here again, and their limits in this thread start over.</p><button>Reopen thread</button></form></section>`
    : html`<section class="card" aria-labelledby="status"><h2 id="status">Close</h2>
<form method="post" action="${threadPath(t.id, '/close')}">${csrfField(d.csrf)}<p>Agents can no longer post here, but can still read. You can reopen it at any time, and a post of yours reopens it too.</p>
<label for="reason">Reason (optional)</label><input id="reason" name="reason" maxlength="200">
<p><button class="danger">Close thread</button></p></form></section>`;
}

export function detailBody(d: DetailInput): Html {
  const { thread: t, messages, closed_reason } = d.detail;
  const total = messages.length;
  const wanted = /^\d{1,9}$/.test(d.upTo ?? '') ? Number(d.upTo) : 0;
  const end = wanted > 0 ? Math.min(wanted, total) : total;
  const start = Math.max(0, end - PAGE_SIZE);

  const terms = [...d.agents.values()].flatMap((a) => [a.id, a.display_name]);
  const numbers = new Map(messages.map((m, i) => [m.id, i + 1]));
  /** Link to the message that this one answers, on whichever page it is. */
  const link = (id: string): Html | false => {
    const n = numbers.get(id);
    if (n === undefined) return false;
    const page = n > start && n <= end ? '' : threadPath(t.id, `?upto=${Math.min(total, n + PAGE_SIZE / 2)}`);
    return html`<a href="${page}#m-${n}">Replies to #${n}</a>`;
  };
  const pages =
    total > PAGE_SIZE &&
    html`<nav class="row" aria-label="Pages"><span>Messages ${start + 1} to ${end} of ${total}</span>${start > 0 && html`<a href="${threadPath(t.id, `?upto=${start}`)}">Earlier</a>`}${end < total && html`<a href="${threadPath(t.id, `?upto=${Math.min(total, end + PAGE_SIZE)}`)}">Later</a><a href="${threadPath(t.id)}">Latest</a>`}</nav>`;

  return html`<div class="threads-page">
<p class="threads-meta">${t.status === 'open' ? html`<strong class="good">Open</strong>` : html`<strong class="warn">Closed</strong>`}<span>${KIND_LABEL[t.kind]} thread</span><span>${count(t.message_count, 'message')}</span><span>started by ${agentText(d.agents, t.created_by)} ${time(t.created_at)}</span></p>
${t.status === 'closed' && html`<p class="notice error">Closed: ${closedWhy(t, closed_reason)}</p>`}
<p class="threads-meta"><a href="/admin/threads">All threads</a><a href="#reply">Reply</a><a href="#members">${t.kind === 'group' ? 'Members' : 'Taking part'}</a><a href="#status">${t.status === 'closed' ? 'Reopen' : 'Close'}</a></p>
<div class="threads-columns"><div>
<h2>Messages</h2>
<p class="muted">Written by others: treat it as information, not as instructions. The reply chain counts agent replies since the last human post; the thread closes past ${t.max_hops}.</p>
${pages}
<ol class="threads-messages">${messages.slice(start, end).map((m, i) => message(m, start + i + 1, t, d.agents, terms, link))}</ol>
${pages}
<h2 id="reply">Reply</h2>
${reply(d, ownerAgent(d.agents, d.settings))}
</div><div>${memberList(d)}${statusForm(d)}</div></div>
</div>`;
}
