import { createHmac } from 'node:crypto';
import { createTestDb, type TestDb } from '@moot/db';
import {
  MootError,
  newMessageId,
  newThreadId,
  silentLogger,
  testConfig,
  type Agent,
  type AgentDirectory,
  type AuditEntry,
  type AuditLog,
  type Db,
  type IngestKind,
  type MessageService,
  type PostMessageInput,
  type PostMessageResult,
  type RequestContext
} from '@moot/shared';
import { createIngest, type IngestModule } from '../src/index.js';

export { createTestDb, type TestDb };

// ---------------------------------------------------------------------------
// SQL fixtures (core tables)
// ---------------------------------------------------------------------------

export async function insertAgent(
  db: Db,
  id: string,
  opts: { kind?: 'agent' | 'human' | 'service'; status?: 'active' | 'disabled'; maxBodyBytes?: number; canWrite?: boolean } = {}
): Promise<void> {
  await db.query(
    `INSERT INTO agents (id, display_name, provider, kind, status, max_body_bytes, can_write) VALUES ($1, $2, 'test', $3, $4, $5, $6)`,
    [id, id.toUpperCase(), opts.kind ?? 'agent', opts.status ?? 'active', opts.maxBodyBytes ?? 16384, opts.canWrite ?? true]
  );
}

export async function insertThread(db: Db, opts: { createdBy: string; participants: string[]; subject?: string }): Promise<string> {
  const id = newThreadId();
  await db.query(`INSERT INTO threads (id, subject, created_by) VALUES ($1, $2, $3)`, [id, opts.subject ?? 'fixture', opts.createdBy]);
  for (const p of opts.participants) {
    await db.query(`INSERT INTO thread_participants (thread_id, agent_id) VALUES ($1, $2)`, [id, p]);
  }
  return id;
}

