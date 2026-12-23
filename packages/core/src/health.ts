import type { AdminContext, AgentHealth, AgentKind, AgentStatus, Db, HealthService, SettingsService, WakeType } from '@moot/shared';
import { SYSTEM_AGENT_ID } from './agents.js';
import { iso } from './util.js';

const HOUR_MS = 3600_000;
/** A message that asks for a reply may wait this long unread before it is a problem. */
const WAITING_PROBLEM_MS = 24 * HOUR_MS;

interface HealthRow {
  id: string;
  display_name: string;
  kind: AgentKind;
  status: AgentStatus;
  paused_at: Date | null;
  wake_type: WakeType;
  last_seen_at: Date | null;
  unread: number;
  unacked: number;
  waiting: number;
  oldest_waiting_at: Date | null;
  /** Deliveries still unread too long after their wake, and the oldest of those wakes. */
  ignored: number;
  oldest_ignored_at: Date | null;
  last_wake_at: Date | null;
  pending: number;
  retrying: number;
  dead: number;
  last_failed_at: Date | null;
  failed_error: string | null;
  last_dead_at: Date | null;
  dead_error: string | null;
}

/** What the dispatcher's error codes mean to the owner. The code itself is always shown too. */
function explainError(code: string | null): string {
  if (code === null) return '';
  const base = code.replace(/_after_send$/, '');
  const text = /^http_40[13]$/.test(base)
    ? 'The receiver refused the key'
    : /^http_4(04|10)$/.test(base)
      ? 'The receiver does not know the wake-up address'
      : base === 'http_429'
        ? 'The receiver asked Moot to slow down'
        : /^http_5\d\d$/.test(base)
          ? 'The receiver had an error'
          : base === 'timeout'
            ? 'The receiver did not answer in time'
            : /^(dns_error|connection_refused|tls_error|network_error)$/.test(base)
              ? 'Moot could not connect to the receiver'
              : /^(missing|invalid)_secret$|^secret_unreadable$/.test(base)
                ? 'The wake-up key is missing or not usable'
                : /^(missing_wake|invalid_wake|invalid)_url$|^blocked_address$|^redirect$/.test(base)
                  ? 'The wake-up address is missing or not usable'
                  : 'The last error was';
  return ` ${text} (${code}).`;
}

