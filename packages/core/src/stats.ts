import { MootError, type Db, type MessageStats, type StatsService } from '@moot/shared';

/** Message statistics (contracts/stats.md). */
export function createStats(_db: Db): StatsService {
  return {
    async messages(): Promise<MessageStats> {
      throw new MootError('unavailable', 'Statistics are not available yet');
    }
  };
}