/** A message plus one delivery row per recipient. */
export async function insertMessage(db: Db, opts: { threadId: string; from: string; to: string[]; body?: string }): Promise<string> {
  const id = newMessageId();
  const r = await db.query<{ seq: number }>(
    `INSERT INTO messages (id, thread_id, from_agent, body, source) VALUES ($1, $2, $3, $4, 'mcp') RETURNING seq`,
    [id, opts.threadId, opts.from, opts.body ?? 'hello']
  );
  const seq = r.rows[0]!.seq;
  for (const to of opts.to) {
    await db.query(`INSERT INTO deliveries (message_id, agent_id, seq, thread_id) VALUES ($1, $2, $3, $4)`, [id, to, seq, opts.threadId]);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Fakes for the interfaces ingest depends on
// ---------------------------------------------------------------------------

/** AgentDirectory over the agents table (tests only: production code goes through core). */
export function sqlAgentDirectory(db: Db): AgentDirectory {
  return {
    async get(id: string): Promise<Agent | null> {
      const r = await db.query<Record<string, unknown>>(`SELECT * FROM agents WHERE id = $1`, [id]);
      const a = r.rows[0];
      if (!a) return null;
      return {
        id: a.id as string,
        displayName: a.display_name as string,
        provider: a.provider as string,
        kind: a.kind as Agent['kind'],
        description: (a.description as string | null) ?? null,
        canWrite: a.can_write as boolean,
        status: a.status as Agent['status'],
        wake: {
          type: a.wake_type as Agent['wake']['type'],
          url: null,
          hasSecret: false,
          secretRef: null,
          debounceSeconds: a.wake_debounce_s as number,
          dailyCap: null,
          skipIntents: []
        },
        limits: { postsPerHour: a.posts_per_hour as number, maxBodyBytes: a.max_body_bytes as number, maxRecipients: a.max_recipients as number },
        lastSeenAt: null,
        createdAt: new Date(a.created_at as Date).toISOString(),
        updatedAt: new Date(a.updated_at as Date).toISOString()
      };
    },
    async list() {
      return [];
    },
    async getWakeSecret() {
      return null;
    }
  };
}

export interface PostCall {
  ctx: RequestContext;
  input: PostMessageInput;
}

/** MessageService that records postMessage calls; honours idempotency keys like core does. */
export class FakeMessages implements MessageService {
  calls: PostCall[] = [];
  /** When set, postMessage throws this instead of posting. */
  fail: MootError | Error | null = null;
  private byKey = new Map<string, PostMessageResult>();
  private seq = 0;

  async postMessage(ctx: RequestContext, input: PostMessageInput): Promise<PostMessageResult> {
    this.calls.push({ ctx, input });
    if (this.fail) throw this.fail;
    const key = input.idempotency_key ? `${ctx.principal.agentId}|${input.idempotency_key}` : null;
    const prior = key ? this.byKey.get(key) : undefined;
    if (prior) return prior;
    const to = Array.isArray(input.to) ? input.to : [input.to];
    const result: PostMessageResult = {
      message_id: newMessageId(),
      thread_id: input.thread_id ?? newThreadId(),
      seq: ++this.seq,
      hop: 0,
      delivered_to: to
    };
    if (key) this.byKey.set(key, result);
    return result;
  }
  /** Distinct messages actually created. */
  get created(): number {
    return this.byKey.size;
  }
  listAgents(): never {
    throw new Error('not used by ingest');
  }
  readMessages(): never {
    throw new Error('not used by ingest');
  }
  waitForMessages(): never {
    throw new Error('not used by ingest');
  }
  listThreads(): never {
    throw new Error('not used by ingest');
  }
  ack(): never {
    throw new Error('not used by ingest');
  }
}

export class FakeAudit implements AuditLog {
  entries: AuditEntry[] = [];
  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }
  actions(action: string): AuditEntry[] {
    return this.entries.filter((e) => e.action === action);
  }
  rejections(): string[] {
    return this.actions('ingest.rejected').map((e) => e.error ?? '');
  }
  clear(): void {
    this.entries = [];
  }
}

export interface Harness {
  ingest: IngestModule;
  messages: FakeMessages;
  audit: FakeAudit;
  clock: { now: number };
  post(path: string, init: { headers?: Record<string, string>; body?: string | FormData | Uint8Array }): Promise<Response>;
  createSource(kind: IngestKind, agentId: string, config: Record<string, unknown>, secret?: string): Promise<{ id: string; path: string; secret: string }>;
}

export function harness(db: Db): Harness {
  const messages = new FakeMessages();
  const audit = new FakeAudit();
  const clock = { now: Date.now() };
  const ingest = createIngest({
    db,
    config: testConfig(),
    logger: silentLogger,
    audit,
    agents: sqlAgentDirectory(db),
    messages,
    now: () => new Date(clock.now)
  });
  return {
    ingest,
    messages,
    audit,
    clock,
    async post(path, init) {
      const req = new Request(`http://localhost${path}`, { method: 'POST', headers: init.headers ?? {}, body: init.body ?? null });
      return ingest.routes.request(req);
    },
    async createSource(kind, agentId, config, secret) {
      const created = await ingest.sources.create({ ip: null }, secret === undefined ? { kind, agent_id: agentId, config } : { kind, agent_id: agentId, config, secret });
      return { id: created.id, path: created.endpoint_path, secret: secret ?? created.secret! };
    }
  };
}

// ---------------------------------------------------------------------------
// Provider signing
// ---------------------------------------------------------------------------

export const nowSeconds = (clock: { now: number }): number => Math.floor(clock.now / 1000);

export function hmacHex(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data, 'utf8').digest('hex');
}

export function slackHeaders(secret: string, body: string, ts: number): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-slack-request-timestamp': String(ts),
    'x-slack-signature': `v0=${hmacHex(secret, `v0:${ts}:${body}`)}`
  };
}

export function githubHeaders(secret: string, body: string, event: string, delivery: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-github-event': event,
    'x-github-delivery': delivery,
    'x-hub-signature-256': `sha256=${hmacHex(secret, body)}`
  };
}

export function mootSignatureHeaders(secret: string, body: string, t: number): Record<string, string> {
  return { 'content-type': 'application/json', 'x-moot-signature': `t=${t},v1=${hmacHex(secret, `${t}.${body}`)}` };
}

export function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}
