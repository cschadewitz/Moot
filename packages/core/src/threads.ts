import { MootError, type Queryable, type ThreadKind, type ThreadStatus, type ThreadView } from '@moot/shared';
import { isoReq } from './util.js';

/**
 * Whether a human post opens a closed thread. Not after the 24-hour message limit: the count would go on and close
 * it again on the next agent post, so only the owner's Reopen, which restarts the count, does.
 */
export const humanPostReopens = (closedReason: string | null): boolean => closedReason !== 'thread_limit';

/** The answer to an agent that acts in a closed thread. */
export function threadClosed(closedReason: string | null): MootError {
  return new MootError(
    'thread_closed',
    humanPostReopens(closedReason)
      ? 'This thread is closed. A human must post in it to reopen it.'
      : 'This thread is closed: it reached its limit of messages in 24 hours. Only the owner can reopen it, on the admin page or with the CLI.'
  );
}

export interface ThreadViewRow {
  id: string;
  kind: ThreadKind;
  subject: string | null;
  status: ThreadStatus;
  created_by: string;
  created_at: Date;
  last_message_at: Date;
  max_hops: number;
  participants: string[];
  message_count: number;
  unread_count: number;
}

export function toThreadView(r: ThreadViewRow): ThreadView {
  const v: ThreadView = {
    id: r.id,
    kind: r.kind,
    participants: r.participants ?? [],
    status: r.status,
    created_by: r.created_by,
    created_at: isoReq(r.created_at),
    last_message_at: isoReq(r.last_message_at),
    message_count: Number(r.message_count),
    unread_count: Number(r.unread_count),
    max_hops: r.max_hops
  };
  if (r.subject !== null && r.subject !== undefined) v.subject = r.subject;
  return v;
}

/**
 * Whether agent `$1` may see message `m` of thread `t`: replies to a broadcast are private to its creator.
 * `$1` is NULL for the owner, who sees everything.
 */
export const VISIBLE_MESSAGE = `
  ($1::text IS NULL OR t.kind <> 'broadcast' OR m.from_agent = $1::text
   OR EXISTS (SELECT 1 FROM deliveries dv WHERE dv.message_id = m.id AND dv.agent_id = $1::text))`;

/** Column list for a ThreadView row; `$1` is the agent whose view is wanted, or NULL for the owner's: all messages, all recipients. */
export const THREAD_VIEW_COLUMNS = `
  t.id, t.kind, t.subject, t.status, t.created_by, t.created_at, t.last_message_at, t.max_hops,
  ARRAY(SELECT p2.agent_id FROM thread_participants p2 WHERE p2.thread_id = t.id ORDER BY p2.joined_at, p2.agent_id) AS participants,
  (SELECT count(*)::int FROM messages m WHERE m.thread_id = t.id AND ${VISIBLE_MESSAGE}) AS message_count,
  (SELECT count(*)::int FROM deliveries d WHERE d.thread_id = t.id AND d.acked_at IS NULL
     AND ($1::text IS NULL OR d.agent_id = $1::text)) AS unread_count`;

/** One thread view. unreadFor = null counts unacked deliveries of every recipient (admin view). */
export async function loadThreadView(q: Queryable, threadId: string, unreadFor: string | null): Promise<ThreadView | null> {
  const r = await q.query<ThreadViewRow>(`SELECT ${THREAD_VIEW_COLUMNS} FROM threads t WHERE t.id = $2`, [unreadFor, threadId]);
  const row = r.rows[0];
  return row ? toThreadView(row) : null;
}
