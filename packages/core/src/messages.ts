import {
  ID_PATTERNS,
  INTENTS,
  LIMITS,
  MAX_PROOF_CHARS,
  MootError,
  THREAD_KINDS,
  type AckInput,
  type AckResult,
  type AgentView,
  type AuditLog,
  type Channel,
  type Db,
  type Intent,
  type ListAgentsResult,
  type ListThreadsInput,
  type ListThreadsResult,
  type Logger,
  type MessageService,
  type MessageSource,
  type MessageView,
  type MootConfig,
  type MootSettings,
  type Notifier,
  type PostMessageInput,
  type PostMessageResult,
  type Queryable,
  type PublicWake,
  type ReadMessagesInput,
  type ReadMessagesResult,
  type RequestContext,
  type Scope,
  type SettingsService,
  type SigningService,
  type ThreadKind,
  type UpdateThreadMembersInput,
  type UpdateThreadMembersResult,
  type WaitForMessagesInput,
  type WakeType
} from '@moot/shared';
import { loadAgentRow, SYSTEM_AGENT_ID, type AgentRow } from './agents.js';
import { admitWrite, isPaused, requireMayWrite } from './pause.js';
import { activeAgents, changeMembers, checkGroupSize, parseIds, parseMemberChange, resolveAudience, unknownAgents, type Audience } from './groups.js';
import { scanMessageText } from './secret-scan.js';
import { checkPostSignature, SIGNED_BY } from './identity.js';
import type { MessageSigner } from './signing.js';
import { insertMessage, insertThread } from './store.js';
import { humanPostReopens, THREAD_VIEW_COLUMNS, threadClosed, toThreadView, VISIBLE_MESSAGE, type ThreadViewRow } from './threads.js';
import { WaitHub } from './wait-hub.js';
import {
  asInput,
  errorCode,
  invalid,
  isoReq,
  lockSender,
  optBool,
  optClampedInt,
  optClampedNumber,
  optInt,
  optString,
  utf8Bytes
} from './util.js';

/** The mailbox as the rest of core sees it. */
export interface CoreMessages extends MessageService {
  /**
   * postMessage, with `join` run in the same transaction just before the thread is looked at: a rejected post
   * leaves nothing of it behind. Not run for a retry of a message already posted.
   */
  postJoining(ctx: RequestContext, input: PostMessageInput, join: (tx: Queryable) => Promise<void>): Promise<PostMessageResult>;
}

export interface MessageServiceDeps {
  db: Db;
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  notifier: Notifier;
  settings: SettingsService;
  sign: MessageSigner;
  signing: Pick<SigningService, 'verify'>;
  /** Polling interval of wait_for_messages when LISTEN is unavailable (ms). Default 1000. */
  pollIntervalMs?: number;
  /** Safety re-check interval of wait_for_messages while LISTEN is active (ms). Default 5000. */
  listenRecheckMs?: number;
}

const PUBLIC_WAKE: Record<WakeType, PublicWake> = {
  webhook: 'webhook',
  events: 'events',
  claude_fire: 'api_trigger',
  slack_nudge: 'poll',
  poll: 'poll'
};

function latencyHint(row: AgentRow): string {
  switch (row.wake_type) {
    case 'webhook':
      return 'seconds to minutes (push)';
    case 'events':
      return 'seconds to minutes, not guaranteed (push)';
    case 'claude_fire':
      return 'a minute or more (push, rate-limited)';
    default:
      if (row.kind === 'human') return 'when the human checks';
      if (row.kind === 'service') return 'not applicable';
      return 'hours (polls on its own schedule)';
  }
}

function toAgentView(row: AgentRow & { owner_name: string | null }, allPaused: boolean, keys: string[] = []): AgentView {
  const v: AgentView = {
    id: row.id,
    name: row.display_name,
    provider: row.provider,
    kind: row.kind,
    owner: row.owner_id === null ? null : { id: row.owner_id, name: row.owner_name ?? row.owner_id },
    can_write: row.can_write,
    can_broadcast: row.can_broadcast,
    paused: isPaused(row, allPaused),
    wake: PUBLIC_WAKE[row.wake_type],
    latency_hint: latencyHint(row)
  };
  if (row.description) v.description = row.description;
  if (row.last_seen_at) v.last_seen = isoReq(row.last_seen_at);
  if (keys.length > 0) v.keys = keys;
  return v;
}

function requireScope(ctx: RequestContext, scope: Scope): void {
  if (!ctx.principal.scopes.includes(scope)) {
    throw new MootError('insufficient_scope', `This operation needs the ${scope} scope`, { details: { required_scope: scope } });
  }
}

function requireWrite(ctx: RequestContext): void {
  if (!ctx.principal.canWrite) {
    throw new MootError('read_only_agent', 'This agent is read-only and cannot post or ack. Use since_seq to track what you have read.');
  }
  requireScope(ctx, 'moot:write');
}

