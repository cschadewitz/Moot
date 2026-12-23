import {
  defaultSettings,
  SETTING_DEFS,
  SETTING_KEYS,
  type AdminContext,
  type AuditLog,
  type Db,
  type MootConfig,
  type MootSettings,
  type Queryable,
  type SettingKey,
  type SettingsChange,
  type SettingsService,
  type SettingView
} from '@moot/shared';
import { actorOf, recordChanges } from './changes.js';
import { asInput, invalid, isoReq, lockSettings, optClampedInt, optInt, optString } from './util.js';

interface SettingRow {
  key: string;
  value: unknown;
  updated_at: Date;
  updated_by: string;
}

const isSettingKey = (k: string): k is SettingKey => Object.hasOwn(SETTING_DEFS, k);

/** What is wrong with a value, or null when it fits the setting's type and bounds. */
function problem(key: SettingKey, v: unknown): string | null {
  const def = SETTING_DEFS[key];
  switch (def.type) {
    case 'boolean':
      return typeof v === 'boolean' ? null : 'must be true or false';
    case 'agent':
      return typeof v === 'string' ? null : 'must be an agent id';
    case 'integer':
      return Number.isInteger(v) && (v as number) >= def.min && (v as number) <= def.max ? null : `must be a whole number from ${def.min} to ${def.max}`;
  }
}

/** Runtime settings and their change log (contracts/settings.md). */
export function createSettings(db: Db, config: MootConfig, audit: AuditLog): SettingsService {
  const defaults = defaultSettings(config);

  /** Rows that can be used; anything else falls back to the default. */
  async function load(q: Queryable): Promise<Map<SettingKey, SettingRow>> {
    const r = await q.query<SettingRow>('SELECT key, value, updated_at, updated_by FROM settings');
    const rows = new Map<SettingKey, SettingRow>();
    for (const row of r.rows) if (isSettingKey(row.key) && problem(row.key, row.value) === null) rows.set(row.key, row);
    return rows;
  }

  async function get(q: Queryable = db): Promise<MootSettings> {
    const values = Object.fromEntries([...(await load(q))].map(([key, row]) => [key, row.value]));
    return { ...defaults, ...values };
  }

  async function list(): Promise<SettingView[]> {
    const rows = await load(db);
    return SETTING_KEYS.map((key) => {
      const row = rows.get(key);
      return {
        key,
        value: row ? (row.value as SettingView['value']) : defaults[key],
        default: defaults[key],
        updated_at: row ? isoReq(row.updated_at) : null,
        updated_by: row?.updated_by ?? null
      };
    });
  }

  return {
    get,
    list,

    async update(ctx: AdminContext, patch: Partial<Record<SettingKey, unknown>>): Promise<SettingView[]> {
      const input = asInput(patch);
      const keys: SettingKey[] = [];
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined) continue;
        if (!isSettingKey(key)) throw invalid(`Unknown setting: ${key.slice(0, 64)}`);
        const p = value === null ? null : problem(key, value);
        if (p) throw invalid(`${key} ${p}`, { key });
        keys.push(key);
      }

      const changed = await db.transaction(async (tx) => {
        // One update at a time, so the cross-field check and the logged old values hold. Readers are not blocked.
        // Posts in progress finish first; later ones see the new values, so "pause all" and max_hops hold from here on.
        await lockSettings(tx);
        const before = await get(tx);
        const after: MootSettings = { ...before, ...Object.fromEntries(keys.map((key) => [key, input[key] ?? defaults[key]])) };
        if (after.read_default_limit > after.read_max_limit) {
          throw invalid('read_default_limit may not exceed read_max_limit', { key: keys.includes('read_default_limit') ? 'read_default_limit' : 'read_max_limit' });
        }
        if (after.owner_agent_id !== null && after.owner_agent_id !== before.owner_agent_id) {
          const r = await tx.query(`SELECT 1 FROM agents WHERE id = $1 AND kind = 'human' AND status = 'active'`, [after.owner_agent_id]);
          if (r.rowCount === 0) throw invalid('owner_agent_id must name an active human agent', { key: 'owner_agent_id' });
        }

        for (const key of keys) {
          if (input[key] === null) {
            await tx.query('DELETE FROM settings WHERE key = $1', [key]);
          } else if (after[key] !== before[key]) {
            await tx.query(
              `INSERT INTO settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
               ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
              [key, JSON.stringify(after[key]), actorOf(ctx)]
            );
          }
          await recordChanges(tx, ctx, 'setting', key, [{ field: 'value', old: before[key], new: after[key] }]);
        }
        if (after.max_hops !== before.max_hops) {
          // Closed threads too: reopening one then needs no extra step to give it the current value.
          await tx.query('UPDATE threads SET max_hops = $1 WHERE max_hops <> $1', [after.max_hops]);
        }
        return keys.filter((key) => after[key] !== before[key]);
      });
      if (changed.length > 0) {
        await audit.record({ agentId: null, action: 'admin.settings.update', target: changed.join(','), ok: true, ip: ctx?.ip ?? null, channel: 'admin' });
      }
      return list();
    },

    async changes(_ctx: AdminContext, q: Parameters<SettingsService['changes']>[1]): Promise<SettingsChange[]> {
      const o = asInput(q);
      const limit = optClampedInt(o.limit, 'limit', 1, 1000) ?? 100;
      const beforeId = optInt(o.before_id, 'before_id', 0);
      const type = optString(o.target_type, 'target_type', 20);
      if (type !== undefined && type !== 'setting' && type !== 'agent') throw invalid('target_type must be setting or agent');
      const target = optString(o.target, 'target', 64);
      const r = await db.query<Omit<SettingsChange, 'ts'> & { ts: Date }>(
        `SELECT id, ts, actor, target_type, target, field, old_value, new_value FROM settings_changes
          WHERE ($1::bigint IS NULL OR id < $1::bigint)
            AND ($2::text IS NULL OR target_type = $2::text)
            AND ($3::text IS NULL OR target = $3::text)
          ORDER BY id DESC LIMIT $4`,
        [beforeId ?? null, type ?? null, target ?? null, limit]
      );
      return r.rows.map((x) => ({ ...x, id: Number(x.id), ts: isoReq(x.ts) }));
    }
  };
}
