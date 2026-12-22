import {
  LIMITS,
  MootError,
  THREAD_KINDS,
  type AdminContext,
  type AdminListThreadsQuery,
  type CoreAdmin,
  type Db,
  type MessageService,
  type OwnerPostInput,
  type PostMessageInput,
  type PostMessageResult,
  type SettingsService,
  type ThreadKind,
  type ThreadStatus,
  type ThreadView
} from '@moot/shared';
import { loadAgentRow, SYSTEM_AGENT_ID, type AgentRow } from './agents.js';
import { decodeCursor, encodeCursor } from './messages.js';
import { THREAD_VIEW_COLUMNS, toThreadView, type ThreadViewRow } from './threads.js';
import { asInput, invalid, optClampedInt, optString } from './util.js';

function optOneOf<T extends string>(v: unknown, name: string, allowed: readonly T[]): T | undefined {
  if (v === undefined || v === null) return undefined;
  if (!(allowed as readonly unknown[]).includes(v)) throw invalid(`${name} must be one of ${allowed.join(', ')}`);
  return v as T;
}

/** Every thread for the owner, newest activity first. */
export async function listAllThreads(db: Db, q: AdminListThreadsQuery): Promise<{ threads: ThreadView[]; next_cursor: string | null }> {
  const o = asInput(q);
  const limit = optClampedInt(o.limit, 'limit', 1, LIMITS.threadsMaxLimit) ?? LIMITS.threadsDefaultLimit;
  const before = optString(o.before, 'before', 200);
  const cur = before ? decodeCursor(before) : null;
  const status = optOneOf<ThreadStatus>(o.status, 'status', ['open', 'closed']);
  const kind = optOneOf<ThreadKind>(o.kind, 'kind', THREAD_KINDS);
  const agentId = optString(o.agent_id, 'agent_id', 64);
  const r = await db.query<ThreadViewRow & { cursor_ts: string }>(
    `SELECT ${THREAD_VIEW_COLUMNS},
            to_char(t.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
       FROM threads t
      WHERE ($2::timestamptz IS NULL OR (t.last_message_at, t.id) < ($2::timestamptz, $3::text))
        AND ($4::text IS NULL OR t.status = $4::text)
        AND ($5::text IS NULL OR t.kind = $5::text)
        AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM thread_participants p WHERE p.thread_id = t.id AND p.agent_id = $6::text))
      ORDER BY t.last_message_at DESC, t.id DESC
      LIMIT $7`,
    // $1: unread counts cover every recipient.
    [null, cur?.ts ?? null, cur?.id ?? null, status ?? null, kind ?? null, agentId ?? null, limit + 1]
  );
  const rows = r.rows.slice(0, limit);
  const last = rows[rows.length - 1];
  return {
    threads: rows.map(toThreadView),
    next_cursor: r.rows.length > limit && last ? encodeCursor(last.cursor_ts, last.id) : null
  };
}

export interface OwnerPostDeps {
  db: Db;
  messages: MessageService;
  settings: SettingsService;
  /** Joins a group the way any new member does, note included. */
  updateThreadMembers: CoreAdmin['updateThreadMembers'];
}

/** The human agent the owner posts as: the setting, else the only active human. */
async function ownerAgent(db: Db, settings: SettingsService): Promise<AgentRow> {
  const { owner_agent_id: id } = await settings.get();
  if (id !== null) {
    const row = await loadAgentRow(db, id);
    if (row && row.kind === 'human' && row.status === 'active') return row;
    throw invalid(`You post as ${id}, which is not an active human agent. Choose one under "You post as" in Settings.`);
  }
  const r = await db.query<AgentRow>(`SELECT * FROM agents WHERE kind = 'human' AND status = 'active' ORDER BY id LIMIT 2`);
  if (r.rows.length === 1) return r.rows[0]!;
  throw invalid(
    r.rows.length === 0
      ? 'There is no active human agent to post as. Add one, then choose it under "You post as" in Settings.'
      : 'There are several human agents. Choose the one you post as in Settings.'
  );
}

/** Post as the owner's human agent through the normal rules, joining the thread first when needed. */
export async function postAsOwner(deps: OwnerPostDeps, ctx: AdminContext, raw: OwnerPostInput): Promise<PostMessageResult> {
  const { db } = deps;
  const o = asInput(raw);
  // Checked here too, so that an empty form does not join the thread.
  if (typeof o.body !== 'string' || o.body.trim().length === 0) throw invalid('body must not be empty');
  const threadId = optString(o.thread_id, 'thread_id', 64);
  const me = await ownerAgent(db, deps.settings);
  // Everything else is validated by postMessage.
  const input: PostMessageInput = { body: o.body };
  if (raw.to !== undefined) input.to = raw.to;
  if (raw.thread_kind !== undefined) input.thread_kind = raw.thread_kind;
  if (raw.subject !== undefined) input.subject = raw.subject;
  if (raw.idempotency_key !== undefined) input.idempotency_key = raw.idempotency_key;

  if (threadId !== undefined) {
    input.thread_id = threadId;
    const t = await db.query<{ kind: ThreadKind }>('SELECT kind FROM threads WHERE id = $1', [threadId]);
    const kind = t.rows[0]?.kind;
    if (kind === undefined) throw new MootError('not_found', 'Thread not found');
    const members = await db.query<{ agent_id: string; status: string }>(
      `SELECT p.agent_id, a.status FROM thread_participants p JOIN agents a ON a.id = p.agent_id
        WHERE p.thread_id = $1 ORDER BY p.joined_at, p.agent_id`,
      [threadId]
    );
    if (kind === 'direct' && input.to === undefined) {
      input.to = members.rows.filter((m) => m.status === 'active' && m.agent_id !== me.id && m.agent_id !== SYSTEM_AGENT_ID).map((m) => m.agent_id);
      if (input.to.length === 0) throw invalid('Nobody else in this thread can receive a message');
    }
    if (!members.rows.some((m) => m.agent_id === me.id)) {
      if (kind === 'group') {
        await deps.updateThreadMembers(ctx, { thread_id: threadId, add: [me.id] });
      } else {
        await db.query('INSERT INTO thread_participants (thread_id, agent_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [threadId, me.id]);
      }
    }
  }

  return deps.messages.postMessage(
    {
      principal: {
        agentId: me.id,
        agentKind: me.kind,
        canWrite: me.can_write,
        authType: 'static',
        credentialId: null,
        oauthClientId: null,
        scopes: ['moot:read', 'moot:write']
      },
      channel: 'admin',
      ip: ctx.ip ?? null
    },
    input
  );
}
