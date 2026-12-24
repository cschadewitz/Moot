import {
  createSecretBox,
  type AdminAgentView,
  type Agent,
  type AgentDirectory,
  type AgentKind,
  type AgentStatus,
  type Db,
  type Intent,
  type Logger,
  type MootConfig,
  type Queryable,
  type WakeType
} from '@moot/shared';
import { iso, isoReq } from './util.js';

/** Raw agents row as returned by pg. */
export interface AgentRow {
  id: string;
  display_name: string;
  provider: string;
  kind: AgentKind;
  description: string | null;
  /** The human who answers for this agent; null for humans, for Moot itself and when none is recorded. */
  owner_id: string | null;
  can_write: boolean;
  can_broadcast: boolean;
  can_use_approvals: boolean;
  owner_version: number;
  status: AgentStatus;
  paused_at: Date | null;
  wake_type: WakeType;
  wake_url: string | null;
  wake_secret_ref: string | null;
  wake_secret_ciphertext: string | null;
  wake_debounce_s: number;
  wake_daily_cap: number | null;
  wake_skip_intents: string[] | null;
  posts_per_hour: number;
  max_body_bytes: number;
  max_recipients: number;
  last_seen_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const SYSTEM_AGENT_ID = 'moot';

export function toAgent(r: AgentRow): Agent {
  return {
    id: r.id,
    displayName: r.display_name,
    provider: r.provider,
    kind: r.kind,
    description: r.description,
    ownerId: r.owner_id,
    canWrite: r.can_write,
    canBroadcast: r.can_broadcast,
    canUseApprovals: r.can_use_approvals,
    status: r.status,
    pausedAt: iso(r.paused_at),
    wake: {
      type: r.wake_type,
      url: r.wake_url,
      hasSecret: Boolean(r.wake_secret_ciphertext || r.wake_secret_ref),
      secretRef: r.wake_secret_ref,
      debounceSeconds: r.wake_debounce_s,
      dailyCap: r.wake_daily_cap,
      skipIntents: (r.wake_skip_intents ?? []) as Intent[]
    },
    limits: {
      postsPerHour: r.posts_per_hour,
      maxBodyBytes: r.max_body_bytes,
      maxRecipients: r.max_recipients
    },
    lastSeenAt: iso(r.last_seen_at),
    createdAt: isoReq(r.created_at),
    updatedAt: isoReq(r.updated_at)
  };
}

export function toAdminAgentView(r: AgentRow): AdminAgentView {
  return {
    id: r.id,
    display_name: r.display_name,
    provider: r.provider,
    kind: r.kind,
    description: r.description,
    owner_id: r.owner_id,
    can_write: r.can_write,
    can_broadcast: r.can_broadcast,
    can_use_approvals: r.can_use_approvals,
    status: r.status,
    paused_at: iso(r.paused_at),
    wake: {
      type: r.wake_type,
      url: r.wake_url,
      has_secret: Boolean(r.wake_secret_ciphertext || r.wake_secret_ref),
      secret_ref: r.wake_secret_ref,
      debounce_s: r.wake_debounce_s,
      daily_cap: r.wake_daily_cap,
      skip_intents: (r.wake_skip_intents ?? []) as Intent[]
    },
    limits: { posts_per_hour: r.posts_per_hour, max_body_bytes: r.max_body_bytes, max_recipients: r.max_recipients },
    last_seen_at: iso(r.last_seen_at),
    created_at: isoReq(r.created_at),
    updated_at: isoReq(r.updated_at)
  };
}

export async function loadAgentRow(q: Queryable, id: string): Promise<AgentRow | null> {
  const r = await q.query<AgentRow>('SELECT * FROM agents WHERE id = $1', [id]);
  return r.rows[0] ?? null;
}

export function createAgentDirectory(db: Db, config: MootConfig, logger: Logger): AgentDirectory {
  const box = createSecretBox(config.encryptionKey);
  return {
    async get(id: string): Promise<Agent | null> {
      if (typeof id !== 'string' || id.length === 0 || id.length > 64) return null;
      const row = await loadAgentRow(db, id);
      return row ? toAgent(row) : null;
    },
    async list(opts?: { includeDisabled?: boolean }): Promise<Agent[]> {
      const r = await db.query<AgentRow>(
        opts?.includeDisabled ? 'SELECT * FROM agents ORDER BY id' : `SELECT * FROM agents WHERE status = 'active' ORDER BY id`
      );
      return r.rows.map(toAgent);
    },
    async getWakeSecret(id: string): Promise<string | null> {
      const r = await db.query<{ wake_secret_ciphertext: string | null; wake_secret_ref: string | null }>(
        'SELECT wake_secret_ciphertext, wake_secret_ref FROM agents WHERE id = $1',
        [id]
      );
      const row = r.rows[0];
      if (!row) return null;
      if (row.wake_secret_ciphertext) {
        try {
          return box.decrypt(row.wake_secret_ciphertext);
        } catch {
          logger.error('wake secret could not be decrypted (MOOT_ENCRYPTION_KEY changed?)', { agent_id: id });
          return null;
        }
      }
      if (row.wake_secret_ref) {
        const m = /^env:([A-Z][A-Z0-9_]*)$/.exec(row.wake_secret_ref);
        if (!m) return null;
        const v = process.env[m[1]!];
        if (v === undefined || v === '') {
          logger.warn('wake secret environment variable is not set', { agent_id: id, variable: m[1] });
          return null;
        }
        return v;
      }
      return null;
    },
    async touchLastSeen(agentId: string, at: Date = new Date()): Promise<void> {
      await db.query(
        `UPDATE agents SET last_seen_at = $2
          WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < $2::timestamptz - interval '1 minute')`,
        [agentId, at]
      );
    }
  };
}
