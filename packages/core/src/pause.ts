import { MootError, type SettingsService } from '@moot/shared';
import { SYSTEM_AGENT_ID, type AgentRow } from './agents.js';

/** Whether an agent is paused, on its own or by the `paused` setting (contracts/settings.md, "Pause"). */
export function isPaused(agent: Pick<AgentRow, 'id' | 'kind' | 'paused_at'>, allPaused: boolean): boolean {
  if (agent.id === SYSTEM_AGENT_ID) return false;
  return agent.paused_at !== null || (allPaused && agent.kind !== 'human');
}

/** For operations a paused agent may not do: posting and changing group members. */
export async function requireNotPaused(agent: Pick<AgentRow, 'id' | 'kind' | 'paused_at'>, settings: SettingsService): Promise<void> {
  if (isPaused(agent, (await settings.get()).paused)) {
    throw new MootError('agent_paused', 'The owner has paused this agent. It can still read, but not post or change group members.');
  }
}
