/**
 * Wake dispatcher (contracts/events-and-wake.md "Wake dispatcher" and "Monitors").
 *
 * Per pass: find agents with due wake_outbox rows, take a per-agent lease in wake_state
 * (claimed with SELECT ... FOR UPDATE SKIP LOCKED, so replicas never work on the same agent at once),
 * apply the skip rules, debounce, daily cap and agent backoff, send at most one wake per agent
 * (per subscription for events), and record the outcome. Then run the monitors.
 */
import { randomBytes } from 'node:crypto';
import {
  bearerWakeKey,
  isValidWebhookSecret,
  LIMITS,
  signWebhook,
  type Agent,
  type AgentDirectory,
  type AuditLog,
  type Db,
  type Logger,
  type MootConfig,
  type Notifier,
  type SecretBox,
  type SettingsService,
  type WakeDispatcher
} from '@moot/shared';
import { claudeFireText, eventBody, slackNudgeBody, summarize, webhookBody, type WakeItem } from './adapters.js';
import {
  EVENTS_NO_SUBSCRIPTION_WAIT_MS,
  EVENTS_RECHECK_MS,
  EXPIRED_SUBSCRIPTION_RETENTION_MS,
  USER_AGENT,
  VERIFICATION_CACHE_MS
} from './constants.js';
import type { Sender } from './outbound.js';
import { backoffMs, classify, RATE_LIMIT_ATTEMPT_WINDOW_MS, type Verdict } from './retry.js';

export const CLAUDE_FIRE_HEADERS = {
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'experimental-cc-routine-2026-04-01'
} as const;

const SLACK_WEBHOOK_PREFIX = 'https://hooks.slack.com/';
const CLAUDE_FIRE_PREFIX = 'https://api.anthropic.com/';
/** Max due rows covered by one pass for one agent. */
const MAX_ROWS_PER_AGENT = 500;
/** Max agents handled per pass, and how many at once. */
const MAX_AGENTS_PER_PASS = 200;
const AGENT_CONCURRENCY = 4;
/** How often rows left in 'sending' by a crashed dispatcher are looked for. */
const STALE_SWEEP_INTERVAL_MS = 60_000;
/** stop() lets an in-flight pass finish for this long, then aborts its outbound requests. */
const DEFAULT_STOP_GRACE_MS = 5_000;

export interface DispatcherDeps {
  db: Db;
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  agents: AgentDirectory;
  notifier: Notifier;
  settings: Pick<SettingsService, 'get'>;
  box: SecretBox;
  send: Sender;
  now: () => Date;
  /** Per-agent lease length. Must exceed the longest per-agent pass (5 subscriptions x 10 s timeout). */
  leaseMs?: number;
  /** How long stop() waits for an in-flight pass before aborting its requests (default 5 s). */
  stopGraceMs?: number;
}

interface DueRow extends WakeItem {
  id: number;
  status: 'pending' | 'failed';
  attempt: number;
  createdAt: Date;
  deliveredAt: Date | null;
  ackedAt: Date | null;
  hasDelivery: boolean;
}

interface WakeStateRow {
  last_wake_at: Date | null;
  day: string | null;
  day_count: number;
  cap_notified_day: string | null;
  blocked_until: Date | null;
  rate_limit_attempt_at: Date | null;
}

interface SubscriptionRow {
  id: string;
  thread_id: string | null;
  url: string;
  secret_ciphertext: string;
  prev_secret_ciphertext: string | null;
  prev_secret_expires_at: Date | null;
  last_delivery_at: Date | null;
}

interface Stats {
  sent: number;
  failed: number;
  skipped: number;
}

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
const nextUtcMidnight = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
const plus = (d: Date, ms: number): Date => new Date(d.getTime() + ms);
const ids = (rows: DueRow[]): number[] => rows.map((r) => r.id);

