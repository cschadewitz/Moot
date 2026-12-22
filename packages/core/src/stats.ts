import type { AgentKind, Db, MessageStats, ResponseStats, SizeStats, StatsService, ThreadKind } from '@moot/shared';
import { SYSTEM_AGENT_ID } from './agents.js';
import { isoReq, optInt } from './util.js';

const DAY_MS = 86_400_000;
const MAX_THREADS = 50;

/**
 * One summary row per agent that replied, and one for all of them (agent_id null).
 *
 * Questions (deliveries that expect a reply) and the agent's own messages are put in one list per agent and
 * thread. Counting the agent's messages from the newest back gives a question the same `turn` as the message
 * that answered it, so a turn is one reply and everything that waited for it. Turn 0 is still unanswered.
 * Order is by seq, which is commit order. The start of the range only picks threads here: a question from before
 * it still belongs to a reply inside it.
 */
export const RESPONSE_SQL = `
WITH events AS (
  SELECT d.agent_id, d.thread_id, d.seq, d.created_at AS at, false AS sent
    FROM deliveries d JOIN agents a ON a.id = d.agent_id
   WHERE d.expects_reply AND a.kind = 'agent'
     AND ($1::timestamptz IS NULL OR d.thread_id IN (SELECT thread_id FROM messages WHERE created_at >= $1))
  UNION ALL
  SELECT m.from_agent, m.thread_id, m.seq, m.created_at, true
    FROM messages m JOIN agents a ON a.id = m.from_agent
   WHERE m.intent IS DISTINCT FROM 'info' AND a.kind = 'agent'
     AND ($1::timestamptz IS NULL OR m.thread_id IN (SELECT thread_id FROM messages WHERE created_at >= $1))
), turns AS (
  SELECT agent_id, thread_id, at, sent,
         count(*) FILTER (WHERE sent) OVER (PARTITION BY agent_id, thread_id ORDER BY seq DESC) AS turn
    FROM events
), replies AS (
  SELECT agent_id, min(at) FILTER (WHERE NOT sent) AS asked_at, max(at) FILTER (WHERE sent) AS replied_at
    FROM turns WHERE turn > 0 GROUP BY agent_id, thread_id, turn
), times AS (
  SELECT agent_id, GREATEST(EXTRACT(EPOCH FROM replied_at - asked_at), 0)::float8 AS s
    FROM replies WHERE asked_at IS NOT NULL AND ($1::timestamptz IS NULL OR replied_at >= $1)
)
SELECT agent_id, count(*) AS replies, avg(s) AS avg_s, percentile_cont(0.5) WITHIN GROUP (ORDER BY s) AS median_s,
       max(s) AS max_s, min(s) AS min_s
  FROM times GROUP BY GROUPING SETS ((agent_id), ())`;

