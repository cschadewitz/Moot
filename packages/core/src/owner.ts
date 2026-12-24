import {
  LIMITS,
  MootError,
  THREAD_KINDS,
  isMootError,
  type AdminContext,
  type AdminListThreadsQuery,
  type Db,
  type OwnerPostInput,
  type PostMessageInput,
  type PostMessageResult,
  type Queryable,
  type RequestContext,
  type SettingsService,
  type ThreadKind,
  type ThreadStatus,
  type ThreadView
} from '@moot/shared';
import { loadAgentRow, SYSTEM_AGENT_ID, type AgentRow } from './agents.js';
import { changeMembers } from './groups.js';
import { decodeCursor, encodeCursor, type CoreMessages } from './messages.js';
import type { MessageSigner } from './signing.js';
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
  messages: Pick<CoreMessages, 'postMessage' | 'postJoining'>;
  settings: SettingsService;
  sign: MessageSigner;
  /** Told once a post that joined a group is stored. */
  joinedGroup(threadId: string): Promise<void>;
}

/** The human agent the owner posts as: the setting, else the only active human. */
export async function ownerAgent(db: Queryable, settings: Pick<SettingsService, 'get'>): Promise<AgentRow> {
  const { owner_agent_id: id } = await settings.get(db);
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

/**
 * The human with this id if they can be made an owner, else null. The row stays locked until the transaction ends, so a
 * disable either comes first and is seen here, or waits until the assignment is saved.
 */
export async function lockActiveHuman(tx: Queryable, id: string): Promise<string | null> {
  const r = await tx.query<{ id: string }>(`SELECT id FROM agents WHERE id = $1 AND kind = 'human' AND status = 'active' FOR SHARE`, [id]);
  return r.rows[0]?.id ?? null;
}

/**
 * The owner a new agent gets when none is named: the human the owner posts as. Null when that is not clear, which is no
 * reason to refuse the agent. Locks the human as lockActiveHuman does.
 */
export async function defaultOwnerId(tx: Queryable, settings: Pick<SettingsService, 'get'>): Promise<string | null> {
  try {
    return await lockActiveHuman(tx, (await ownerAgent(tx, settings)).id);
  } catch (err) {
    if (isMootError(err)) return null;
    throw err;
  }
}

/** Post as the owner's human agent through the normal rules, joining the thread first when needed. */
export async function postAsOwner(deps: OwnerPostDeps, ctx: AdminContext, raw: OwnerPostInput): Promise<PostMessageResult> {
  const { db } = deps;
  const o = asInput(raw);
  const threadId = optString(o.thread_id, 'thread_id', 64);
  const me = await ownerAgent(db, deps.settings);
  // Everything else is validated by postMessage.
  const input: PostMessageInput = { body: raw.body };
  if (raw.to !== undefined) input.to = raw.to;
  if (raw.thread_kind !== undefined) input.thread_kind = raw.thread_kind;
  if (raw.subject !== undefined) input.subject = raw.subject;
  if (raw.mentions !== undefined) input.mentions = raw.mentions;
  if (raw.idempotency_key !== undefined) input.idempotency_key = raw.idempotency_key;

  const as: RequestContext = {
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
  };

  if (threadId !== undefined) {
    input.thread_id = threadId;
    const t = await db.query<{ kind: ThreadKind }>('SELECT kind FROM threads WHERE id = $1', [threadId]);
    const kind = t.rows[0]?.kind;
    if (kind === undefined) throw new MootError('not_found', 'Thread not found');
    if (kind === 'direct' && input.to === undefined) {
      const others = await db.query<{ agent_id: string }>(
        `SELECT p.agent_id FROM thread_participants p JOIN agents a ON a.id = p.agent_id
          WHERE p.thread_id = $1 AND a.status = 'active' AND p.agent_id <> ALL($2::text[]) ORDER BY p.joined_at, p.agent_id`,
        [threadId, [me.id, SYSTEM_AGENT_ID]]
      );
      if (others.rows.length === 0) throw invalid('Nobody else in this thread can receive a message');
      input.to = others.rows.map((x) => x.agent_id);
    }
    let joinedGroup = false;
    const join = async (tx: Queryable): Promise<void> => {
      if (kind === 'group') {
        // The way any new member joins, note included. Does nothing for a member.
        joinedGroup = (await changeMembers(tx, { threadId, add: [me.id], remove: [] }, null, deps.sign)).added.length > 0;
      } else {
        await tx.query('INSERT INTO thread_participants (thread_id, agent_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [threadId, me.id]);
      }
    };
    const result = await deps.messages.postJoining(as, input, join);
    if (joinedGroup) await deps.joinedGroup(threadId);
    return result;
  }
  return deps.messages.postMessage(as, input);
}
