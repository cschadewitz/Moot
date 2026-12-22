import {
  defaultSettings,
  MootError,
  SETTING_KEYS,
  type AdminContext,
  type AuditLog,
  type Db,
  type MootConfig,
  type MootSettings,
  type SettingsChange,
  type SettingsService,
  type SettingView
} from '@moot/shared';

/** Runtime settings (contracts/settings.md). Until changes can be stored, every setting has its default. */
export function createSettings(_db: Db, config: MootConfig, _audit: AuditLog): SettingsService {
  const defaults = defaultSettings(config);
  return {
    async get(): Promise<MootSettings> {
      return { ...defaults };
    },
    async list(_ctx: AdminContext): Promise<SettingView[]> {
      return SETTING_KEYS.map((key) => ({ key, value: defaults[key], default: defaults[key], updated_at: null, updated_by: null }));
    },
    async update(): Promise<SettingView[]> {
      throw new MootError('unavailable', 'Settings cannot be changed yet');
    },
    async changes(): Promise<SettingsChange[]> {
      return [];
    }
  };
}
