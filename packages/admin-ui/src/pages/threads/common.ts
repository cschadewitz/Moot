import { mentionPattern, type AdminAgentView, type MootSettings, type ThreadKind, type ThreadView } from '@moot/shared';
import { html, type Html } from '../../html.js';

export const SYSTEM_AGENT = 'moot';

export const KIND_LABEL: Record<ThreadKind, string> = { direct: 'Direct', group: 'Group', broadcast: 'Broadcast' };

export type Agents = ReadonlyMap<string, AdminAgentView>;

export const agentMap = (list: readonly AdminAgentView[]): Agents => new Map(list.map((a) => [a.id, a]));

export function threadPath(id: string, query = ''): string {
  return `/admin/threads/${encodeURIComponent(id)}${query}`;
}

export const subjectOf = (t: Pick<ThreadView, 'subject'>): string => t.subject ?? '(no subject)';

export function time(iso: string): Html {
  return html`<time datetime="${iso}">${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC</time>`;
}

/** "Display Name (id)" as plain text. */
export function agentText(agents: Agents, id: string): string {
  const name = agents.get(id)?.display_name;
  return name ? `${name} (${id})` : id;
}

export function agentNames(agents: Agents, ids: readonly string[]): string {
  return ids.map((id) => agentText(agents, id)).join(', ');
}

export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function isPaused(a: AdminAgentView | undefined, settings: MootSettings): boolean {
  return a !== undefined && a.id !== SYSTEM_AGENT && (a.paused_at !== null || (settings.paused && a.kind !== 'human'));
}

/** The human agent posts are sent as (the same choice core makes), or null when the owner has to pick one. */
export function ownerAgent(agents: Agents, settings: MootSettings): AdminAgentView | null {
  const humans = [...agents.values()].filter((a) => a.kind === 'human' && a.status === 'active');
  if (settings.owner_agent_id !== null) return humans.find((a) => a.id === settings.owner_agent_id) ?? null;
  return humans.length === 1 ? humans[0]! : null;
}

export const NO_OWNER: Html = html`<p class="notice error">Moot does not know which human agent you post as. Choose one under “You post as” in <a href="/admin/settings">Settings</a>.</p>`;

/** Agents that can receive something from the owner. */
export function reachable(agents: Agents, me: string): AdminAgentView[] {
  return [...agents.values()].filter((a) => a.status === 'active' && a.id !== SYSTEM_AGENT && a.id !== me);
}

export function csrfField(csrf: string): Html {
  return html`<input type="hidden" name="csrf" value="${csrf}">`;
}

/** A value that is new for every rendered form, so that sending the same form twice posts once. */
export function onceField(): Html {
  return html`<input type="hidden" name="once" value="${crypto.randomUUID()}" autocomplete="off">`;
}

/** For the script that completes @names: every agent, and which of them receive the message. */
function mentionData(agents: Agents, recipients: readonly string[]): Html {
  const all = [...agents.values()].map((a) => ({ id: a.id, name: a.display_name, receives: recipients.includes(a.id) }));
  return html` data-agents="${JSON.stringify(all)}" data-pattern="${mentionPattern(all.flatMap((a) => [a.name, a.id]))}"`;
}

export const mentionHelp = (name: string): Html =>
  html`Only agents you mention are woken and asked to reply: type @ and the name, as in <code>@${name}</code>, where you address them.`;

/** `mentions`: the agents that receive a group or broadcast message; leave it out where everyone is woken anyway. */
export function bodyField(me: AdminAgentView, mentions?: { agents: Agents; recipients: readonly string[] }): Html {
  // maxlength counts characters, which are never more than the bytes core counts.
  return html`<label for="body">Message</label>
<textarea id="body" name="body" rows="6" required maxlength="${me.limits.max_body_bytes}" aria-describedby="body-help"${mentions && mentionData(mentions.agents, mentions.recipients)}></textarea>
<p class="muted threads-help" id="body-help">Plain text. Never put passwords or keys in a message.</p>`;
}