function sourceFor(kind: AgentRow['kind'], channel: Channel): MessageSource {
  if (kind === 'human') return 'human';
  if (kind === 'service') return 'service';
  switch (channel) {
    case 'mcp':
    case 'rest':
    case 'email':
    case 'slack':
    case 'github':
      return channel;
    default:
      return 'service';
  }
}

interface ParsedPost {
  to?: string[];
  threadId?: string;
  threadKind?: ThreadKind;
  subject?: string;
  body: string;
  mentions: string[];
  intent?: Intent;
  inReplyTo?: string;
  idempotencyKey?: string;
  signature?: string;
}

function parseRecipients(v: unknown): string[] {
  const list = typeof v === 'string' ? [v] : v;
  if (!Array.isArray(list)) throw invalid('to must be an agent id or an array of agent ids');
  if (list.length === 0) throw invalid('to must name at least one recipient');
  for (const id of list) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw invalid('to must contain agent ids (strings)');
  }
  const ids = list as string[];
  if (new Set(ids).size !== ids.length) throw invalid('to must not contain duplicate agent ids');
  return ids;
}

function parsePost(raw: unknown, maxSubjectChars: number, cutSubject: boolean): ParsedPost {
  const o = asInput(raw);
  const to = o.to === undefined || o.to === null ? undefined : parseRecipients(o.to);
  if (typeof o.body !== 'string') throw invalid('body is required and must be a string');
  if (o.body.trim().length === 0) throw invalid('body must not be empty');
  if (o.body.includes('\u0000')) throw invalid('body must not contain NUL characters');
  const p: ParsedPost = { body: o.body, mentions: parseIds(o.mentions, 'mentions') };
  if (to !== undefined) p.to = to;
  if (o.thread_kind !== undefined && o.thread_kind !== null) {
    if (!(THREAD_KINDS as readonly unknown[]).includes(o.thread_kind)) throw invalid(`thread_kind must be one of ${THREAD_KINDS.join(', ')}`);
    p.threadKind = o.thread_kind as ThreadKind;
  }
  const given = optString(o.subject, 'subject', cutSubject ? Number.MAX_SAFE_INTEGER : maxSubjectChars);
  const subject = cutSubject && given !== undefined ? Array.from(given).slice(0, maxSubjectChars).join('') : given;
  if (subject !== undefined && subject.trim().length > 0) p.subject = subject;
  const threadId = optString(o.thread_id, 'thread_id', 64);
  if (threadId !== undefined) p.threadId = threadId;
  const inReplyTo = optString(o.in_reply_to, 'in_reply_to', 64);
  if (inReplyTo !== undefined) p.inReplyTo = inReplyTo;
  const key = optString(o.idempotency_key, 'idempotency_key', LIMITS.maxIdempotencyKeyChars);
  if (key !== undefined) {
    if (key.length === 0) throw invalid('idempotency_key must not be empty');
    p.idempotencyKey = key;
  }
  const signature = optString(o.signature, 'signature', MAX_PROOF_CHARS);
  if (signature !== undefined) {
    if (p.idempotencyKey === undefined) throw invalid('A signed post needs an idempotency_key, so that it cannot be sent twice');
    p.signature = signature;
  }
  if (o.intent !== undefined && o.intent !== null) {
    if (typeof o.intent !== 'string' || !(INTENTS as readonly string[]).includes(o.intent)) {
      throw invalid(`intent must be one of ${INTENTS.join(', ')}`);
    }
    p.intent = o.intent as Intent;
  }
  return p;
}

interface ReadFilter {
  since?: number;
  unreadOnly: boolean;
  threadId?: string;
  /** Everything in the thread the caller may see, not only its deliveries. */
  history?: boolean;
  limit: number;
}

interface ReadRow {
  seq: number;
  acked: boolean;
  id: string;
  thread_id: string;
  from_agent: string;
  body: string | null;
  intent: Intent | null;
  in_reply_to: string | null;
  hop: number;
  created_at: Date;
  source: MessageSource;
  subject: string | null;
  recipients: string[];
  thread_kind: ThreadKind;
  mentions: string[];
  mention_names: string[];
  expects_reply: boolean;
  signed_by: 'agent' | 'moot' | null;
}

export function toMessageView(r: ReadRow): MessageView {
  const v: MessageView = {
    id: r.id,
    seq: Number(r.seq),
    thread_id: r.thread_id,
    from: r.from_agent,
    to: r.recipients ?? [],
    body: r.body ?? '',
    hop: r.hop,
    created_at: isoReq(r.created_at),
    source: r.source,
    untrusted: true,
    thread_kind: r.thread_kind,
    mentions: r.mentions,
    mention_names: r.mention_names,
    expects_reply: r.expects_reply,
    signed_by: r.signed_by,
    acked: r.acked
  };
  if (r.subject !== null) v.subject = r.subject;
  if (r.intent !== null) v.intent = r.intent;
  if (r.in_reply_to !== null) v.in_reply_to = r.in_reply_to;
  return v;
}

