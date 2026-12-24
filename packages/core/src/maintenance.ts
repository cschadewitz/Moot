import type { Db, Logger, Maintenance, Notifier, PurgeResult, SettingsService } from '@moot/shared';
import { SYSTEM_AGENT_ID, type AgentRow } from './agents.js';
import { isPaused } from './pause.js';

const PURGE_JOB = 'purge';

export interface MaintenanceModule extends Maintenance {
  /** Run the retention purge now (admin), recording it as the latest purge. */
  purgeNow(now?: Date): Promise<PurgeResult>;
}

export function createMaintenance(db: Db, settings: SettingsService, logger: Logger, notifier: Notifier): MaintenanceModule {
  async function purge(now: Date, force: boolean): Promise<PurgeResult | null> {
    return db.transaction(async (tx) => {
      // Claim the daily slot atomically; several dispatcher replicas may race here.
      const claim = await tx.query(
        force
          ? `INSERT INTO core_maintenance (name, last_run_at) VALUES ($1, $2)
             ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at
             RETURNING 1`
          : `INSERT INTO core_maintenance (name, last_run_at) VALUES ($1, $2)
             ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at
             WHERE core_maintenance.last_run_at <= excluded.last_run_at - interval '24 hours'
             RETURNING 1`,
        [PURGE_JOB, now]
      );
      if (claim.rowCount === 0) return null;
      const { audit_retention_days, body_retention_days } = await settings.get(tx);

      const audit = await tx.query(`DELETE FROM audit_log WHERE ts < $1::timestamptz - make_interval(days => $2::int)`, [
        now,
        audit_retention_days
      ]);
      await tx.query(`DELETE FROM approvals WHERE created_at < $1::timestamptz - make_interval(days => $2::int)`, [now, audit_retention_days]);
      // The proofs hold a hash of the body, and a short text can be guessed from its hash.
      const bodies = await tx.query(
        `UPDATE messages SET body = NULL, proof = NULL, agent_signature = NULL, body_purged_at = $1::timestamptz
          WHERE body IS NOT NULL AND created_at < $1::timestamptz - make_interval(days => $2::int)`,
        [now, body_retention_days]
      );
      const outbox = await tx.query(
        `DELETE FROM wake_outbox
          WHERE status IN ('sent', 'skipped', 'dead') AND created_at < $1::timestamptz - make_interval(days => $2::int)`,
        [now, body_retention_days]
      );
      // Housekeeping: dedupe keys only matter for 24 h.
      await tx.query(`DELETE FROM owner_notifications WHERE sent_at < $1::timestamptz - interval '7 days'`, [now]);
      const result: PurgeResult = {
        bodies_purged: bodies.rowCount,
        audit_rows_deleted: audit.rowCount,
        outbox_rows_deleted: outbox.rowCount
      };
      return result;
    });
  }

  async function pendingAlerts(now: Date): Promise<void> {
    // Paused agents are left unmarked: what is still unread when they are resumed alerts then.
    const { paused: allPaused } = await settings.get();
    const all = await db.query<Pick<AgentRow, 'id' | 'kind' | 'paused_at'>>('SELECT id, kind, paused_at FROM agents');
    const paused = all.rows.filter((a) => isPaused(a, allPaused)).map((a) => a.id);
    const r = await db.query<{ agent_id: string; seq: number; from_agent: string; status: string | null }>(
      `WITH due AS (
         SELECT d.message_id, d.agent_id FROM deliveries d
          WHERE d.created_at < $1::timestamptz - interval '24 hours'
            AND d.delivered_at IS NULL AND d.acked_at IS NULL AND d.pending_alerted_at IS NULL
            AND d.agent_id <> ALL($2::text[])
            AND d.wake_requested
          FOR UPDATE SKIP LOCKED
       )
       UPDATE deliveries d SET pending_alerted_at = $1::timestamptz
         FROM due
        WHERE d.message_id = due.message_id AND d.agent_id = due.agent_id
       RETURNING d.agent_id, d.seq,
                 (SELECT m.from_agent FROM messages m WHERE m.id = d.message_id) AS from_agent,
                 (SELECT a.status FROM agents a WHERE a.id = d.agent_id) AS status`,
      [now, paused]
    );
    // Owner alerts themselves (from moot) and disabled agents do not raise alerts.
    const byAgent = new Map<string, { count: number; oldest: number }>();
    for (const row of r.rows) {
      if (row.from_agent === SYSTEM_AGENT_ID || row.status !== 'active') continue;
      const cur = byAgent.get(row.agent_id);
      const seq = Number(row.seq);
      if (cur) {
        cur.count++;
        cur.oldest = Math.min(cur.oldest, seq);
      } else {
        byAgent.set(row.agent_id, { count: 1, oldest: seq });
      }
    }
    const day = now.toISOString().slice(0, 10);
    for (const [agentId, info] of [...byAgent.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      await notifier.notifyOwner(
        'message_pending_24h',
        `${info.count} message(s) for ${agentId} have been waiting unread for more than 24 hours (oldest seq ${info.oldest}). ` +
          `Check that ${agentId} is polling Moot or being woken.`,
        { dedupeKey: `pending:${agentId}:${day}` }
      );
    }
  }

  return {
    async runOnce(now: Date = new Date(), opts?: { forcePurge?: boolean }): Promise<PurgeResult | null> {
      await pendingAlerts(now);
      const result = await purge(now, opts?.forcePurge === true);
      if (result) logger.info('retention purge', { ...result });
      return result;
    },
    async purgeNow(now: Date = new Date()): Promise<PurgeResult> {
      const result = await purge(now, true);
      // A forced purge always claims the slot, so a result is always present.
      const r = result ?? { bodies_purged: 0, audit_rows_deleted: 0, outbox_rows_deleted: 0 };
      logger.info('retention purge (admin)', { ...r });
      return r;
    }
  };
}
