import {
  LIMITS,
  MootError,
  parseMentions,
  type Queryable,
  type ThreadKind,
  type UpdateThreadMembersResult
} from '@moot/shared';
import { SYSTEM_AGENT_ID, type AgentRow } from './agents.js';
import type { MessageSigner } from './signing.js';
import { insertMessage } from './store.js';
import { threadClosed } from './threads.js';
import { asInput, invalid, optString } from './util.js';

/** Group and broadcast threads (contracts/groups.md): who a message reaches, and group membership. */

// ---------------------------------------------------------------------------
// Who a post reaches
// ---------------------------------------------------------------------------

export interface Audience {
  recipients: string[];
  /** Recipients the body @mentions. Empty in a direct thread. */
  mentions: string[];
  mentionNames: string[];
  wake: string[];
}

/** The ids among `ids` that are active agents. */
export async function activeAgents(q: Queryable, ids: string[]): Promise<Set<string>> {
  const r = await q.query<{ id: string }>(`SELECT id FROM agents WHERE id = ANY($1::text[]) AND status = 'active'`, [ids]);
  return new Set(r.rows.map((x) => x.id));
}

export function unknownAgents(unknown: string[]): MootError {
  return new MootError('unknown_agent', `Unknown or disabled agent(s): ${unknown.join(', ')}`, { details: { unknown } });
}

export interface AudienceQuery {
  kind: ThreadKind;
  sender: AgentRow;
  body: string;
  /** `mentions` as given: each must be a recipient that the body mentions. */
  mentions: string[];
  /** null for a new thread. Its row must be locked, so that member changes and posts take turns. */
  thread: { id: string; created_by: string } | null;
  /** `to` as given. In an existing group or broadcast it is only checked. */
  to: string[] | undefined;
  /** Checked recipients of a direct thread or a new group. */
  named: string[];
}

export async function resolveAudience(tx: Queryable, q: AudienceQuery): Promise<Audience> {
  if (q.kind === 'direct') {
    // Everyone in `to` is woken, so a list adds nothing here. It may not name anybody else.
    requireRecipients(q.mentions, q.named);
    return { recipients: q.named, mentions: [], mentionNames: [], wake: q.named };
  }

  const isReply = q.kind === 'broadcast' && q.thread !== null && q.thread.created_by !== q.sender.id;
  let recipients: string[];
  if (q.kind === 'group') recipients = q.thread ? await groupRecipients(tx, q.thread.id, q.to) : q.named;
  else recipients = await broadcastRecipients(tx, q, isReply ? q.thread!.created_by : null);
  recipients = recipients.filter((id) => id !== q.sender.id && id !== SYSTEM_AGENT_ID).sort();
  if (recipients.length === 0) throw invalid('There is nobody else in this thread to receive the message');

  // Every agent counts here, recipient or not: `@bob-` never means bob while there is an agent bob-.
  const agents = (await tx.query<{ id: string; name: string; status: string }>('SELECT id, display_name AS name, status FROM agents')).rows;
  const nameOf = new Map(agents.map((a) => [a.id, a.name]));
  const unknown = q.mentions.filter((id) => !agents.some((a) => a.id === id && a.status === 'active'));
  if (unknown.length > 0) throw unknownAgents(unknown);
  requireRecipients(q.mentions, recipients);
  const mentions = parseMentions(q.body, agents).filter((id) => recipients.includes(id));
  const unwritten = q.mentions.filter((id) => !mentions.includes(id));
  if (unwritten.length > 0) {
    // Agents from before names had to differ: where the name means somebody else, only the id works.
    const term = (id: string): string => (parseMentions(`@${nameOf.get(id)}`, agents)[0] === id ? nameOf.get(id)! : id);
    const names = unwritten.map((id) => `"@${term(id)}"`).join(', ');
    throw invalid(`In mentions but not in the body: ${unwritten.join(', ')}. Write ${names} in the body, at the part that is for that agent.`, {
      missing: unwritten
    });
  }
  if (mentions.length > q.sender.max_recipients) {
    throw new MootError('too_many_recipients', `At most ${q.sender.max_recipients} mentions per message`, {
      details: { max: q.sender.max_recipients }
    });
  }
  // A reply to a broadcast goes to its creator alone and wakes it, mentioned or not.
  return { recipients, mentions, mentionNames: mentions.map((id) => nameOf.get(id)!), wake: isReply ? recipients : mentions };
}

function requireRecipients(mentions: string[], recipients: string[]): void {
  const outside = mentions.filter((id) => !recipients.includes(id));
  if (outside.length > 0) throw invalid(`In mentions but not receiving this message: ${outside.join(', ')}`, { not_recipients: outside });
}

async function groupRecipients(tx: Queryable, threadId: string, to: string[] | undefined): Promise<string[]> {
  const r = await tx.query<{ id: string; status: string }>(
    'SELECT a.id, a.status FROM thread_participants p JOIN agents a ON a.id = p.agent_id WHERE p.thread_id = $1',
    [threadId]
  );
  const members = new Set(r.rows.map((x) => x.id));
  const outside = (to ?? []).filter((id) => !members.has(id));
  if (outside.length > 0) {
    throw invalid(`Not in this group: ${outside.join(', ')}. Leave out \`to\`, or add them with update_thread_members first.`);
  }
  return r.rows.filter((x) => x.status === 'active').map((x) => x.id);
}