async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export function createWakeDispatcher(deps: DispatcherDeps): WakeDispatcher {
  const { db, config, audit, agents, notifier, settings, box } = deps;
  const log = deps.logger;
  const leaseMs = deps.leaseMs ?? 120_000;
  const instanceId = `disp_${randomBytes(8).toString('hex')}`;
  let lastStaleSweep = 0;
  /** Aborts outbound requests when stop() runs out of patience. Replaced on each start(). */
  let abort = new AbortController();
  let stopping = false;
  const send: Sender = (url, init) => deps.send(url, { ...init, signal: abort.signal });

  // -------------------------------------------------------------------------
  // Row state transitions
  // -------------------------------------------------------------------------

  async function skip(agentId: string, rows: DueRow[], reason: string, now: Date, stats: Stats): Promise<void> {
    if (rows.length === 0) return;
    await db.query(
      `UPDATE wake_outbox SET status = 'skipped', last_error = $2, updated_at = $3 WHERE id = ANY($1::bigint[])`,
      [ids(rows), reason, now]
    );
    stats.skipped += rows.length;
    await audit.record({ agentId, action: 'wake.skipped', target: rows[0]!.eventId, ok: true, error: reason, channel: 'system' });
  }

  async function defer(rows: DueRow[], until: Date, now: Date): Promise<void> {
    if (rows.length === 0) return;
    await db.query(`UPDATE wake_outbox SET next_attempt_at = $2, updated_at = $3 WHERE id = ANY($1::bigint[])`, [ids(rows), until, now]);
  }

  async function markSending(rows: DueRow[], now: Date): Promise<void> {
    await db.query(`UPDATE wake_outbox SET status = 'sending', updated_at = $2 WHERE id = ANY($1::bigint[])`, [ids(rows), now]);
  }

  async function markSent(agentId: string, rows: DueRow[], status: number, now: Date, stats: Stats): Promise<void> {
    await db.query(
      `UPDATE wake_outbox SET status = 'sent', sent_at = $2, updated_at = $2, last_status = $3, last_error = NULL WHERE id = ANY($1::bigint[])`,
      [ids(rows), now, status]
    );
    await db.query(`UPDATE deliveries SET woken_at = $3 WHERE agent_id = $1 AND message_id = ANY($2::text[])`, [
      agentId,
      rows.map((r) => r.messageId),
      now
    ]);
    const day = utcDay(now);
    await db.query(
      `UPDATE wake_state
          SET last_wake_at = $2,
              day_count = CASE WHEN day = $3::date THEN day_count + 1 ELSE 1 END,
              day = $3::date,
              blocked_until = NULL,
              updated_at = $2
        WHERE agent_id = $1`,
      [agentId, now, day]
    );
    stats.sent += rows.length;
  }

  /** Permanent failure. attemptInc: 1 when this pass made an attempt, 0 for configuration errors. */
  async function markDead(
    agent: Agent | null,
    agentId: string,
    rows: DueRow[],
    error: string,
    status: number | null,
    now: Date,
    stats: Stats,
    attemptInc = 1
  ): Promise<void> {
    if (rows.length === 0) return;
    await db.query(
      `UPDATE wake_outbox SET status = 'dead', updated_at = $2, last_error = $3, last_status = $4, attempt = attempt + $5 WHERE id = ANY($1::bigint[])`,
      [ids(rows), now, error, status, attemptInc]
    );
    stats.failed += rows.length;
    const s = summarize(rows);
    log.warn('wake dead', { agent: agentId, wake_type: agent?.wake.type ?? null, error, status, rows: rows.length });
    await audit.record({ agentId, action: 'wake.dead', target: s.oldest.eventId, ok: false, error, channel: 'system' });
    await notifyOwner(
      'wake_failed',
      `Wake to ${agentId} (${agent?.wake.type ?? 'unknown'}) failed permanently (${error}). ${rows.length} message(s) stay unread in Moot, oldest seq ${s.oldest.seq}.`,
      `dead:${agentId}:${utcDay(now)}`
    );
  }

  /**
   * Transient failure: attempt + 1, next attempt after the backoff (or Retry-After), agent blocked until then.
   * Rows that used their last attempt become dead.
   */
  async function markFailed(agent: Agent, rows: DueRow[], verdict: Extract<Verdict, { kind: 'transient' }>, state: WakeStateRow, now: Date, stats: Stats): Promise<void> {
    if (rows.length === 0) return;
    let consume = true;
    if (verdict.retryAfterMs !== undefined) {
      const last = state.rate_limit_attempt_at;
      consume = !last || now.getTime() - last.getTime() >= RATE_LIMIT_ATTEMPT_WINDOW_MS;
      if (consume) {
        await db.query(`UPDATE wake_state SET rate_limit_attempt_at = $2 WHERE agent_id = $1`, [agent.id, now]);
        state.rate_limit_attempt_at = now;
      }
    }
    const inc = consume ? 1 : 0;
    const { wake_max_attempts: maxAttempts } = await settings.get();
    const exhausted = rows.filter((r) => r.attempt + inc >= maxAttempts);
    const retry = rows.filter((r) => r.attempt + inc < maxAttempts);
    if (retry.length > 0) {
      const top = Math.max(...retry.map((r) => r.attempt + inc));
      const delay = verdict.retryAfterMs ?? backoffMs(top);
      const next = plus(now, delay);
      await db.query(
        `UPDATE wake_outbox SET status = 'failed', attempt = attempt + $2, next_attempt_at = $3, last_error = $4, last_status = $5, updated_at = $6
          WHERE id = ANY($1::bigint[])`,
        [ids(retry), inc, next, verdict.error, verdict.status, now]
      );
      await db.query(`UPDATE wake_state SET blocked_until = $2, updated_at = $3 WHERE agent_id = $1`, [agent.id, next, now]);
      stats.failed += retry.length;
      log.info('wake failed, will retry', { agent: agent.id, error: verdict.error, status: verdict.status, retry_in_ms: delay });
      await audit.record({ agentId: agent.id, action: 'wake.failed', target: summarize(retry).oldest.eventId, ok: false, error: verdict.error, channel: 'system' });
    }
    if (exhausted.length > 0) await markDead(agent, agent.id, exhausted, verdict.error, verdict.status, now, stats, inc);
  }

  async function notifyOwner(kind: 'wake_failed' | 'wake_no_read', text: string, dedupeKey: string): Promise<void> {
    try {
      await notifier.notifyOwner(kind, text, { dedupeKey });
    } catch (e) {
      log.error('owner notification failed', { kind, error: (e as Error).message });
    }
  }

  // -------------------------------------------------------------------------
  // Agent processing
  // -------------------------------------------------------------------------

  async function claimLease(agentId: string, now: Date): Promise<WakeStateRow | null> {
    await db.query(`INSERT INTO wake_state (agent_id) VALUES ($1) ON CONFLICT (agent_id) DO NOTHING`, [agentId]);
    const r = await db.query<WakeStateRow>(
      `WITH c AS (
         SELECT agent_id FROM wake_state
          WHERE agent_id = $1 AND (lease_until IS NULL OR lease_until <= $2)
          FOR UPDATE SKIP LOCKED
       )
       UPDATE wake_state w SET lease_owner = $3, lease_until = $4
         FROM c WHERE w.agent_id = c.agent_id
       RETURNING w.last_wake_at, w.day::text AS day, w.day_count, w.cap_notified_day::text AS cap_notified_day,
                 w.blocked_until, w.rate_limit_attempt_at`,
      [agentId, now, instanceId, plus(now, leaseMs)]
    );
    return r.rows[0] ?? null;
  }

  async function releaseLease(agentId: string): Promise<void> {
    await db.query(`UPDATE wake_state SET lease_owner = NULL, lease_until = NULL WHERE agent_id = $1 AND lease_owner = $2`, [agentId, instanceId]);
  }

  /** Rows left in 'sending' by a dispatcher that died mid-send (we hold the lease, so nobody else is sending). */
  async function recoverStale(agent: Agent | null, agentId: string, now: Date, stats: Stats): Promise<void> {
    const r = await db.query<{ id: number; message_id: string; seq: number; thread_id: string; intent: string | null; event_id: string; attempt: number }>(
      `SELECT id, message_id, seq, thread_id, intent, event_id, attempt FROM wake_outbox WHERE agent_id = $1 AND status = 'sending'`,
      [agentId]
    );
    if (r.rowCount === 0) return;
    const rows: DueRow[] = r.rows.map((x) => ({
      id: x.id,
      messageId: x.message_id,
      seq: x.seq,
      threadId: x.thread_id,
      intent: x.intent,
      eventId: x.event_id,
      from: '',
      status: 'failed',
      attempt: x.attempt,
      createdAt: now,
      deliveredAt: null,
      ackedAt: null,
      hasDelivery: true
    }));
    if (agent?.wake.type === 'claude_fire') {
      // The fire may have gone out; never repeat it.
      await markDead(agent, agentId, rows, 'interrupted', null, now, stats);
      return;
    }
    await db.query(
      `UPDATE wake_outbox SET status = CASE WHEN attempt + 1 >= $3 THEN 'dead' ELSE 'failed' END,
              attempt = attempt + 1, next_attempt_at = $2, last_error = 'interrupted', updated_at = $2
        WHERE id = ANY($1::bigint[])`,
      [ids(rows), now, (await settings.get()).wake_max_attempts]
    );
  }

  async function loadDue(agentId: string, now: Date): Promise<DueRow[]> {
    const r = await db.query<{
      id: number;
      message_id: string;
      seq: number;
      thread_id: string;
      intent: string | null;
      event_id: string;
      status: 'pending' | 'failed';
      attempt: number;
      created_at: Date;
      from_agent: string;
      delivered_at: Date | null;
      acked_at: Date | null;
      has_delivery: boolean;
    }>(
      `SELECT o.id, o.message_id, o.seq, o.thread_id, o.intent, o.event_id, o.status, o.attempt, o.created_at,
              m.from_agent, d.delivered_at, d.acked_at, (d.message_id IS NOT NULL) AS has_delivery
         FROM wake_outbox o
         JOIN messages m ON m.id = o.message_id
         LEFT JOIN deliveries d ON d.message_id = o.message_id AND d.agent_id = o.agent_id
        WHERE o.agent_id = $1 AND o.status IN ('pending', 'failed') AND o.next_attempt_at <= $2
        ORDER BY o.seq
        LIMIT $3`,
      [agentId, now, MAX_ROWS_PER_AGENT]
    );
    return r.rows.map((x) => ({
      id: x.id,
      messageId: x.message_id,
      seq: x.seq,
      threadId: x.thread_id,
      intent: x.intent,
      eventId: x.event_id,
      from: x.from_agent,
      status: x.status,
      attempt: x.attempt,
      createdAt: x.created_at,
      deliveredAt: x.delivered_at,
      ackedAt: x.acked_at,
      hasDelivery: x.has_delivery
    }));
  }

  async function processAgent(agentId: string, now: Date, stats: Stats): Promise<void> {
    const state = await claimLease(agentId, now);
    if (!state) return; // another dispatcher holds this agent
    try {
      const agent = await agents.get(agentId);
      // 0. Paused since this pass began (runOnce leaves out agents that already were): touch nothing.
      if (agent && (agent.pausedAt || (agent.kind !== 'human' && (await settings.get()).paused))) return;
      await recoverStale(agent, agentId, now, stats);
      let rows = await loadDue(agentId, now);
      if (rows.length === 0) return;

      // 1. Unknown or disabled agent, or poll: nothing to wake.
      if (!agent) return void (await skip(agentId, rows, 'unknown_agent', now, stats));
      if (agent.status !== 'active') return void (await skip(agentId, rows, 'agent_disabled', now, stats));
      if (agent.wake.type === 'poll') return void (await skip(agentId, rows, 'poll', now, stats));
      // 2. Intents this agent is not woken for.
      const skipIntents = new Set<string>(agent.wake.skipIntents);
      const byIntent = rows.filter((r) => r.intent !== null && skipIntents.has(r.intent));
      await skip(agentId, byIntent, 'skip_intent', now, stats);
      rows = rows.filter((r) => !byIntent.includes(r));
      // 3. Already read or acked (or no delivery at all): nothing to wake for.
      const orphan = rows.filter((r) => !r.hasDelivery);
      await skip(agentId, orphan, 'no_delivery', now, stats);
      const done = rows.filter((r) => r.hasDelivery && (r.deliveredAt !== null || r.ackedAt !== null));
      await skip(agentId, done, 'already_read', now, stats);
      rows = rows.filter((r) => !done.includes(r) && !orphan.includes(r));
      if (rows.length === 0) return;

      // Agent-level backoff after a failed wake: everything waits for the retry.
      if (state.blocked_until && state.blocked_until > now) return void (await defer(rows, state.blocked_until, now));

      // 4. Debounce (per agent; events debounce per subscription inside the adapter).
      if (agent.wake.type !== 'events' && state.last_wake_at) {
        const until = plus(state.last_wake_at, agent.wake.debounceSeconds * 1000);
        if (until > now) return void (await defer(rows, until, now));
      }

      // 5. Daily cap (UTC day).
      const cap = agent.wake.dailyCap;
      const today = utcDay(now);
      const used = state.day === today ? state.day_count : 0;
      if (cap !== null && used >= cap) {
        await defer(rows, nextUtcMidnight(now), now);
        if (agent.wake.type === 'claude_fire' && state.cap_notified_day !== today) {
          await db.query(`UPDATE wake_state SET cap_notified_day = $2::date WHERE agent_id = $1`, [agentId, today]);
          await notifyOwner(
            'wake_failed',
            `Wake daily cap reached for ${agentId} (${cap} per UTC day). Further wakes wait until ${nextUtcMidnight(now).toISOString()}; messages stay unread in Moot.`,
            `cap:${agentId}:${today}`
          );
        }
        return;
      }

      // 6. Send.
      if (agent.wake.type === 'events') await sendEvents(agent, rows, state, now, stats);
      else await sendSingle(agent, rows, state, now, stats);
    } finally {
      await releaseLease(agentId).catch((e: unknown) => log.error('lease release failed', { agent: agentId, error: (e as Error).message }));
    }
  }

  /** webhook, claude_fire and slack_nudge: one request covering every due row. */
  async function sendSingle(agent: Agent, rows: DueRow[], state: WakeStateRow, now: Date, stats: Stats): Promise<void> {
    const type = agent.wake.type;
    const secret = await agents.getWakeSecret(agent.id);
    const ts = Math.floor(now.getTime() / 1000);
    let url: string;
    let headers: Record<string, string>;
    let body: string;
    let target = rows[0]!.eventId;

    if (type === 'webhook') {
      if (!agent.wake.url) return markDead(agent, agent.id, rows, 'missing_wake_url', null, now, stats, 0);
      if (!secret) return markDead(agent, agent.id, rows, 'missing_secret', null, now, stats, 0);
      const bearer = bearerWakeKey(secret);
      if (bearer === null && !isValidWebhookSecret(secret)) return markDead(agent, agent.id, rows, 'invalid_secret', null, now, stats, 0);
      const b = webhookBody(agent.id, rows, now);
      url = agent.wake.url;
      body = b.body;
      target = b.eventId;
      const auth = bearer === null ? signWebhook(secret, b.eventId, body, ts) : { authorization: `Bearer ${bearer}`, 'webhook-id': b.eventId };
      headers = { ...auth, 'x-moot-agent': agent.id, 'user-agent': USER_AGENT };
    } else if (type === 'claude_fire') {
      if (!agent.wake.url) return markDead(agent, agent.id, rows, 'missing_wake_url', null, now, stats, 0);
      if (!config.allowHttpCallbacks && !agent.wake.url.startsWith(CLAUDE_FIRE_PREFIX)) {
        return markDead(agent, agent.id, rows, 'invalid_wake_url', null, now, stats, 0);
      }
      if (!secret) return markDead(agent, agent.id, rows, 'missing_secret', null, now, stats, 0);
      url = agent.wake.url;
      body = JSON.stringify({ text: claudeFireText(agent.id, rows, config.publicBaseUrl) });
      headers = { authorization: `Bearer ${secret}`, ...CLAUDE_FIRE_HEADERS, 'user-agent': USER_AGENT };
    } else if (type === 'slack_nudge') {
      if (!secret) return markDead(agent, agent.id, rows, 'missing_secret', null, now, stats, 0);
      if (!config.allowHttpCallbacks && !secret.startsWith(SLACK_WEBHOOK_PREFIX)) {
        return markDead(agent, agent.id, rows, 'invalid_wake_url', null, now, stats, 0);
      }
      url = secret;
      body = slackNudgeBody(agent.id, rows);
      headers = { 'user-agent': USER_AGENT };
    } else {
      return skip(agent.id, rows, 'poll', now, stats);
    }

    if (Buffer.byteLength(body, 'utf8') > LIMITS.maxWebhookBodyBytes) return markDead(agent, agent.id, rows, 'too_large', null, now, stats, 0);
    await markSending(rows, now);
    const outcome = await send(url, { headers, body });
    const verdict = classify(outcome, now, { noRetryAfterSend: type === 'claude_fire' });
    if (verdict.kind === 'ok') {
      await markSent(agent.id, rows, verdict.status, now, stats);
      if (type === 'claude_fire') {
        let session: string | null = null;
        if (outcome.kind === 'response') {
          try {
            const parsed = JSON.parse(outcome.body) as { claude_code_session_url?: unknown };
            if (typeof parsed.claude_code_session_url === 'string') session = parsed.claude_code_session_url.slice(0, 2048);
          } catch {
            session = null;
          }
        }
        await audit.record({ agentId: agent.id, action: 'wake.fire', target: session ?? target, ok: true, channel: 'system' });
      } else {
        await audit.record({ agentId: agent.id, action: 'wake.sent', target, ok: true, channel: 'system' });
      }
      return;
    }
    if (verdict.kind === 'transient') return markFailed(agent, rows, verdict, state, now, stats);
    return markDead(agent, agent.id, rows, verdict.error, verdict.status, now, stats);
  }

  /** Whether this agent, or all of them, were resumed after `since` (from the change log). */
  async function resumedSince(agentId: string, since: Date): Promise<boolean> {
    const r = await db.query(
      `SELECT 1 FROM settings_changes
        WHERE ((target_type = 'agent' AND target = $1 AND field = 'paused') OR (target_type = 'setting' AND target = 'paused'))
          AND new_value IS DISTINCT FROM 'true'::jsonb AND ts > $2
        LIMIT 1`,
      [agentId, since]
    );
    return r.rowCount > 0;
  }

  /** MCP Events: one event per matching subscription, describing the oldest row it covers. */
  async function sendEvents(agent: Agent, rows: DueRow[], state: WakeStateRow, now: Date, stats: Stats): Promise<void> {
    const subs = (
      await db.query<SubscriptionRow>(
        `SELECT id, thread_id, url, secret_ciphertext, prev_secret_ciphertext, prev_secret_expires_at, last_delivery_at
           FROM event_subscriptions
          WHERE agent_id = $1 AND active AND refresh_before > $2
          ORDER BY created_at, id`,
        [agent.id, now]
      )
    ).rows;
    const debounceMs = agent.wake.debounceSeconds * 1000;
    const accepted = new Set<number>();
    const transient = new Map<number, Extract<Verdict, { kind: 'transient' }>>();
    const permanent = new Map<number, Extract<Verdict, { kind: 'permanent' }>>();
    const deferred = new Map<number, Date>();
    let okStatus = 200;

    for (const sub of subs) {
      const matching = rows.filter((r) => sub.thread_id === null || r.threadId === sub.thread_id);
      if (matching.length === 0) continue;
      if (sub.last_delivery_at) {
        const until = plus(sub.last_delivery_at, debounceMs);
        if (until > now) {
          for (const r of matching) {
            const prev = deferred.get(r.id);
            if (!prev || until < prev) deferred.set(r.id, until);
          }
          continue;
        }
      }
      let secrets: string[];
      try {
        secrets = [box.decrypt(sub.secret_ciphertext)];
        if (sub.prev_secret_ciphertext && sub.prev_secret_expires_at && sub.prev_secret_expires_at > now) {
          secrets.push(box.decrypt(sub.prev_secret_ciphertext));
        }
      } catch {
        log.error('subscription secret unreadable', { agent: agent.id, subscription: sub.id });
        for (const r of matching) permanent.set(r.id, { kind: 'permanent', status: null, error: 'secret_unreadable' });
        continue;
      }
      const b = eventBody(matching, now);
      if (Buffer.byteLength(b.body, 'utf8') > LIMITS.maxWebhookBodyBytes) {
        for (const r of matching) permanent.set(r.id, { kind: 'permanent', status: null, error: 'too_large' });
        continue;
      }
      const headers = {
        ...signWebhook(secrets, b.eventId, b.body, Math.floor(now.getTime() / 1000)),
        'x-mcp-subscription-id': sub.id,
        'user-agent': USER_AGENT
      };
      const outcome = await send(sub.url, { headers, body: b.body });
      const verdict = classify(outcome, now);
      if (verdict.kind === 'ok') {
        okStatus = verdict.status;
        for (const r of matching) accepted.add(r.id);
        await db.query(`UPDATE event_subscriptions SET last_delivery_at = $2, last_status = $3, last_error = NULL WHERE id = $1`, [sub.id, now, verdict.status]);
        await audit.record({ agentId: agent.id, action: 'wake.sent', target: b.eventId, ok: true, channel: 'system' });
        continue;
      }
      if (verdict.kind === 'permanent' && verdict.gone) {
        // 410 from a subscription URL: the subscriber is gone. Rows wait for another subscription.
        await db.query(`DELETE FROM event_subscriptions WHERE id = $1`, [sub.id]);
        log.info('subscription removed after 410', { agent: agent.id, subscription: sub.id });
        await audit.record({ agentId: agent.id, action: 'events.unsubscribe', target: sub.id, ok: true, error: 'http_410', channel: 'system' });
        continue;
      }
      await db.query(`UPDATE event_subscriptions SET last_status = $2, last_error = $3 WHERE id = $1`, [sub.id, verdict.status, verdict.error]);
      for (const r of matching) {
        if (verdict.kind === 'transient') {
          const prev = transient.get(r.id);
          if (!prev || (verdict.retryAfterMs ?? 0) > (prev.retryAfterMs ?? 0)) transient.set(r.id, verdict);
        } else permanent.set(r.id, verdict);
      }
    }

    const sent: DueRow[] = [];
    const failedRows = new Map<string, { verdict: Extract<Verdict, { kind: 'transient' }>; rows: DueRow[] }>();
    const deadRows = new Map<string, { verdict: Extract<Verdict, { kind: 'permanent' }>; rows: DueRow[] }>();
    const waits = new Map<number, DueRow[]>();
    const unmatched: DueRow[] = [];
    for (const r of rows) {
      if (accepted.has(r.id)) sent.push(r);
      else if (transient.has(r.id)) {
        const v = transient.get(r.id)!;
        const key = `${v.error}|${v.retryAfterMs ?? ''}`;
        const g = failedRows.get(key) ?? { verdict: v, rows: [] };
        g.rows.push(r);
        failedRows.set(key, g);
      } else if (deferred.has(r.id)) {
        const t = deferred.get(r.id)!.getTime();
        waits.set(t, [...(waits.get(t) ?? []), r]);
      } else if (permanent.has(r.id)) {
        const v = permanent.get(r.id)!;
        const g = deadRows.get(v.error) ?? { verdict: v, rows: [] };
        g.rows.push(r);
        deadRows.set(v.error, g);
      } else unmatched.push(r);
    }

    if (sent.length > 0) await markSent(agent.id, sent, okStatus, now, stats);
    for (const g of failedRows.values()) await markFailed(agent, g.rows, g.verdict, state, now, stats);
    for (const [t, rs] of waits) await defer(rs, new Date(t), now);
    for (const g of deadRows.values()) await markDead(agent, agent.id, g.rows, g.verdict.error, g.verdict.status, now, stats);
    // No active subscription matches: keep waiting for up to 24 h, then skip. Rows are re-checked every
    // minute, and at once when the agent subscribes (events/subscribe pulls them forward).
    let expired = unmatched.filter((r) => r.createdAt.getTime() <= now.getTime() - EVENTS_NO_SUBSCRIPTION_WAIT_MS);
    // Subscriptions run out during a long pause, so a resumed agent gets the same 24 h to subscribe again.
    if (expired.length > 0 && (await resumedSince(agent.id, plus(now, -EVENTS_NO_SUBSCRIPTION_WAIT_MS)))) expired = [];
    await skip(agent.id, expired, 'no_subscription', now, stats);
    await defer(unmatched.filter((r) => !expired.includes(r)), plus(now, EVENTS_RECHECK_MS), now);
  }

  // -------------------------------------------------------------------------
  // Monitors
  // -------------------------------------------------------------------------

  async function wakeNoReadMonitor(now: Date): Promise<void> {
    const { wake_no_read_alert_seconds: alertSeconds } = await settings.get();
    const cutoff = new Date(now.getTime() - alertSeconds * 1000);
    const r = await db.query<{ agent_id: string; n: number; oldest: number }>(
      `WITH due AS (
         UPDATE deliveries SET wake_alerted_at = $2
          WHERE woken_at < $1 AND delivered_at IS NULL AND acked_at IS NULL AND wake_alerted_at IS NULL
          RETURNING agent_id, seq
       )
       SELECT agent_id, count(*)::int AS n, min(seq) AS oldest FROM due GROUP BY agent_id ORDER BY agent_id`,
      [cutoff, now]
    );
    const minutes = Math.round(alertSeconds / 60);
    for (const row of r.rows) {
      await notifyOwner(
        'wake_no_read',
        `${row.agent_id} was woken but has not read ${row.n} message(s) within ${minutes} minutes of the wake (oldest seq ${row.oldest}).`,
        `noread:${row.agent_id}:${utcDay(now)}`
      );
    }
  }

  async function subscriptionCleanup(now: Date): Promise<void> {
    await db.query(`DELETE FROM event_subscriptions WHERE refresh_before < $1`, [new Date(now.getTime() - EXPIRED_SUBSCRIPTION_RETENTION_MS)]);
    await db.query(`DELETE FROM event_verifications WHERE verified_at < $1`, [new Date(now.getTime() - VERIFICATION_CACHE_MS)]);
  }

  // -------------------------------------------------------------------------
  // Pass and loop
  // -------------------------------------------------------------------------

  async function runOnce(nowArg?: Date): Promise<Stats> {
    // An explicit time (tests) is used for the whole pass; otherwise each agent reads the clock when its turn
    // comes, so leases and signature timestamps stay fresh in long passes.
    const clockNow = (): Date => nowArg ?? deps.now();
    const now = clockNow();
    const stats: Stats = { sent: 0, failed: 0, skipped: 0 };
    const sweepStale = now.getTime() - lastStaleSweep >= STALE_SWEEP_INTERVAL_MS || now.getTime() < lastStaleSweep;
    if (sweepStale) lastStaleSweep = now.getTime();
    const { paused: allPaused } = await settings.get();
    // Paused agents are left out here, so their waiting rows do not use up the agents a pass can handle.
    const due = await db.query<{ agent_id: string }>(
      `SELECT agent_id FROM (
         SELECT agent_id, next_attempt_at AS due FROM wake_outbox
          WHERE status IN ('pending', 'failed') AND next_attempt_at <= $1
         UNION ALL
         SELECT agent_id, updated_at AS due FROM wake_outbox
          WHERE $3::boolean AND status = 'sending' AND updated_at <= $2
       ) d
       JOIN agents a ON a.id = d.agent_id AND a.paused_at IS NULL AND (a.kind = 'human' OR NOT $5::boolean)
       GROUP BY agent_id ORDER BY min(due) LIMIT $4`,
      [now, new Date(now.getTime() - leaseMs), sweepStale, MAX_AGENTS_PER_PASS, allPaused]
    );
    await runPool(due.rows, AGENT_CONCURRENCY, async ({ agent_id }) => {
      if (stopping) return;
      try {
        await processAgent(agent_id, clockNow(), stats);
      } catch (e) {
        log.error('wake pass failed for agent', { agent: agent_id, error: (e as Error).message });
      }
    });
    for (const [name, monitor] of [
      ['wake_no_read', wakeNoReadMonitor],
      ['subscription_cleanup', subscriptionCleanup]
    ] as const) {
      try {
        await monitor(clockNow());
      } catch (e) {
        log.error('monitor failed', { monitor: name, error: (e as Error).message });
      }
    }
    return stats;
  }

  let stopped = true;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<unknown> | null = null;

  const tick = async (): Promise<void> => {
    timer = null;
    if (stopped) return;
    inFlight = runOnce().catch((e: unknown) => log.error('wake pass failed', { error: (e as Error).message }));
    await inFlight;
    inFlight = null;
    if (!stopped) timer = setTimeout(() => void tick(), config.dispatcherIntervalMs);
  };

  return {
    runOnce,
    start(): void {
      if (!stopped) return;
      stopped = false;
      stopping = false;
      if (abort.signal.aborted) abort = new AbortController();
      timer = setTimeout(() => void tick(), 0);
    },
    async stop(): Promise<void> {
      stopped = true;
      stopping = true;
      if (timer) clearTimeout(timer);
      timer = null;
      const pass = inFlight;
      if (!pass) return;
      let graceTimer: NodeJS.Timeout | undefined;
      const finished = await Promise.race([
        pass.then(() => true),
        new Promise<boolean>((resolve) => {
          graceTimer = setTimeout(() => resolve(false), deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
        })
      ]);
      if (graceTimer) clearTimeout(graceTimer);
      if (!finished) {
        log.warn('stopping dispatcher: aborting in-flight wakes');
        abort.abort();
        await pass;
      }
      // Ready for a later start() or direct runOnce() calls.
      stopping = false;
      if (abort.signal.aborted) abort = new AbortController();
    }
  };
}
