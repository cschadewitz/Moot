import { createTestDb, type TestDb } from '@moot/db';
import {
  isMootError,
  silentLogger,
  testConfig,
  type Channel,
  type CreateAgentInput,
  type MootConfig,
  type Principal,
  type Queryable,
  type RequestContext,
  type Scope
} from '@moot/shared';
import { expect } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import { effectiveScopes } from '../src/tokens.js';

export interface Env {
  t: TestDb;
  core: Core;
  config: MootConfig;
}

export async function setup(prefix: string, overrides: Partial<MootConfig> = {}): Promise<Env> {
  const t = await createTestDb(prefix);
  const config = testConfig({ databaseUrl: t.url, ...overrides });
  const core = createCore({ db: t.db, config, logger: silentLogger });
  return { t, core, config };
}

export async function addAgent(
  env: Env,
  id: string,
  kind: CreateAgentInput['kind'] = 'agent',
  extra: Partial<CreateAgentInput> = {}
): Promise<void> {
  await env.core.admin.createAgent({}, { id, display_name: id.toUpperCase(), provider: 'test', kind, ...extra });
}

/** RequestContext for an agent, built the way the static verifier builds a principal. */
export async function ctxFor(env: Env, id: string, opts: { channel?: Channel; scopes?: Scope[]; canWrite?: boolean } = {}): Promise<RequestContext> {
  const r = await env.t.db.query<{ kind: Principal['agentKind']; can_write: boolean }>('SELECT kind, can_write FROM agents WHERE id = $1', [id]);
  const row = r.rows[0];
  if (!row) throw new Error(`no agent ${id}`);
  const canWrite = opts.canWrite ?? row.can_write;
  return {
    principal: {
      agentId: id,
      agentKind: row.kind,
      canWrite,
      authType: 'static',
      credentialId: null,
      oauthClientId: null,
      scopes: opts.scopes ?? effectiveScopes(['moot:read', 'moot:write', 'moot:events'], canWrite)
    },
    channel: opts.channel ?? 'mcp',
    ip: '203.0.113.7',
    requestId: 'req_test'
  };
}

/** Assert that a promise rejects with a MootError of the given code; returns the error. */
export async function expectMootError(p: Promise<unknown>, code: string): Promise<{ code: string; retryAfter?: number; details?: Record<string, unknown>; message: string }> {
  try {
    await p;
  } catch (err) {
    if (!isMootError(err)) throw err;
    expect(err.code).toBe(code);
    return err;
  }
  throw new Error(`expected MootError ${code}, but the call succeeded`);
}

export async function count(env: Env, sql: string, params: unknown[] = []): Promise<number> {
  const r = await env.t.db.query<{ n: number }>(sql, params);
  return Number(r.rows[0]?.n ?? 0);
}

/** Run `during` while `lock` is held in another transaction. What waits for the lock goes on when it returns. */
export async function whileLocked(env: Env, lock: (tx: Queryable) => Promise<unknown>, during: () => Promise<void>): Promise<void> {
  await env.t.db.transaction(async (tx) => {
    await lock(tx);
    await during();
  });
}

/** Resolves once `n` sessions of the test database wait for a lock. */
export async function lockWaiters(env: Env, n: number): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const waiting = await count(env, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (waiting === n) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`expected ${n} sessions waiting for a lock`);
}