async function broadcastRecipients(tx: Queryable, q: AudienceQuery, replyTo: string | null): Promise<string[]> {
  if (!q.thread) {
    if (q.to !== undefined) throw invalid('A broadcast goes to every active agent; leave out `to`');
    if (q.sender.kind !== 'human' && !q.sender.can_broadcast) {
      throw new MootError('forbidden', 'This agent may not start broadcasts', { details: { reason: 'broadcast_disabled' } });
    }
  }
  const r = await tx.query<{ id: string }>(`SELECT id FROM agents WHERE status = 'active'`);
  const active = r.rows.map((x) => x.id);
  const unknown = (q.to ?? []).filter((id) => !active.includes(id));
  if (unknown.length > 0) throw unknownAgents(unknown);
  return replyTo === null ? active : active.filter((id) => id === replyTo);
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

export interface MemberChange {
  threadId: string;
  add: string[];
  remove: string[];
}

export function parseIds(v: unknown, name: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 64)) {
    throw invalid(`${name} must be an array of agent ids`);
  }
  return [...new Set(v as string[])];
}

export function parseMemberChange(raw: unknown): MemberChange {
  const o = asInput(raw);
  const threadId = optString(o.thread_id, 'thread_id', 64);
  if (!threadId) throw invalid('thread_id is required');
  const add = parseIds(o.add, 'add');
  const remove = parseIds(o.remove, 'remove');
  if (add.length + remove.length === 0) throw invalid('Give at least one agent id in add or remove');
  const both = add.filter((id) => remove.includes(id));
  if (both.length > 0) throw invalid(`The same id is in add and remove: ${both.join(', ')}`);
  if (add.includes(SYSTEM_AGENT_ID)) throw invalid('The moot system agent cannot join a group');
  return { threadId, add, remove };
}

/**
 * Add and remove members of a group, inside the caller's transaction. `by` is the member asking, or null for the
 * owner acting from the admin side, who needs no membership and may change anyone.
 */
export async function changeMembers(tx: Queryable, c: MemberChange, by: { id: string; human: boolean } | null, sign: MessageSigner): Promise<UpdateThreadMembersResult> {
  // The same lock a post takes, so a message goes to the members before the change or after it, never a mix.
  const th = await tx.query<{ kind: ThreadKind; status: string; closed_reason: string | null; created_by: string }>(
    'SELECT kind, status, closed_reason, created_by FROM threads WHERE id = $1 FOR UPDATE',
    [c.threadId]
  );
  const thread = th.rows[0];
  if (!thread) throw new MootError('not_found', 'Thread not found');
  const loadMembers = async (): Promise<string[]> => {
    const r = await tx.query<{ agent_id: string }>(
      'SELECT agent_id FROM thread_participants WHERE thread_id = $1 ORDER BY joined_at, agent_id',
      [c.threadId]
    );
    return r.rows.map((x) => x.agent_id);
  };
  const members = await loadMembers();
  if (by && !members.includes(by.id)) throw new MootError('not_participant', 'You are not a participant in this thread');
  if (thread.kind !== 'group') throw invalid('Only group threads have members to change');
  if (by && !by.human) {
    if (thread.status === 'closed') throw threadClosed(thread.closed_reason);
    if (thread.created_by !== by.id && c.remove.some((id) => id !== by.id)) {
      throw new MootError('forbidden', 'Only the creator of the group or a human may remove other members');
    }
  }

  const added = c.add.filter((id) => !members.includes(id));
  const removed = c.remove.filter((id) => members.includes(id));
  if (added.length > 0) {
    const active = await activeAgents(tx, added);
    const unknown = added.filter((id) => !active.has(id));
    if (unknown.length > 0) throw unknownAgents(unknown);
    checkGroupSize(members.length - removed.length + added.length);
  }
  if (removed.length > 0) {
    await tx.query('DELETE FROM thread_participants WHERE thread_id = $1 AND agent_id = ANY($2::text[])', [c.threadId, removed]);
  }
  if (added.length > 0) {
    await tx.query('INSERT INTO thread_participants (thread_id, agent_id) SELECT $1, a FROM unnest($2::text[]) AS a', [c.threadId, added]);
    await insertMessage(tx, {
      threadId: c.threadId,
      from: SYSTEM_AGENT_ID,
      body: `${added.join(', ')} joined the group, added by ${by ? by.id : 'the owner'}.`,
      intent: 'info',
      inReplyTo: null,
      hop: 0,
      source: 'service',
      idempotencyKey: null,
      recipients: await groupRecipients(tx, c.threadId, undefined),
      wake: []
    }, sign);
  }
  return { thread_id: c.threadId, members: await loadMembers(), added, removed };
}

export function checkGroupSize(members: number): void {
  if (members > LIMITS.maxGroupMembers) {
    throw invalid(`A group may have at most ${LIMITS.maxGroupMembers} members`, { max: LIMITS.maxGroupMembers });
  }
}