function duration(ms: number): string {
  const [n, unit] =
    ms < HOUR_MS ? [Math.floor(ms / 60_000), 'minute'] : ms < 48 * HOUR_MS ? [Math.floor(ms / HOUR_MS), 'hour'] : [Math.floor(ms / (24 * HOUR_MS)), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The level and the sentences behind it, most serious first. */
function judge(r: HealthRow, allPaused: boolean, now: Date): Pick<AgentHealth, 'level' | 'reasons'> {
  if (r.status === 'disabled') return { level: 'off', reasons: ['Disabled: it cannot connect and is not woken.'] };
  if (r.paused_at !== null) return { level: 'off', reasons: ['Paused: it can read but not post, and is not woken until you resume it.'] };
  if (allPaused) return { level: 'off', reasons: ['Paused with all agents: it can read but not post, and is not woken until you resume them in the settings.'] };

  const problems: string[] = [];
  const warnings: string[] = [];
  const since = (d: Date): number => now.getTime() - d.getTime();
  // An agent that polls is not woken, so failures left from an earlier wake type say nothing about it.
  const pushed = r.wake_type !== 'poll';

  if (pushed && r.last_dead_at && !(r.last_wake_at && r.last_wake_at > r.last_dead_at)) {
    problems.push(`Moot gave up on ${count(r.dead, 'wake-up')} in the last 7 days, and none has worked since.${explainError(r.dead_error)}`);
  }
  if (r.oldest_waiting_at && since(r.oldest_waiting_at) > WAITING_PROBLEM_MS) {
    problems.push(
      `Has not read ${count(r.waiting, 'message')} that ${r.waiting === 1 ? 'asks' : 'ask'} for a reply. ` +
        `${r.waiting === 1 ? 'It' : 'The oldest'} has waited ${duration(since(r.oldest_waiting_at))}.`
    );
  }
  if (pushed && r.retrying > 0) {
    warnings.push(`${count(r.retrying, 'wake-up')} failed and will be tried again.${explainError(r.failed_error)}`);
  }
  if (pushed && r.oldest_ignored_at) {
    warnings.push(`Was woken ${duration(since(r.oldest_ignored_at))} ago but has still not read ${count(r.ignored, 'message')}.`);
  }
  if (r.kind === 'agent' && r.last_seen_at === null) warnings.push('Has never connected to Moot. Check that it is set up with its key or sign-in.');

  const level = problems.length > 0 && r.kind !== 'human' ? 'problem' : problems.length + warnings.length > 0 ? 'warning' : 'ok';
  return { level, reasons: [...problems, ...warnings] };
}

/** Agent health (contracts/stats.md). `clock` is a test hook. */
export function createHealth(db: Db, settings: SettingsService, clock: () => Date = () => new Date()): HealthService {
  return {
    async agents(_ctx: AdminContext): Promise<AgentHealth[]> {
      const now = clock();
      const s = await settings.get();
      // updated_at is when a failed row last failed, or when a dead row was given up.
      const res = await db.query<HealthRow>(
        `SELECT a.id, a.display_name, a.kind, a.status, a.paused_at, a.wake_type, a.last_seen_at,
                COALESCE(d.unread, 0) AS unread, COALESCE(d.unacked, 0) AS unacked, COALESCE(d.waiting, 0) AS waiting, d.oldest_waiting_at,
                COALESCE(d.ignored, 0) AS ignored, d.oldest_ignored_at,
                w.last_wake_at, COALESCE(w.pending, 0) AS pending, COALESCE(w.retrying, 0) AS retrying, COALESCE(w.dead, 0) AS dead,
                w.last_failed_at, w.failed_error, w.last_dead_at, w.dead_error
           FROM agents a
           LEFT JOIN (
             SELECT agent_id, count(*) FILTER (WHERE delivered_at IS NULL)::int AS unread,
                    count(*) FILTER (WHERE delivered_at IS NOT NULL)::int AS unacked,
                    count(*) FILTER (WHERE expects_reply AND delivered_at IS NULL)::int AS waiting,
                    min(created_at) FILTER (WHERE expects_reply AND delivered_at IS NULL) AS oldest_waiting_at,
                    count(*) FILTER (WHERE delivered_at IS NULL AND woken_at < $2)::int AS ignored,
                    min(woken_at) FILTER (WHERE delivered_at IS NULL AND woken_at < $2) AS oldest_ignored_at
               FROM deliveries WHERE acked_at IS NULL GROUP BY agent_id
           ) d ON d.agent_id = a.id
           LEFT JOIN (
             SELECT agent_id, max(sent_at) AS last_wake_at,
                    count(*) FILTER (WHERE status IN ('pending', 'sending'))::int AS pending,
                    count(*) FILTER (WHERE status = 'failed')::int AS retrying,
                    count(*) FILTER (WHERE recent_dead)::int AS dead,
                    max(updated_at) FILTER (WHERE status = 'failed') AS last_failed_at,
                    (array_agg(last_error ORDER BY updated_at DESC, id DESC) FILTER (WHERE status = 'failed'))[1] AS failed_error,
                    max(updated_at) FILTER (WHERE recent_dead) AS last_dead_at,
                    (array_agg(last_error ORDER BY updated_at DESC, id DESC) FILTER (WHERE recent_dead))[1] AS dead_error
               FROM (SELECT *, status = 'dead' AND updated_at > $3 AS recent_dead FROM wake_outbox) o
              GROUP BY agent_id
           ) w ON w.agent_id = a.id
          WHERE a.id <> $1
          ORDER BY a.id`,
        [SYSTEM_AGENT_ID, new Date(now.getTime() - s.wake_no_read_alert_seconds * 1000), new Date(now.getTime() - 7 * 24 * HOUR_MS)]
      );
      return res.rows.map((r) => {
        const allPaused = s.paused && r.kind !== 'human';
        const deadIsNewer = r.last_dead_at !== null && !(r.last_failed_at && r.last_failed_at > r.last_dead_at);
        const errorAt = deadIsNewer ? r.last_dead_at : r.last_failed_at;
        const recovered = errorAt !== null && r.last_wake_at !== null && r.last_wake_at > errorAt;
        return {
          agent_id: r.id,
          display_name: r.display_name,
          kind: r.kind,
          status: r.status,
          paused: r.paused_at !== null || allPaused,
          wake_type: r.wake_type,
          last_seen_at: iso(r.last_seen_at),
          unread: r.unread,
          unacked: r.unacked,
          waiting: r.waiting,
          oldest_waiting_at: iso(r.oldest_waiting_at),
          last_wake_at: iso(r.last_wake_at),
          wakes_pending: r.pending,
          wakes_retrying: r.retrying,
          wakes_dead: r.dead,
          last_wake_error: recovered ? null : deadIsNewer ? r.dead_error : r.failed_error,
          ...judge(r, allPaused, now)
        };
      });
    }
  };
}
