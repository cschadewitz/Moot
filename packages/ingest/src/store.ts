import type { Db, IngestKind, IngestSourceView, Queryable } from '@moot/shared';

/** One row of ingest_sources (secret still encrypted). */
export interface SourceRecord {
  id: string;
  kind: IngestKind;
  agentId: string;
  config: Record<string, unknown>;
  secretCiphertext: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface SourceRow {
  id: string;
  kind: IngestKind;
  agent_id: string;
  config: Record<string, unknown> | null;
  secret_ciphertext: string | null;
  enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = 'id, kind, agent_id, config, secret_ciphertext, enabled, created_at, updated_at';

const iso = (v: Date | string): string => new Date(v).toISOString();

function toRecord(r: SourceRow): SourceRecord {
  return {
    id: r.id,
    kind: r.kind,
    agentId: r.agent_id,
    config: r.config ?? {},
    secretCiphertext: r.secret_ciphertext,
    enabled: r.enabled,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at)
  };
}

export function endpointPath(kind: IngestKind, id: string): string {
  return `/ingest/${kind}/${id}`;
}

export function toView(r: SourceRecord): IngestSourceView {
  return {
    id: r.id,
    kind: r.kind,
    agent_id: r.agentId,
    config: r.config,
    enabled: r.enabled,
    has_secret: r.secretCiphertext !== null,
    endpoint_path: endpointPath(r.kind, r.id),
    created_at: r.createdAt
  };
}

/** How long provider delivery ids are remembered. */
export const SEEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** SQL for ingest's private tables and the read-only thread lookups it needs for routing. */
export function createStore(db: Db) {
  return {
    async getSource(id: string, q: Queryable = db): Promise<SourceRecord | null> {
      const r = await q.query<SourceRow>(`SELECT ${COLUMNS} FROM ingest_sources WHERE id = $1`, [id]);
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },

    async listSources(): Promise<SourceRecord[]> {
      const r = await db.query<SourceRow>(`SELECT ${COLUMNS} FROM ingest_sources ORDER BY created_at, id`);
      return r.rows.map(toRecord);
    },

    async insertSource(s: { id: string; kind: IngestKind; agentId: string; config: Record<string, unknown>; secretCiphertext: string; enabled: boolean }): Promise<SourceRecord> {
      const r = await db.query<SourceRow>(
        `INSERT INTO ingest_sources (id, kind, agent_id, config, secret_ciphertext, enabled)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING ${COLUMNS}`,
        [s.id, s.kind, s.agentId, JSON.stringify(s.config), s.secretCiphertext, s.enabled]
      );
      return toRecord(r.rows[0]!);
    },

    async updateSource(
      id: string,
      patch: { enabled?: boolean; config?: Record<string, unknown>; secretCiphertext?: string }
    ): Promise<SourceRecord | null> {
      const r = await db.query<SourceRow>(
        `UPDATE ingest_sources SET
           enabled = COALESCE($2, enabled),
           config = COALESCE($3::jsonb, config),
           secret_ciphertext = COALESCE($4, secret_ciphertext),
           updated_at = now()
         WHERE id = $1 RETURNING ${COLUMNS}`,
        [id, patch.enabled ?? null, patch.config ? JSON.stringify(patch.config) : null, patch.secretCiphertext ?? null]
      );
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },

    async deleteSource(id: string): Promise<boolean> {
      const r = await db.query(`DELETE FROM ingest_sources WHERE id = $1`, [id]);
      return r.rowCount > 0;
    },

    // --- provider delivery-id de-duplication -------------------------------------------

    async hasSeen(sourceId: string, deliveryId: string): Promise<boolean> {
      const r = await db.query(`SELECT 1 FROM ingest_seen WHERE source_id = $1 AND delivery_id = $2`, [sourceId, deliveryId]);
      return r.rowCount > 0;
    },

    async markSeen(sourceId: string, deliveryId: string, now: Date): Promise<void> {
      await db.query(
        `INSERT INTO ingest_seen (source_id, delivery_id, seen_at) VALUES ($1, $2, $3) ON CONFLICT (source_id, delivery_id) DO NOTHING`,
        [sourceId, deliveryId, now]
      );
    },

    async pruneSeen(now: Date): Promise<number> {
      const r = await db.query(`DELETE FROM ingest_seen WHERE seen_at < $1`, [new Date(now.getTime() - SEEN_RETENTION_MS)]);
      return r.rowCount;
    },

    // --- thread routing (SELECT only on core tables) ---------------------------------------

    async threadParticipants(threadId: string): Promise<string[] | null> {
      const t = await db.query(`SELECT 1 FROM threads WHERE id = $1`, [threadId]);
      if (t.rowCount === 0) return null;
      const r = await db.query<{ agent_id: string }>(
        `SELECT agent_id FROM thread_participants WHERE thread_id = $1 ORDER BY joined_at, agent_id`,
        [threadId]
      );
      return r.rows.map((x) => x.agent_id);
    },

    /** Newest message in the thread addressed to the agent (it has a delivery row for it). */
    async newestMessageTo(threadId: string, agentId: string): Promise<string | null> {
      const r = await db.query<{ message_id: string }>(
        `SELECT message_id FROM deliveries WHERE thread_id = $1 AND agent_id = $2 ORDER BY seq DESC LIMIT 1`,
        [threadId, agentId]
      );
      return r.rows[0]?.message_id ?? null;
    }
  };
}

export type Store = ReturnType<typeof createStore>;
