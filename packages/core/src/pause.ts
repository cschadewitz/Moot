import { MootError, type MootSettings, type Queryable, type SettingsService } from '@moot/shared';
import { SYSTEM_AGENT_ID, type AgentRow } from './agents.js';
import { holdSettings } from './util.js';

/** Whether an agent is paused, on its own or by the `paused` setting (contracts/settings.md, "Pause"). */
export function isPaused(agent: Pick<AgentRow, 'id' | 'kind' | 'paused_at'>, allPaused: boolean): boolean {
  if (agent.id === SYSTEM_AGENT_ID) return false;
  return agent.paused_at !== null || (allPaused && agent.kind !== 'human');
}

/** For operations a disabled or paused agent may not do: posting and changing group members. */
export function requireMayWrite(agent: AgentRow | null | undefined, allPaused: boolean): asserts agent is AgentRow {
  if (!agent || agent.status !== 'active') throw new MootError('forbidden', 'This agent is disabled');
  if (isPaused(agent, allPaused)) {
    throw new MootError('agent_paused', 'The owner has paused this agent. It can still read, but not post or change group members.');
  }
}

/**
 * The same check inside the transaction that writes. The agent and the settings then stay as they are until it ends:
 * once a pause has been saved, nothing more from the agent is stored, even if it was already waiting for a lock.
 */
export async function admitWrite(tx: Queryable, agentId: string, settings: SettingsService): Promise<{ agent: AgentRow; settings: MootSettings }> {
  await holdSettings(tx);
  const current = await settings.get(tx);
  const r = await tx.query<AgentRow>('SELECT * FROM agents WHERE id = $1 FOR SHARE', [agentId]);
  const agent = r.rows[0];
  requireMayWrite(agent, current.paused);
  return { agent, settings: current };
}
