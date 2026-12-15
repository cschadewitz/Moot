import { eventIdFor, newMessageId, newThreadId, type Intent, type MessageSource, type Queryable } from '@moot/shared';
import { lockSeq } from './util.js';

export interface NewThread {
  subject: string | null;
  createdBy: string;
  maxHops: number;
  /** Sender plus recipients. */
  participants: string[];
}

export async function insertThread(tx: Queryable, t: NewThread): Promise<string> {
  const id = newThreadId();
  await tx.query(
    `INSERT INTO threads (id, subject, created_by, max_hops, created_at, last_message_at)
     VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp())`,
    [id, t.subject, t.createdBy, t.maxHops]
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
  /** Recipient ids (never the sender). One delivery and one wake_outbox row each. */
  recipients: string[];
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
 * Returns null when (from, idempotency_key) already exists.
 */
export async function insertMessage(tx: Queryable, m: NewMessage): Promise<InsertedMessage | null> {
  await lockSeq(tx);
  const id = newMessageId();
  const ins = await tx.query<{ seq: number; created_at: Date }>(
    `INSERT INTO messages (id, thread_id, from_agent, body, intent, in_reply_to, hop, source, idempotency_key, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
     ON CONFLICT (from_agent, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING seq, created_at`,
    [id, m.threadId, m.from, m.body, m.intent, m.inReplyTo, m.hop, m.source, m.idempotencyKey]
  );
  const row = ins.rows[0];
  if (!row) return null;
  const recipients = m.recipients;
  await tx.query(
    `INSERT INTO thread_participants (thread_id, agent_id)
     SELECT $1, a FROM unnest($2::text[]) AS a ON CONFLICT DO NOTHING`,
    [m.threadId, recipients]
  );
  await tx.query(
    `INSERT INTO deliveries (message_id, agent_id, seq, thread_id, created_at)
     SELECT $1, a, $2, $3, $4 FROM unnest($5::text[]) AS a`,
    [id, row.seq, m.threadId, row.created_at, recipients]
  );
  await tx.query(
    `INSERT INTO wake_outbox (agent_id, message_id, seq, thread_id, intent, event_id, status, next_attempt_at)
     SELECT u.agent_id, $1, $2, $3, $4, u.event_id, 'pending', now()
     FROM unnest($5::text[], $6::text[]) AS u(agent_id, event_id)`,
    [id, row.seq, m.threadId, m.intent, recipients, recipients.map((a) => eventIdFor(id, a))]
  );
  await tx.query(`UPDATE threads SET last_message_at = GREATEST(last_message_at, $2) WHERE id = $1`, [m.threadId, row.created_at]);
  await tx.query(`SELECT pg_notify('moot_message', a) FROM unnest($1::text[]) AS a`, [recipients]);
  return { id, seq: row.seq, createdAt: row.created_at };
}
