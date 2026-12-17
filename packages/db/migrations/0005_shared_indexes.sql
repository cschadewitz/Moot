-- Lead-owned shared index (delivery's wake-no-read monitor runs this query every dispatcher pass).
CREATE INDEX IF NOT EXISTS deliveries_woken_unread_idx ON deliveries (woken_at)
  WHERE woken_at IS NOT NULL AND wake_alerted_at IS NULL AND delivered_at IS NULL AND acked_at IS NULL;
