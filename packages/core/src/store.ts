import { decodeJws, eventIdFor, newMessageId, newThreadId, recipientClaims, sha256Hex, type Intent, type MessageSource, type Queryable, type ThreadKind } from '@moot/shared';
import { SYSTEM_AGENT_ID } from './agents.js';
import type { MessageSigner } from './signing.js';
import { lockSeq, utf8Bytes } from './util.js';

export interface NewThread {
  /** Default direct. */
  kind?: ThreadKind;
  subject: string | null;
  createdBy: string;
  maxHops: number;
  /** Sender plus recipients. */
  participants: string[];
}

export async function insertThread(tx: Queryable, t: NewThread): Promise<string> {
  const id = newThreadId();
  await tx.query(
    `INSERT INTO threads (id, subject, created_by, max_hops, kind, created_at, last_message_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp(), clock_timestamp())`,
    [id, t.subject, t.createdBy, t.maxHops, t.kind ?? 'direct']
  );
  await tx.query(
    `INSERT INTO thread_participants (thread_id, agent_id)
     SELECT $1, a FROM unnest($2::text[]) AS a ON CONFLICT DO NOTHING`,
    [id, t.participants]
  );
  return id;
}

export interface NewMessage {
  threadId: string;
  from: string;
  body: string;
  intent: Intent | null;
  inReplyTo: string | null;
  hop: number;
  source: MessageSource;
  idempotencyKey: string | null;
  /** Recipient ids (never the sender). One delivery row each. */
  recipients: string[];
  /** Recipients to wake: one wake_outbox row each. Default: all of them. */
  wake?: string[];
  /** Recipients the body @mentions (group and broadcast threads). */
  mentions?: string[];
  /** Names of `mentions`, in the same order. */
  mentionNames?: string[];
  /** The sender's own signature of the post, already checked. */
  agentSignature?: string;
}

export interface InsertedMessage {
  id: string;
  seq: number;
  createdAt: Date;
}

/**
 * Insert a message with its deliveries and wake_outbox rows, update the thread, and queue
 * NOTIFY moot_message per recipient (Postgres delivers it when the transaction commits).
 *
 * Takes the global seq lock first so that commit order equals seq order: a reader that has seen
 * seq N can never later find a newly committed message with seq < N (cursor and ack up_to_seq safety).
 * Stores Moot's signed proof of the message with it (contracts/identity.md).
 * Returns null when (from, idempotency_key) already exists.
 */
export async function insertMessage(tx: Queryable, m: NewMessage, sign: MessageSigner): Promise<InsertedMessage | null> {
  await lockSeq(tx);
  const id = newMessageId();
  const ins = await tx.query<{ seq: number; created_at: Date }>(
    `INSERT INTO messages (id, thread_id, from_agent, body, intent, in_reply_to, hop, source, idempotency_key, body_bytes, mentions, mention_names, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, clock_timestamp())
     ON CONFLICT (from_agent, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING seq, created_at`,
    [id, m.threadId, m.from, m.body, m.intent, m.inReplyTo, m.hop, m.source, m.idempotencyKey, utf8Bytes(m.body), m.mentions ?? [], m.mentionNames ?? []]
  );
  const row = ins.rows[0];
  if (!row) return null;
  const recipients = m.recipients;
  const agentKey = m.agentSignature === undefined ? undefined : decodeJws(m.agentSignature)?.header.kid;
  const proof = await sign(tx, {
    iat: Math.floor(row.created_at.getTime() / 1000),
    jti: id,
    sub: m.from,
    ...recipientClaims(recipients),
    thread_id: m.threadId,
    source: m.source,
    ...(m.intent !== null ? { intent: m.intent } : {}),
    ...(m.inReplyTo !== null ? { in_reply_to: m.inReplyTo } : {}),
    body_sha256: sha256Hex(m.body),
    ...(agentKey !== undefined ? { agent_key: agentKey } : {})
  });
  if (proof !== null || m.agentSignature !== undefined) await tx.query('UPDATE messages SET proof = $2, agent_signature = $3 WHERE id = $1', [id, proof, m.agentSignature ?? null]);
  const wake = m.wake ? recipients.filter((a) => m.wake!.includes(a)) : recipients;
  const wantsReply = m.intent !== 'info' && m.from !== SYSTEM_AGENT_ID;
  await tx.query(
    `INSERT INTO thread_participants (thread_id, agent_id)
     SELECT $1, a FROM unnest($2::text[]) AS a ON CONFLICT DO NOTHING`,
    [m.threadId, recipients]
  );
  await tx.query(
    `INSERT INTO deliveries (message_id, agent_id, seq, thread_id, created_at, wake_requested, expects_reply)
     SELECT $1, a, $2, $3, $4, a = ANY($6::text[]), $7::boolean AND a = ANY($6::text[]) FROM unnest($5::text[]) AS a`,
    [id, row.seq, m.threadId, row.created_at, recipients, wake, wantsReply]
  );
  await tx.query(
    `INSERT INTO wake_outbox (agent_id, message_id, seq, thread_id, intent, event_id, status, next_attempt_at)
     SELECT u.agent_id, $1, $2, $3, $4, u.event_id, 'pending', now()
     FROM unnest($5::text[], $6::text[]) AS u(agent_id, event_id)`,
    [id, row.seq, m.threadId, m.intent, wake, wake.map((a) => eventIdFor(id, a))]
  );
  await tx.query(`UPDATE threads SET last_message_at = GREATEST(last_message_at, $2) WHERE id = $1`, [m.threadId, row.created_at]);
  await tx.query(`SELECT pg_notify('moot_message', a) FROM unnest($1::text[]) AS a`, [recipients]);
  return { id, seq: row.seq, createdAt: row.created_at };
}
