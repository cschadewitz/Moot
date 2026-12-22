// Reads the demo state file that the one-shot seed job writes (default /state/demo.json):
//
//   { "version": 1, "written_at": "...", "agents": {
//       "grok":  { "token": "moot_sk_...", "wake_secret": "whsec_..." },
//       "dot":   { "token": "moot_sk_...", "email": { "endpoint_path": "/ingest/email/ing_...", "hmac_secret": "...", "from": "...", "moot_address": "..." } },
//       "duet":  { "token": "moot_sk_..." },
//       "casey": { "token": "moot_sk_..." } } }
//
// The file stands in for "the owner pastes the token and secrets into each agent's settings".
// It is re-read whenever it changes, so a re-run of the seed job is picked up without restarts.

import { readFileSync, statSync } from 'node:fs';

export const DEFAULT_STATE_PATH = '/state/demo.json';

export function createStateLoader(path = process.env.MOOT_DEMO_STATE || DEFAULT_STATE_PATH) {
  let cache = null;
  let stamp = null;
  return {
    path,
    /** Parsed file, or null while it does not exist (or is unreadable). */
    read() {
      try {
        const st = statSync(path);
        const next = `${st.mtimeMs}:${st.size}`;
        if (next !== stamp) {
          cache = JSON.parse(readFileSync(path, 'utf8'));
          stamp = next;
        }
        return cache;
      } catch {
        return cache;
      }
    },
    agent(id) {
      return this.read()?.agents?.[id] ?? null;
    }
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the state file has what `isReady(agentState)` needs. Logs every ~10 s while waiting.
 * timeoutMs 0 waits forever (the long-running fakes); the one-shot tools pass a limit.
 */
export async function waitForAgentState(loader, agentId, { isReady = (a) => Boolean(a?.token), log = () => {}, intervalMs = 1000, timeoutMs = 0 } = {}) {
  const started = Date.now();
  let lastLog = 0;
  for (;;) {
    const a = loader.agent(agentId);
    if (a && isReady(a)) return a;
    const waited = Date.now() - started;
    if (timeoutMs && waited >= timeoutMs) throw new Error(`no ${agentId} credentials in ${loader.path} after ${Math.round(waited / 1000)} s (did the seed job run? docker compose logs seed)`);
    if (Date.now() - lastLog >= 10000) {
      log(`waiting for the seed job to write ${agentId}'s credentials to ${loader.path} (docker compose logs seed)`);
      lastLog = Date.now();
    }
    await sleep(intervalMs);
  }
}
