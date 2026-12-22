import { hashIp, type AuditEntry, type AuditLog, type Db, type Logger, type MootConfig } from '@moot/shared';

const MAX_FIELD = 500;

function clip(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v.length > MAX_FIELD ? v.slice(0, MAX_FIELD) : v;
}

/** AuditLog over audit_log. IPs are stored only as salted hashes. Never throws. */
export function createAuditLog(db: Db, config: MootConfig, logger: Logger): AuditLog {
  return {
    async record(entry: AuditEntry): Promise<void> {
      try {
        await db.query(
          `INSERT INTO audit_log (agent_id, action, target, ok, error, channel, ip_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            entry.agentId ?? null,
            clip(entry.action) ?? 'unknown',
            clip(entry.target),
            entry.ok,
            clip(entry.error),
            entry.channel ?? null,
            hashIp(entry.ip ?? null, config.ipHashSalt)
          ]
        );
      } catch (err) {
        logger.error('audit write failed', { action: entry.action, err: err instanceof Error ? err.message : String(err) });
      }
    }
  };
}
