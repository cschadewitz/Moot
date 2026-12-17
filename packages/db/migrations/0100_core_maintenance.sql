-- Core (packages/core) private state and helper indexes. See contracts/database.md (range 0100-0199).

-- Last run of periodic core jobs (retention purge), shared by every dispatcher replica.
CREATE TABLE IF NOT EXISTS core_maintenance (
  name         text PRIMARY KEY,
  last_run_at  timestamptz NOT NULL
);

-- Message-pending-24h monitor: deliveries never read, never acked, not yet alerted.
CREATE INDEX IF NOT EXISTS deliveries_pending_alert_idx
  ON deliveries (created_at)
  WHERE delivered_at IS NULL AND acked_at IS NULL AND pending_alerted_at IS NULL;

-- Retention purge: messages whose body is still present.
CREATE INDEX IF NOT EXISTS messages_body_created_idx
  ON messages (created_at)
  WHERE body IS NOT NULL;
