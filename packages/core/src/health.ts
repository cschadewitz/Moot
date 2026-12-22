import { MootError, type AgentHealth, type Db, type HealthService, type SettingsService } from '@moot/shared';

/** Agent health (contracts/stats.md). */
export function createHealth(_db: Db, _settings: SettingsService): HealthService {
  return {
    async agents(): Promise<AgentHealth[]> {
      throw new MootError('unavailable', 'Agent health is not available yet');
    }
  };
}
