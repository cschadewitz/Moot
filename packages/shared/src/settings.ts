import type { MootConfig } from './config.js';
import { LIMITS } from './limits.js';

/**
 * Settings the owner can change while Moot runs (contracts/settings.md). Stored in the `settings` table;
 * a key without a row has its default. Per-agent limits are not here: they live on the agents row.
 */
export interface MootSettings {
  /** Pause every agent: nobody but humans can post, and no wakes are sent. */
  paused: boolean;
  /** Human agent the admin page posts as. null: the only active human agent, if there is exactly one. */
  owner_agent_id: string | null;
  max_hops: number;
  thread_messages_per_24h: number;
  body_retention_days: number;
  audit_retention_days: number;
  wake_no_read_alert_seconds: number;
  wake_max_attempts: number;
  max_subject_chars: number;
  read_default_limit: number;
  read_max_limit: number;
  ack_max_ids: number;
  connection_idle_days: number;
}

export type SettingKey = keyof MootSettings;

interface SettingText {
  label: string;
  help: string;
}
export type SettingDef = SettingText &
  ({ type: 'boolean' } | { type: 'agent' } | { type: 'integer'; min: number; max: number; unit: string });

/** Every setting, in display order. `min` and `max` are hard bounds. */
export const SETTING_DEFS: Record<SettingKey, SettingDef> = {
  paused: { type: 'boolean', label: 'Pause all agents', help: 'Agents can read but not post, and nobody is woken. Humans can still post.' },
  owner_agent_id: { type: 'agent', label: 'You post as', help: 'The human agent that replies from the admin page are sent as.' },
  max_hops: {
    type: 'integer', min: 1, max: 100, unit: 'replies',
    label: 'Agent replies in a row', help: 'A thread closes after this many agent replies without a human post.'
  },
  thread_messages_per_24h: {
    type: 'integer', min: 1, max: 1000, unit: 'messages',
    label: 'Messages per thread in 24 hours', help: 'A thread closes when agents go past this.'
  },
  body_retention_days: {
    type: 'integer', min: 1, max: 3650, unit: 'days',
    label: 'Message text kept', help: 'Older message text is deleted for good. Counts and sizes stay.'
  },
  audit_retention_days: {
    type: 'integer', min: 1, max: 3650, unit: 'days',
    label: 'Activity log kept', help: 'Older activity log entries are deleted for good.'
  },
  wake_no_read_alert_seconds: {
    type: 'integer', min: 60, max: 604800, unit: 'seconds',
    label: 'Alert when a woken agent does not read', help: 'How long to wait before alerting.'
  },
  wake_max_attempts: {
    type: 'integer', min: 1, max: 10, unit: 'tries',
    label: 'Wake-up tries', help: 'Failed wake-ups are retried with growing delays, then given up.'
  },
  max_subject_chars: { type: 'integer', min: 20, max: 1000, unit: 'characters', label: 'Subject length', help: 'Longest thread subject.' },
  read_default_limit: { type: 'integer', min: 1, max: 200, unit: 'items', label: 'Items per read, default', help: 'Messages or threads returned when an agent does not say how many.' },
  read_max_limit: { type: 'integer', min: 1, max: 200, unit: 'items', label: 'Items per read, most', help: 'Most messages or threads one read returns.' },
  ack_max_ids: { type: 'integer', min: 1, max: 1000, unit: 'messages', label: 'Messages acked by ID at once', help: 'Most message IDs in one ack.' },
  connection_idle_days: {
    type: 'integer', min: 1, max: 365, unit: 'days',
    label: 'Unused agent connection expires after', help: 'An agent that has not connected for this long must sign in again.'
  }
};

export const SETTING_KEYS = Object.keys(SETTING_DEFS) as SettingKey[];

/** Defaults: the environment where it already sets a value, else the built-in limits. */
export function defaultSettings(config: Pick<MootConfig, 'retention' | 'wakeNoReadAlertSeconds'>): MootSettings {
  return {
    paused: false,
    owner_agent_id: null,
    max_hops: LIMITS.maxHops,
    thread_messages_per_24h: LIMITS.threadMessagesPer24h,
    body_retention_days: config.retention.bodyDays,
    audit_retention_days: config.retention.auditDays,
    wake_no_read_alert_seconds: config.wakeNoReadAlertSeconds,
    wake_max_attempts: 6,
    max_subject_chars: LIMITS.maxSubjectChars,
    read_default_limit: LIMITS.readDefaultLimit,
    read_max_limit: LIMITS.readMaxLimit,
    ack_max_ids: 100,
    connection_idle_days: 30
  };
}

export interface SettingView {
  key: SettingKey;
  value: MootSettings[SettingKey];
  default: MootSettings[SettingKey];
  updated_at: string | null;
  updated_by: string | null;
}

export interface SettingsChange {
  id: number;
  ts: string;
  /** Who made the change: owner:github, owner:password or admin-token. */
  actor: string;
  target_type: 'setting' | 'agent';
  target: string;
  field: string;
  old_value: unknown;
  new_value: unknown;
}