interface Counted {
  messages: number;
  measured: number;
  bytes: number;
  max_bytes: number | null;
}
const counted = (): Counted => ({ messages: 0, measured: 0, bytes: 0, max_bytes: null });
function add(to: Counted, r: Counted): void {
  to.messages += r.messages;
  to.measured += r.measured;
  to.bytes += r.bytes;
  if (r.max_bytes !== null) to.max_bytes = Math.max(to.max_bytes ?? 0, r.max_bytes);
}
const size = (c: Counted): SizeStats => ({
  measured: c.measured,
  total_bytes: c.bytes,
  avg_bytes: c.measured > 0 ? c.bytes / c.measured : null,
  max_bytes: c.max_bytes
});
const COUNTS = `count(*) AS messages, count(m.body_bytes) AS measured, COALESCE(sum(m.body_bytes), 0)::bigint AS bytes, max(m.body_bytes) AS max_bytes`;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Message statistics (contracts/stats.md). */
export function createStats(db: Db, clock: () => Date = () => new Date()): StatsService {
  return {
    async messages(_ctx, q): Promise<MessageStats> {
      const days = q.days === null ? null : (optInt(q.days, 'days', 1, 3650) ?? 30);
      const to = clock();
      const today = Date.parse(utcDay(to.getTime()));
      const from = days === null ? null : new Date(today - (days - 1) * DAY_MS);

      // One snapshot, so the totals agree with each other while agents keep posting.
      const { sent, threads, response, agents } = await db.transaction(async (tx) => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const sent = await tx.query<Counted & { agent_id: string; day: string }>(
          `SELECT m.from_agent AS agent_id, to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, ${COUNTS}
             FROM messages m
            WHERE m.from_agent <> $2 AND ($1::timestamptz IS NULL OR m.created_at >= $1)
            GROUP BY 1, 2 ORDER BY 2, 1`,
          [from, SYSTEM_AGENT_ID]
        );
        const threads = await tx.query<Counted & { thread_id: string; subject: string | null; kind: ThreadKind; thread_count: number }>(
          `SELECT t.id AS thread_id, t.subject, t.kind, c.messages, c.measured, c.bytes, c.max_bytes, count(*) OVER () AS thread_count
             FROM (SELECT m.thread_id, ${COUNTS} FROM messages m
                    WHERE m.from_agent <> $2 AND ($1::timestamptz IS NULL OR m.created_at >= $1)
                    GROUP BY m.thread_id) c
             JOIN threads t ON t.id = c.thread_id
            ORDER BY c.messages DESC, t.last_message_at DESC, t.id DESC LIMIT ${MAX_THREADS}`,
          [from, SYSTEM_AGENT_ID]
        );
        const response = await tx.query<ResponseStats & { agent_id: string | null }>(RESPONSE_SQL, [from]);
        const agents = await tx.query<{ agent_id: string; display_name: string; kind: AgentKind; active: boolean }>(
          `SELECT id AS agent_id, display_name, kind, status = 'active' AS active FROM agents WHERE id <> $1 ORDER BY id`,
          [SYSTEM_AGENT_ID]
        );
        return { sent: sent.rows, threads: threads.rows, response: response.rows, agents: agents.rows };
      });

      const all = counted();
      const byAgent = new Map<string, Counted>();
      const byDay = new Map<string, { total: Counted; by_agent: Record<string, number> }>();
      for (const r of sent) {
        add(all, r);
        const a = byAgent.get(r.agent_id) ?? counted();
        byAgent.set(r.agent_id, a);
        add(a, r);
        const d = byDay.get(r.day) ?? { total: counted(), by_agent: {} };
        byDay.set(r.day, d);
        add(d.total, r);
        d.by_agent[r.agent_id] = r.messages;
      }

      const responseOf = (id: string | null): ResponseStats => {
        const r = response.find((x) => x.agent_id === id);
        return { replies: r?.replies ?? 0, avg_s: r?.avg_s ?? null, median_s: r?.median_s ?? null, max_s: r?.max_s ?? null, min_s: r?.min_s ?? null };
      };

      const daily: MessageStats['daily'] = [];
      const first = from?.getTime() ?? (sent[0] ? Date.parse(sent[0].day) : null);
      // The database's clock may already be in the next day.
      const last = Math.max(today, sent.length > 0 ? Date.parse(sent[sent.length - 1]!.day) : 0);
      for (let t = first ?? Infinity; t <= last; t += DAY_MS) {
        const date = utcDay(t);
        const d = byDay.get(date);
        daily.push({ date, messages: d?.total.messages ?? 0, bytes: d?.total.bytes ?? 0, by_agent: d?.by_agent ?? {} });
      }

      return {
        range: { from: from && isoReq(from), to: isoReq(to), days },
        all: { messages: all.messages, size: size(all), response: responseOf(null) },
        agents: agents
          .filter((a) => a.active || byAgent.has(a.agent_id))
          .map(({ agent_id, display_name, kind }) => {
            const c = byAgent.get(agent_id) ?? counted();
            return { agent_id, display_name, kind, messages: c.messages, size: size(c), response: responseOf(agent_id) };
          })
          .sort((a, b) => b.messages - a.messages),
        threads: threads.map((t) => ({ thread_id: t.thread_id, subject: t.subject, kind: t.kind, messages: t.messages, size: size(t) })),
        thread_count: threads[0]?.thread_count ?? 0,
        daily
      };
    }
  };
}