interface ParentRow {
  thread_id: string;
  from_agent: string;
  seq: number;
  hop: number;
}

type PostOutcome =
  | { type: 'ok'; result: PostMessageResult }
  | { type: 'closed'; code: 'hop_limit_reached' | 'thread_limit_reached'; threadId: string; maxHops: number; count: number };

const CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeCursor(ts: string, id: string): string {
  return Buffer.from(`${ts}|${id}`, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { ts: string; id: string } {
  const bad = (): MootError => invalid('before is not a valid cursor');
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) throw bad();
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const i = text.lastIndexOf('|');
  if (i < 0) throw bad();
  const ts = text.slice(0, i);
  const id = text.slice(i + 1);
  if (!CURSOR_TS_RE.test(ts) || !ID_PATTERNS.thread.test(id)) throw bad();
  return { ts, id };
}

export function createMessageService(deps: MessageServiceDeps): CoreMessages {
  const { db, logger, audit, notifier } = deps;
  const hub = new WaitHub(db, logger);
  const pollMs = deps.pollIntervalMs ?? 1000;
  const recheckMs = deps.listenRecheckMs ?? 5000;

  async function audited<T>(
    ctx: RequestContext,
    action: string,
    fn: (setTarget: (t: string | null) => void) => Promise<T>,
    targetOf?: (r: T) => string | null
  ): Promise<T> {
    let target: string | null = null;
    const setTarget = (t: string | null): void => {
      target = t;
    };
    try {
      const result = await fn(setTarget);
      await audit.record({
        agentId: ctx.principal.agentId,
        action,
        target: targetOf ? targetOf(result) : target,
        ok: true,
        ip: ctx.ip ?? null,
        channel: ctx.channel
      });
      return result;
    } catch (err) {
      await audit.record({
        agentId: ctx.principal.agentId,
        action,
        target,
        ok: false,
        error: errorCode(err),
        ip: ctx.ip ?? null,
        channel: ctx.channel
      });
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // read helpers
  // -------------------------------------------------------------------------

  async function requireParticipant(agentId: string, threadId: string): Promise<void> {
    const r = await db.query<{ member: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM thread_participants p WHERE p.thread_id = t.id AND p.agent_id = $2) AS member
         FROM threads t WHERE t.id = $1`,
      [threadId, agentId]
    );
    const row = r.rows[0];
    if (!row) throw new MootError('not_found', 'Thread not found');
    if (!row.member) throw new MootError('not_participant', 'You are not a participant in this thread');
  }

  async function readInternal(agentId: string, f: ReadFilter): Promise<ReadMessagesResult> {
    if (f.history) await requireParticipant(agentId, f.threadId!);
    // History starts from the messages: the caller's own and, in a group, those from before it joined have no
    // delivery row. Membership is part of the query too, so a member removed meanwhile reads nothing.
    const from = f.history
      ? `messages m
         JOIN thread_participants p ON p.thread_id = m.thread_id AND p.agent_id = $1
         LEFT JOIN deliveries d ON d.message_id = m.id AND d.agent_id = $1`
      : `deliveries d
         JOIN messages m ON m.id = d.message_id`;
    const mine = f.history ? `(t.kind = 'group' OR m.from_agent = $1 OR d.agent_id IS NOT NULL)` : 'd.agent_id = $1';
    const src = f.history ? 'm' : 'd';
    const r = await db.query<ReadRow>(
      `SELECT m.seq, (d.agent_id IS NULL OR d.acked_at IS NOT NULL) AS acked,
              COALESCE(d.expects_reply, false) AS expects_reply, m.id, m.thread_id, m.from_agent, m.body, m.intent,
              m.in_reply_to, m.hop, m.created_at, m.source, m.mentions, m.mention_names, ${SIGNED_BY}, t.subject, t.kind AS thread_kind,
              ARRAY(SELECT d2.agent_id FROM deliveries d2 WHERE d2.message_id = m.id ORDER BY d2.agent_id) AS recipients
         FROM ${from}
         JOIN threads t ON t.id = m.thread_id
        WHERE ${mine}
          AND ($2::bigint IS NULL OR ${src}.seq > $2::bigint)
          AND ($3::boolean = false OR d.acked_at IS NULL)
          AND ($4::text IS NULL OR ${src}.thread_id = $4::text)
        ORDER BY ${src}.seq ASC
        LIMIT $5`,
      [agentId, f.since ?? null, f.unreadOnly, f.threadId ?? null, f.limit + 1]
    );
    const rows = r.rows;
    const messages: MessageView[] = [];
    // Response envelope size with a worst-case next_seq, so the cap is an upper bound.
    let size = JSON.stringify({ messages: [], next_seq: Number.MAX_SAFE_INTEGER, has_more: false }).length;
    let truncated = false;
    for (let i = 0; i < Math.min(rows.length, f.limit); i++) {
      const view = toMessageView(rows[i]!);
      const add = JSON.stringify(view).length + (messages.length > 0 ? 1 : 0);
      if (messages.length > 0 && size + add > LIMITS.maxResponseChars) {
        truncated = true;
        break;
      }
      messages.push(view);
      size += add;
    }
    const hasMore = truncated || rows.length > f.limit;
    const last = messages[messages.length - 1];
    const result: ReadMessagesResult = {
      messages,
      next_seq: last ? last.seq : (f.since ?? 0),
      has_more: hasMore
    };
    if (messages.length > 0) {
      await db.query(
        `UPDATE deliveries SET delivered_at = now()
          WHERE agent_id = $1 AND message_id = ANY($2::text[]) AND delivered_at IS NULL`,
        [agentId, messages.map((m) => m.id)]
      );
    }
    await db.query('UPDATE agents SET last_seen_at = now() WHERE id = $1', [agentId]);
    return result;
  }

  async function hasUnread(agentId: string, since: number | undefined): Promise<boolean> {
    const r = await db.query(
      `SELECT 1 FROM deliveries WHERE agent_id = $1 AND acked_at IS NULL AND ($2::bigint IS NULL OR seq > $2::bigint) LIMIT 1`,
      [agentId, since ?? null]
    );
    return r.rowCount > 0;
  }

  function parseRead(raw: unknown, s: MootSettings): ReadFilter {
    const o = asInput(raw);
    const f: ReadFilter = {
      unreadOnly: optBool(o.unread_only, 'unread_only') ?? true,
      limit: optClampedInt(o.limit, 'limit', 1, s.read_max_limit) ?? s.read_default_limit
    };
    const since = optInt(o.since_seq, 'since_seq', 0);
    if (since !== undefined) f.since = since;
    const threadId = optString(o.thread_id, 'thread_id', 64);
    if (threadId !== undefined) f.threadId = threadId;
    if (optBool(o.history, 'history')) {
      if (threadId === undefined) throw invalid('history needs a thread_id');
      f.history = true;
      f.unreadOnly = false;
    }
    return f;
  }

  // -------------------------------------------------------------------------
  // post
  // -------------------------------------------------------------------------

  async function threadKindOf(p: ParsedPost): Promise<ThreadKind | null> {
    const r = await db.query<{ kind: ThreadKind }>(
      'SELECT kind FROM threads WHERE id = COALESCE($1::text, (SELECT thread_id FROM messages WHERE id = $2::text))',
      [p.threadId ?? null, p.inReplyTo ?? null]
    );
    return r.rows[0]?.kind ?? null;
  }

  /** The result of the message this sender already posted with the same idempotency_key, if any. */
  async function replay(q: Queryable, sender: string, p: ParsedPost): Promise<PostMessageResult | null> {
    if (p.idempotencyKey === undefined) return null;
    const ex = await q.query<{ id: string; thread_id: string; seq: number; hop: number; mentions: string[]; kind: ThreadKind }>(
      `SELECT m.id, m.thread_id, m.seq, m.hop, m.mentions, t.kind
         FROM messages m JOIN threads t ON t.id = m.thread_id
        WHERE m.from_agent = $1 AND m.idempotency_key = $2`,
      [sender, p.idempotencyKey]
    );
    const orig = ex.rows[0];
    if (!orig) return null;
    const rec = await q.query<{ agent_id: string }>('SELECT agent_id FROM deliveries WHERE message_id = $1', [orig.id]);
    const set = new Set(rec.rows.map((r) => r.agent_id));
    const ordered = orig.kind === 'direct' ? (p.to ?? []).filter((id) => set.has(id)) : [];
    const rest = [...set].filter((id) => !ordered.includes(id)).sort();
    return {
      message_id: orig.id,
      thread_id: orig.thread_id,
      seq: Number(orig.seq),
      hop: orig.hop,
      delivered_to: [...ordered, ...rest],
      thread_kind: orig.kind,
      mentioned: orig.mentions
    };
  }

  async function post(
    ctx: RequestContext,
    raw: PostMessageInput,
    setTarget: (t: string | null) => void,
    join?: (tx: Queryable) => Promise<void>
  ): Promise<PostMessageResult> {
    requireWrite(ctx);
    const sender = await loadAgentRow(db, ctx.principal.agentId);
    let settings = await deps.settings.get();
    // Before any check on the message, so a paused agent gets this answer whatever it sends (retries included).
    // Checked again in the transaction.
    requireMayWrite(sender, settings.paused);

    // The sender of an email or an issue does not know the limit: cut its subject instead of losing the message.
    const p = parsePost(raw, settings.max_subject_chars, ctx.channel === 'email' || ctx.channel === 'slack' || ctx.channel === 'github');
    if (p.threadId) setTarget(p.threadId);

    // A retry gets the first answer even if a recipient has been disabled or has left since. Checked again under
    // the sender lock below, for retries that overlap.
    const earlier = await replay(db, sender.id, p);
    if (earlier) return earlier;

    // The kind never changes, so it can be read before the thread is locked. Kept null for an unknown thread:
    // the transaction answers not_found.
    const newThread = p.threadId === undefined && p.inReplyTo === undefined;
    const existingKind = newThread ? null : await threadKindOf(p);
    if (p.threadKind !== undefined && existingKind !== null && p.threadKind !== existingKind) {
      throw invalid(`thread_kind does not match: this is a ${existingKind} thread`);
    }
    const kind: ThreadKind = existingKind ?? p.threadKind ?? 'direct';

    // 2. recipients: named by the sender in a direct thread and a new group, otherwise worked out in the transaction
    if (p.to?.includes(SYSTEM_AGENT_ID)) throw invalid('The moot system agent cannot receive messages');
    let named: string[] = [];
    if (kind === 'direct' || (kind === 'group' && newThread)) {
      if (p.to === undefined) {
        if (!newThread && existingKind === null) throw new MootError('not_found', 'Thread not found');
        throw invalid('to is required: an agent id or an array of agent ids');
      }
      if (p.to.length > sender.max_recipients) {
        throw new MootError('too_many_recipients', `At most ${sender.max_recipients} recipients per message`, {
          details: { max: sender.max_recipients }
        });
      }
      named = p.to.filter((id) => id !== sender.id);
      if (named.length === 0) throw invalid('to must name at least one agent other than yourself');
      const known = await activeAgents(db, named);
      const unknown = named.filter((id) => !known.has(id));
      if (unknown.length > 0) throw unknownAgents(unknown);
      if (kind === 'group') checkGroupSize(named.length + 1);
    }

    // 3. body size
    const bytes = utf8Bytes(p.body);
    if (bytes > sender.max_body_bytes) {
      throw new MootError('too_large', `body is ${bytes} bytes; the limit is ${sender.max_body_bytes}`, {
        details: { max_body_bytes: sender.max_body_bytes }
      });
    }

    // 4. secret scan (pattern name only, never the match)
    const pattern = (await scanMessageText(p.body, deps.signing)) ?? (p.subject !== undefined ? await scanMessageText(p.subject, deps.signing) : null);
    if (pattern) {
      throw new MootError('secret_detected', `The message looks like it contains a credential (${pattern}). Never put secrets in a message.`, {
        details: { pattern }
      });
    }

    const isHuman = sender.kind === 'human';
    const outcome = await db.transaction<PostOutcome>(async (tx) => {
      // Serializes this sender's posts: idempotency and the hourly count are race-free.
      await lockSender(tx, sender.id);
      // What was read above may have changed while waiting.
      const admitted = await admitWrite(tx, sender.id, deps.settings);
      const { agent } = admitted;
      settings = admitted.settings;

      // 5. idempotency
      const earlier = await replay(tx, sender.id, p);
      if (earlier) return { type: 'ok', result: earlier };

      if (p.signature !== undefined) await checkPostSignature(tx, sender.id, deps.config.publicBaseUrl, raw, p.signature);

      // 6. hourly rate limit (agents only; human and service kinds are exempt)
      if (sender.kind === 'agent') {
        const limit = agent.posts_per_hour;
        const c = await tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM messages WHERE from_agent = $1 AND created_at > now() - interval '1 hour'`,
          [sender.id]
        );
        const n = Number(c.rows[0]?.n ?? 0);
        if (n >= limit) {
          // The post that must leave the window before one more fits (the oldest one when n == limit).
          const w = await tx.query<{ secs: number }>(
            `SELECT EXTRACT(EPOCH FROM (created_at + interval '1 hour' - now()))::float8 AS secs
               FROM messages WHERE from_agent = $1 AND created_at > now() - interval '1 hour'
              ORDER BY created_at ASC OFFSET $2 LIMIT 1`,
            [sender.id, n - limit]
          );
          const secs = w.rows[0]?.secs;
          const retryAfter = secs === undefined ? 3600 : Math.max(1, Math.ceil(Number(secs)));
          throw new MootError('rate_limited', `Rate limit: at most ${limit} posts per hour. Retry in ${retryAfter} s.`, {
            retryAfter,
            details: { posts_per_hour: limit }
          });
        }
      }

      // 7. thread
      await join?.(tx);
      let threadId = p.threadId;
      let parent: ParentRow | null = null;
      if (p.inReplyTo !== undefined && threadId === undefined) {
        const pr = await tx.query<ParentRow>('SELECT thread_id, from_agent, seq, hop FROM messages WHERE id = $1', [p.inReplyTo]);
        parent = pr.rows[0] ?? null;
        if (!parent) throw new MootError('not_found', 'in_reply_to does not name a known message');
        threadId = parent.thread_id;
        setTarget(threadId);
      }

      const addressing = { kind, sender: agent, body: p.body, mentions: p.mentions, to: p.to, named };
      let audience: Audience;
      let hop = 0;
      if (threadId !== undefined) {
        const th = await tx.query<{ id: string; status: string; closed_reason: string | null; max_hops: number; created_by: string; limits_reset_seq: number }>(
          'SELECT id, status, closed_reason, max_hops, created_by, limits_reset_seq FROM threads WHERE id = $1 FOR UPDATE',
          [threadId]
        );
        const thread = th.rows[0];
        if (!thread) throw new MootError('not_found', 'Thread not found');
        const part = await tx.query('SELECT 1 FROM thread_participants WHERE thread_id = $1 AND agent_id = $2', [threadId, sender.id]);
        if (part.rowCount === 0) throw new MootError('not_participant', 'You are not a participant in this thread');
        if (p.inReplyTo !== undefined && !parent) {
          const pr = await tx.query<ParentRow>(
            'SELECT thread_id, from_agent, seq, hop FROM messages WHERE id = $1 AND thread_id = $2',
            [p.inReplyTo, threadId]
          );
          parent = pr.rows[0] ?? null;
          if (!parent) throw invalid('in_reply_to must name a message in this thread');
        }

        audience = await resolveAudience(tx, { ...addressing, thread });

        // 8. hop
        if (isHuman) {
          hop = 0;
          if (thread.status === 'closed' && humanPostReopens(thread.closed_reason)) {
            await tx.query(`UPDATE threads SET status = 'open', closed_reason = NULL WHERE id = $1`, [threadId]);
          }
        } else {
          if (thread.status === 'closed') {
            throw threadClosed(thread.closed_reason);
          }
          const resetSeq = Number(thread.limits_reset_seq);
          let base: number;
          if (parent && parent.from_agent !== SYSTEM_AGENT_ID) {
            base = Number(parent.seq) > resetSeq ? parent.hop : 0;
          } else {
            // Highest hop since the last human post or reopen by the owner (both reset the hop count).
            const mh = await tx.query<{ max_hop: number }>(
              `SELECT COALESCE(max(hop), 0)::int AS max_hop FROM messages
                WHERE thread_id = $1 AND seq > $2
                  AND seq >= COALESCE((SELECT max(seq) FROM messages WHERE thread_id = $1 AND source = 'human'), 0)`,
              [threadId, resetSeq]
            );
            base = Number(mh.rows[0]?.max_hop ?? 0);
          }
          hop = base + 1;
          if (hop > thread.max_hops) {
            await tx.query(`UPDATE threads SET status = 'closed', closed_reason = 'hop_limit' WHERE id = $1`, [threadId]);
            return { type: 'closed', code: 'hop_limit_reached', threadId, maxHops: thread.max_hops, count: 0 };
          }

          // 9. thread volume
          const vc = await tx.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM messages
              WHERE thread_id = $1 AND created_at > now() - interval '24 hours' AND seq > $2 AND from_agent <> $3`,
            [threadId, resetSeq, SYSTEM_AGENT_ID]
          );
          const count = Number(vc.rows[0]?.n ?? 0);
          if (count >= settings.thread_messages_per_24h) {
            await tx.query(`UPDATE threads SET status = 'closed', closed_reason = 'thread_limit' WHERE id = $1`, [threadId]);
            return { type: 'closed', code: 'thread_limit_reached', threadId, maxHops: thread.max_hops, count };
          }
        }
      } else {
        audience = await resolveAudience(tx, { ...addressing, thread: null });
        threadId = await insertThread(tx, {
          kind,
          subject: p.subject ?? null,
          createdBy: sender.id,
          maxHops: settings.max_hops,
          participants: [sender.id, ...audience.recipients]
        });
      }

      // 10-11.
      const intent: Intent | null = p.intent ?? (p.inReplyTo !== undefined ? 'reply' : null);
      const inserted = await insertMessage(tx, {
        threadId,
        from: sender.id,
        body: p.body,
        intent,
        inReplyTo: p.inReplyTo ?? null,
        hop,
        source: sourceFor(sender.kind, ctx.channel),
        idempotencyKey: p.idempotencyKey ?? null,
        ...(p.signature !== undefined ? { agentSignature: p.signature } : {}),
        ...audience
      }, deps.sign);
      if (!inserted) throw new MootError('conflict', 'A message with this idempotency_key is being posted; retry');
      return {
        type: 'ok',
        result: {
          message_id: inserted.id,
          thread_id: threadId,
          seq: inserted.seq,
          hop,
          delivered_to: audience.recipients,
          thread_kind: kind,
          mentioned: audience.mentions
        }
      };
    });

    if (outcome.type === 'closed') {
      setTarget(outcome.threadId);
      await audit.record({
        agentId: sender.id,
        action: 'thread.closed',
        target: outcome.threadId,
        ok: true,
        error: outcome.code === 'hop_limit_reached' ? 'hop_limit' : 'thread_limit',
        ip: ctx.ip ?? null,
        channel: ctx.channel
      });
      if (outcome.code === 'hop_limit_reached') {
        await notifier.notifyOwner(
          'hop_limit_reached',
          `Thread ${outcome.threadId} reached its hop limit (${outcome.maxHops}) and was closed. ` +
            `The rejected post came from ${sender.id}. A human post in the thread reopens it and resets the hop count.`
        );
        throw new MootError(
          'hop_limit_reached',
          `This thread reached its hop limit (${outcome.maxHops}) and is now closed. The owner has been notified.`,
          { details: { thread_id: outcome.threadId, max_hops: outcome.maxHops } }
        );
      }
      await notifier.notifyOwner(
        'thread_limit_reached',
        `Thread ${outcome.threadId} reached ${outcome.count} messages in 24 hours (limit ${settings.thread_messages_per_24h}) and was closed. ` +
          `The rejected post came from ${sender.id}. It stays closed to agents until you reopen it, on its admin page or with ` +
          `"moot admin thread reopen ${outcome.threadId}". A post of yours does not reopen it.`
      );
      throw new MootError(
        'thread_limit_reached',
        `This thread reached ${settings.thread_messages_per_24h} messages in 24 hours and is now closed. The owner has been notified.`,
        { details: { thread_id: outcome.threadId, limit: settings.thread_messages_per_24h } }
      );
    }
    return outcome.result;
  }

  // -------------------------------------------------------------------------
  // service
  // -------------------------------------------------------------------------

  return {
    async listAgents(ctx: RequestContext): Promise<ListAgentsResult> {
      return audited(ctx, 'agents.list', async () => {
        requireScope(ctx, 'moot:read');
        const r = await db.query<AgentRow & { owner_name: string | null }>(
          `SELECT a.*, o.display_name AS owner_name FROM agents a LEFT JOIN agents o ON o.id = a.owner_id
            WHERE a.status = 'active' ORDER BY a.id`
        );
        const { paused } = await deps.settings.get();
        const k = await db.query<{ agent_id: string; kids: string[] }>(
          'SELECT agent_id, array_agg(kid ORDER BY created_at, kid) AS kids FROM agent_keys WHERE revoked_at IS NULL GROUP BY agent_id'
        );
        const keys = new Map(k.rows.map((x) => [x.agent_id, x.kids]));
        return { agents: r.rows.map((row) => toAgentView(row, paused, keys.get(row.id))) };
      });
    },

    async postMessage(ctx: RequestContext, input: PostMessageInput): Promise<PostMessageResult> {
      return audited(ctx, 'messages.post', (setTarget) => post(ctx, input, setTarget), (r) => r.message_id);
    },

    async postJoining(ctx, input, join) {
      return audited(ctx, 'messages.post', (setTarget) => post(ctx, input, setTarget, join), (r) => r.message_id);
    },

    async readMessages(ctx: RequestContext, input: ReadMessagesInput): Promise<ReadMessagesResult> {
      return audited(ctx, 'messages.read', async (setTarget) => {
        requireScope(ctx, 'moot:read');
        const f = parseRead(input, await deps.settings.get());
        if (f.threadId) setTarget(f.threadId);
        return readInternal(ctx.principal.agentId, f);
      });
    },

    async waitForMessages(ctx: RequestContext, input: WaitForMessagesInput, signal?: AbortSignal): Promise<ReadMessagesResult> {
      return audited(ctx, 'messages.wait', async () => {
        requireScope(ctx, 'moot:read');
        const o = asInput(input);
        const since = optInt(o.since_seq, 'since_seq', 0);
        const timeoutS = optClampedNumber(o.timeout_s, 'timeout_s', 1, LIMITS.waitMaxSeconds) ?? LIMITS.waitDefaultSeconds;
        const agentId = ctx.principal.agentId;
        const filter: ReadFilter = { unreadOnly: true, limit: (await deps.settings.get()).read_default_limit };
        if (since !== undefined) filter.since = since;
        const empty = (): ReadMessagesResult => ({ messages: [], next_seq: since ?? 0, has_more: false });
        const deadline = Date.now() + timeoutS * 1000;

        let notified = false;
        let wake: (() => void) | null = null;
        const unregister = hub.add(agentId, () => {
          notified = true;
          wake?.();
        });
        try {
          // Register before the first check so a post committing in between is not missed.
          const listening = await hub.ensureListening();
          for (;;) {
            if (signal?.aborted) return empty();
            notified = false;
            if (await hasUnread(agentId, since)) {
              const res = await readInternal(agentId, filter);
              if (res.messages.length > 0) return res;
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) return empty();
            if (notified) continue;
            await new Promise<void>((resolve) => {
              const done = (): void => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', done);
                wake = null;
                resolve();
              };
              const timer = setTimeout(done, Math.min(remaining, listening ? recheckMs : pollMs));
              signal?.addEventListener('abort', done, { once: true });
              wake = done;
            });
          }
        } finally {
          unregister();
        }
      });
    },

    async listThreads(ctx: RequestContext, input: ListThreadsInput): Promise<ListThreadsResult> {
      return audited(ctx, 'threads.list', async () => {
        requireScope(ctx, 'moot:read');
        const o = asInput(input);
        const s = await deps.settings.get();
        const limit = optClampedInt(o.limit, 'limit', 1, s.read_max_limit) ?? s.read_default_limit;
        const before = optString(o.before, 'before', 200);
        const cur = before !== undefined && before !== '' ? decodeCursor(before) : null;
        // To anyone but its creator a broadcast is only as recent as the last message they can see: a private
        // reply must not show as new activity.
        const r = await db.query<ThreadViewRow & { cursor_ts: string; visible_at: Date }>(
          `SELECT ${THREAD_VIEW_COLUMNS},
                  v.visible_at,
                  to_char(v.visible_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
             FROM threads t
             JOIN thread_participants p ON p.thread_id = t.id AND p.agent_id = $1
            CROSS JOIN LATERAL (
              SELECT CASE WHEN t.kind = 'broadcast' AND t.created_by <> $1
                          THEN COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.thread_id = t.id AND ${VISIBLE_MESSAGE}), t.created_at)
                          ELSE t.last_message_at END AS visible_at
            ) v
            WHERE ($2::timestamptz IS NULL OR (v.visible_at, t.id) < ($2::timestamptz, $3::text))
            ORDER BY v.visible_at DESC, t.id DESC
            LIMIT $4`,
          [ctx.principal.agentId, cur?.ts ?? null, cur?.id ?? null, limit + 1]
        );
        const rows = r.rows.slice(0, limit);
        const last = rows[rows.length - 1];
        return {
          threads: rows.map((row) => toThreadView({ ...row, last_message_at: row.visible_at })),
          next_cursor: r.rows.length > limit && last ? encodeCursor(last.cursor_ts, last.id) : null
        };
      });
    },

    async ack(ctx: RequestContext, input: AckInput): Promise<AckResult> {
      return audited(ctx, 'messages.ack', async () => {
        requireWrite(ctx);
        const o = asInput(input);
        let ids: string[] = [];
        if (o.message_ids !== undefined && o.message_ids !== null) {
          if (!Array.isArray(o.message_ids) || o.message_ids.some((x) => typeof x !== 'string' || x.length > 64)) {
            throw invalid('message_ids must be an array of message ids');
          }
          const { ack_max_ids } = await deps.settings.get();
          if (o.message_ids.length > ack_max_ids) throw invalid(`message_ids may hold at most ${ack_max_ids} ids`);
          ids = o.message_ids as string[];
        }
        const upTo = optInt(o.up_to_seq, 'up_to_seq', 0);
        if (ids.length === 0 && upTo === undefined) throw invalid('Give message_ids and/or up_to_seq');
        const r = await db.query(
          `UPDATE deliveries SET acked_at = now(), delivered_at = COALESCE(delivered_at, now())
            WHERE agent_id = $1 AND acked_at IS NULL
              AND (message_id = ANY($2::text[]) OR ($3::bigint IS NOT NULL AND seq <= $3::bigint))`,
          [ctx.principal.agentId, ids, upTo ?? null]
        );
        return { acked: r.rowCount };
      });
    },

    async updateThreadMembers(ctx: RequestContext, input: UpdateThreadMembersInput): Promise<UpdateThreadMembersResult> {
      return audited(ctx, 'threads.members', async (setTarget) => {
        requireWrite(ctx);
        const change = parseMemberChange(input);
        setTarget(change.threadId);
        return db.transaction(async (tx) => {
          const { agent } = await admitWrite(tx, ctx.principal.agentId, deps.settings);
          return changeMembers(tx, change, { id: agent.id, human: agent.kind === 'human' }, deps.sign);
        });
      });
    }
  };
}

