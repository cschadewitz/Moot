import {
  ID_PATTERNS,
  INTENTS,
  LIMITS,
  MootError,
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
  type PublicWake,
  type ReadMessagesInput,
  type ReadMessagesResult,
  type RequestContext,
  type Scope,
  type SettingsService,
  type ThreadKind,
  type UpdateThreadMembersInput,
  type UpdateThreadMembersResult,
  type WaitForMessagesInput,
  type WakeType
} from '@moot/shared';
import { loadAgentRow, SYSTEM_AGENT_ID, type AgentRow } from './agents.js';
import { isPaused, requireNotPaused } from './pause.js';
import { scanForSecrets } from './secret-scan.js';
import { insertMessage, insertThread } from './store.js';
import { THREAD_VIEW_COLUMNS, toThreadView, type ThreadViewRow } from './threads.js';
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

export interface MessageServiceDeps {
  db: Db;
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  notifier: Notifier;
  settings: SettingsService;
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

function toAgentView(row: AgentRow, allPaused: boolean): AgentView {
  const v: AgentView = {
    id: row.id,
    name: row.display_name,
    provider: row.provider,
    kind: row.kind,
    can_write: row.can_write,
    can_broadcast: row.can_broadcast,
    paused: isPaused(row, allPaused),
    wake: PUBLIC_WAKE[row.wake_type],
    latency_hint: latencyHint(row)
  };
  if (row.description) v.description = row.description;
  if (row.last_seen_at) v.last_seen = isoReq(row.last_seen_at);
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
  to: string[];
  threadId?: string;
  subject?: string;
  body: string;
  intent?: Intent;
  inReplyTo?: string;
  idempotencyKey?: string;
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
  const to = parseRecipients(o.to);
  if (typeof o.body !== 'string') throw invalid('body is required and must be a string');
  if (o.body.trim().length === 0) throw invalid('body must not be empty');
  if (o.body.includes('\u0000')) throw invalid('body must not contain NUL characters');
  const p: ParsedPost = { to, body: o.body };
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
  limit: number;
}

interface ReadRow {
  seq: number;
  acked_at: Date | null;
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
  expects_reply: boolean;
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
    expects_reply: r.expects_reply,
    acked: r.acked_at !== null
  };
  if (r.subject !== null) v.subject = r.subject;
  if (r.intent !== null) v.intent = r.intent;
  if (r.in_reply_to !== null) v.in_reply_to = r.in_reply_to;
  return v;
}

type PostOutcome =
  | { type: 'ok'; result: PostMessageResult }
  | { type: 'closed'; code: 'hop_limit_reached' | 'thread_limit_reached'; threadId: string; maxHops: number; count: number };

const CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function encodeCursor(ts: string, id: string): string {
  return Buffer.from(`${ts}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { ts: string; id: string } {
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

export function createMessageService(deps: MessageServiceDeps): MessageService {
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

  async function readInternal(agentId: string, f: ReadFilter): Promise<ReadMessagesResult> {
    const r = await db.query<ReadRow>(
      `SELECT d.seq, d.acked_at, m.id, m.thread_id, m.from_agent, m.body, m.intent, m.in_reply_to, m.hop,
              m.created_at, m.source, m.mentions, d.expects_reply, t.subject, t.kind AS thread_kind,
              ARRAY(SELECT d2.agent_id FROM deliveries d2 WHERE d2.message_id = m.id ORDER BY d2.agent_id) AS recipients
         FROM deliveries d
         JOIN messages m ON m.id = d.message_id
         JOIN threads t ON t.id = d.thread_id
        WHERE d.agent_id = $1
          AND ($2::bigint IS NULL OR d.seq > $2::bigint)
          AND ($3::boolean = false OR d.acked_at IS NULL)
          AND ($4::text IS NULL OR d.thread_id = $4::text)
        ORDER BY d.seq ASC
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
    return f;
  }

  // -------------------------------------------------------------------------
  // post
  // -------------------------------------------------------------------------

  async function post(ctx: RequestContext, raw: PostMessageInput, setTarget: (t: string | null) => void): Promise<PostMessageResult> {
    requireWrite(ctx);
    const sender = await loadAgentRow(db, ctx.principal.agentId);
    if (!sender || sender.status !== 'active') throw new MootError('forbidden', 'This agent is disabled');
    // Before any check on the message, so a paused agent gets this answer whatever it sends (retries included).
    await requireNotPaused(sender, deps.settings);

    const settings = await deps.settings.get();
    // The sender of an email or an issue does not know the limit: cut its subject instead of losing the message.
    const p = parsePost(raw, settings.max_subject_chars, ctx.channel === 'email' || ctx.channel === 'slack' || ctx.channel === 'github');
    if (p.threadId) setTarget(p.threadId);

    // 2. recipients
    if (p.to.length > sender.max_recipients) {
      throw new MootError('too_many_recipients', `At most ${sender.max_recipients} recipients per message`, {
        details: { max: sender.max_recipients }
      });
    }
    if (p.to.includes(SYSTEM_AGENT_ID)) throw invalid('The moot system agent cannot receive messages');
    const recipients = p.to.filter((id) => id !== sender.id);
    if (recipients.length === 0) throw invalid('to must name at least one agent other than yourself');
    const known = await db.query<{ id: string }>(`SELECT id FROM agents WHERE id = ANY($1::text[]) AND status = 'active'`, [recipients]);
    const knownSet = new Set(known.rows.map((r) => r.id));
    const unknown = recipients.filter((id) => !knownSet.has(id));
    if (unknown.length > 0) {
      throw new MootError('unknown_agent', `Unknown or disabled agent(s): ${unknown.join(', ')}`, { details: { unknown } });
    }

    // 3. body size
    const bytes = utf8Bytes(p.body);
    if (bytes > sender.max_body_bytes) {
      throw new MootError('too_large', `body is ${bytes} bytes; the limit is ${sender.max_body_bytes}`, {
        details: { max_body_bytes: sender.max_body_bytes }
      });
    }

    // 4. secret scan (pattern name only, never the match)
    const pattern = scanForSecrets(p.body) ?? (p.subject !== undefined ? scanForSecrets(p.subject) : null);
    if (pattern) {
      throw new MootError('secret_detected', `The message looks like it contains a credential (${pattern}). Never put secrets in a message.`, {
        details: { pattern }
      });
    }

    const isHuman = sender.kind === 'human';
    const outcome = await db.transaction<PostOutcome>(async (tx) => {
      // Serializes this sender's posts: idempotency and the hourly count are race-free.
      await lockSender(tx, sender.id);

      // 5. idempotency
      if (p.idempotencyKey !== undefined) {
        const ex = await tx.query<{ id: string; thread_id: string; seq: number; hop: number }>(
          'SELECT id, thread_id, seq, hop FROM messages WHERE from_agent = $1 AND idempotency_key = $2',
          [sender.id, p.idempotencyKey]
        );
        const orig = ex.rows[0];
        if (orig) {
          const rec = await tx.query<{ agent_id: string }>('SELECT agent_id FROM deliveries WHERE message_id = $1', [orig.id]);
          const set = new Set(rec.rows.map((r) => r.agent_id));
          const ordered = recipients.filter((id) => set.has(id));
          const rest = [...set].filter((id) => !ordered.includes(id)).sort();
          return {
            type: 'ok',
            result: { message_id: orig.id, thread_id: orig.thread_id, seq: Number(orig.seq), hop: orig.hop, delivered_to: [...ordered, ...rest], thread_kind: 'direct', mentioned: [] }
          };
        }
      }

      // 6. hourly rate limit (agents only; human and service kinds are exempt)
      if (sender.kind === 'agent') {
        const limit = sender.posts_per_hour;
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
      let threadId = p.threadId;
      let parent: { id: string; thread_id: string; hop: number } | null = null;
      if (p.inReplyTo !== undefined && threadId === undefined) {
        const pr = await tx.query<{ id: string; thread_id: string; hop: number }>('SELECT id, thread_id, hop FROM messages WHERE id = $1', [
          p.inReplyTo
        ]);
        parent = pr.rows[0] ?? null;
        if (!parent) throw new MootError('not_found', 'in_reply_to does not name a known message');
        threadId = parent.thread_id;
        setTarget(threadId);
      }

      let hop = 0;
      if (threadId !== undefined) {
        const th = await tx.query<{ id: string; status: string; max_hops: number }>(
          'SELECT id, status, max_hops FROM threads WHERE id = $1 FOR UPDATE',
          [threadId]
        );
        const thread = th.rows[0];
        if (!thread) throw new MootError('not_found', 'Thread not found');
        const part = await tx.query('SELECT 1 FROM thread_participants WHERE thread_id = $1 AND agent_id = $2', [threadId, sender.id]);
        if (part.rowCount === 0) throw new MootError('not_participant', 'You are not a participant in this thread');
        if (p.inReplyTo !== undefined && !parent) {
          const pr = await tx.query<{ id: string; thread_id: string; hop: number }>(
            'SELECT id, thread_id, hop FROM messages WHERE id = $1 AND thread_id = $2',
            [p.inReplyTo, threadId]
          );
          parent = pr.rows[0] ?? null;
          if (!parent) throw invalid('in_reply_to must name a message in this thread');
        }

        // 8. hop
        if (isHuman) {
          hop = 0;
          if (thread.status === 'closed') {
            await tx.query(`UPDATE threads SET status = 'open', closed_reason = NULL WHERE id = $1`, [threadId]);
          }
        } else {
          if (thread.status === 'closed') {
            throw new MootError('thread_closed', 'This thread is closed. A human must post in it to reopen it.');
          }
          let base: number;
          if (parent) {
            base = parent.hop;
          } else {
            // Highest hop since the last human post (a human post resets the hop count).
            const mh = await tx.query<{ max_hop: number }>(
              `SELECT COALESCE(max(hop), 0)::int AS max_hop FROM messages
                WHERE thread_id = $1
                  AND seq >= COALESCE((SELECT max(seq) FROM messages WHERE thread_id = $1 AND source = 'human'), 0)`,
              [threadId]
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
            `SELECT count(*)::int AS n FROM messages WHERE thread_id = $1 AND created_at > now() - interval '24 hours'`,
            [threadId]
          );
          const count = Number(vc.rows[0]?.n ?? 0);
          if (count >= settings.thread_messages_per_24h) {
            await tx.query(`UPDATE threads SET status = 'closed', closed_reason = 'thread_limit' WHERE id = $1`, [threadId]);
            return { type: 'closed', code: 'thread_limit_reached', threadId, maxHops: thread.max_hops, count };
          }
        }
      } else {
        threadId = await insertThread(tx, {
          subject: p.subject ?? null,
          createdBy: sender.id,
          maxHops: settings.max_hops,
          participants: [sender.id, ...recipients]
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
        recipients
      });
      if (!inserted) throw new MootError('conflict', 'A message with this idempotency_key is being posted; retry');
      return {
        type: 'ok',
        result: { message_id: inserted.id, thread_id: threadId, seq: inserted.seq, hop, delivered_to: recipients, thread_kind: 'direct', mentioned: [] }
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
          `The rejected post came from ${sender.id}. A human post in the thread reopens it.`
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
        const r = await db.query<AgentRow>(`SELECT * FROM agents WHERE status = 'active' ORDER BY id`);
        const { paused } = await deps.settings.get();
        return { agents: r.rows.map((row) => toAgentView(row, paused)) };
      });
    },

    async postMessage(ctx: RequestContext, input: PostMessageInput): Promise<PostMessageResult> {
      return audited(ctx, 'messages.post', (setTarget) => post(ctx, input, setTarget), (r) => r.message_id);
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
        const r = await db.query<ThreadViewRow & { cursor_ts: string }>(
          `SELECT ${THREAD_VIEW_COLUMNS},
                  to_char(t.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
             FROM threads t
             JOIN thread_participants p ON p.thread_id = t.id AND p.agent_id = $1
            WHERE ($2::timestamptz IS NULL OR (t.last_message_at, t.id) < ($2::timestamptz, $3::text))
            ORDER BY t.last_message_at DESC, t.id DESC
            LIMIT $4`,
          [ctx.principal.agentId, cur?.ts ?? null, cur?.id ?? null, limit + 1]
        );
        const rows = r.rows.slice(0, limit);
        const last = rows[rows.length - 1];
        return {
          threads: rows.map(toThreadView),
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

    async updateThreadMembers(_ctx: RequestContext, _input: UpdateThreadMembersInput): Promise<UpdateThreadMembersResult> {
      throw new MootError('unavailable', 'Group threads are not available yet');
    }
  };
}

