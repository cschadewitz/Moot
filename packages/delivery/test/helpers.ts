import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  defaultSettings,
  eventIdFor,
  newMessageId,
  newThreadId,
  testConfig,
  type Agent,
  type AgentDirectory,
  type AuditEntry,
  type AuditLog,
  type Db,
  type Intent,
  type Logger,
  type MootSettings,
  type NotificationKind,
  type Notifier,
  type Principal,
  type RequestContext,
  type SettingsService,
  type WakeType
} from '@moot/shared';

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  }
};

export class FakeAudit implements AuditLog {
  entries: AuditEntry[] = [];
  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }
  actions(): string[] {
    return this.entries.map((e) => e.action);
  }
  find(action: string): AuditEntry[] {
    return this.entries.filter((e) => e.action === action);
  }
}

export class FakeNotifier implements Notifier {
  calls: Array<{ kind: NotificationKind; text: string; dedupeKey: string | undefined }> = [];
  async notifyOwner(kind: NotificationKind, text: string, opts?: { dedupeKey?: string }): Promise<void> {
    this.calls.push({ kind, text, dedupeKey: opts?.dedupeKey });
  }
}

/** Only `get` is used by delivery. Change `values`, or the `over` object passed in, to change a setting while a dispatcher runs. */
export class FakeSettings implements Pick<SettingsService, 'get'> {
  values: MootSettings = defaultSettings(testConfig());
  constructor(private readonly over: Partial<MootSettings> = {}) {}
  async get(): Promise<MootSettings> {
    return { ...this.values, ...this.over };
  }
}
export const fakeSettings = (over: Partial<MootSettings> = {}): FakeSettings => new FakeSettings(over);

interface AgentRow {
  id: string;
  display_name: string;
  provider: string;
  kind: 'agent' | 'human' | 'service';
  description: string | null;
  owner_id: string | null;
  can_write: boolean;
  can_broadcast: boolean;
  paused_at: Date | null;
  status: 'active' | 'disabled';
  wake_type: WakeType;
  wake_url: string | null;
  wake_secret_ref: string | null;
  wake_secret_ciphertext: string | null;
  wake_debounce_s: number;
  wake_daily_cap: number | null;
  wake_skip_intents: Intent[];
  posts_per_hour: number;
  max_body_bytes: number;
  max_recipients: number;
  last_seen_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** AgentDirectory over the real agents table (core is not in this worktree); secrets from memory. */
export class DbAgents implements AgentDirectory {
  secrets = new Map<string, string>();
  constructor(private readonly db: Db) {}
  private map(r: AgentRow): Agent {
    return {
      id: r.id,
      displayName: r.display_name,
      provider: r.provider,
      kind: r.kind,
      description: r.description,
      ownerId: r.owner_id,
      canWrite: r.can_write,
      canBroadcast: r.can_broadcast,
      canUseApprovals: false,
      pausedAt: r.paused_at ? r.paused_at.toISOString() : null,
      status: r.status,
      wake: {
        type: r.wake_type,
        url: r.wake_url,
        hasSecret: this.secrets.has(r.id),
        secretRef: r.wake_secret_ref,
        debounceSeconds: r.wake_debounce_s,
        dailyCap: r.wake_daily_cap,
        skipIntents: r.wake_skip_intents
      },
      limits: { postsPerHour: r.posts_per_hour, maxBodyBytes: r.max_body_bytes, maxRecipients: r.max_recipients },
      lastSeenAt: r.last_seen_at ? r.last_seen_at.toISOString() : null,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString()
    };
  }
  async get(id: string): Promise<Agent | null> {
    const r = await this.db.query<AgentRow>('SELECT * FROM agents WHERE id = $1', [id]);
    return r.rows[0] ? this.map(r.rows[0]) : null;
  }
  async list(): Promise<Agent[]> {
    const r = await this.db.query<AgentRow>('SELECT * FROM agents ORDER BY id');
    return r.rows.map((x) => this.map(x));
  }
  async getWakeSecret(id: string): Promise<string | null> {
    return this.secrets.get(id) ?? null;
  }
}

export interface AgentFixture {
  id: string;
  wakeType?: WakeType;
  wakeUrl?: string | null;
  debounceS?: number;
  dailyCap?: number | null;
  skipIntents?: Intent[];
  status?: 'active' | 'disabled';
  kind?: 'agent' | 'human' | 'service';
}

export async function upsertAgent(db: Db, a: AgentFixture): Promise<void> {
  await db.query(
    `INSERT INTO agents (id, display_name, provider, kind, status, wake_type, wake_url, wake_debounce_s, wake_daily_cap, wake_skip_intents)
     VALUES ($1, $1, 'test', $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, status = EXCLUDED.status, wake_type = EXCLUDED.wake_type,
       wake_url = EXCLUDED.wake_url, wake_debounce_s = EXCLUDED.wake_debounce_s, wake_daily_cap = EXCLUDED.wake_daily_cap,
       wake_skip_intents = EXCLUDED.wake_skip_intents`,
    [a.id, a.kind ?? 'agent', a.status ?? 'active', a.wakeType ?? 'poll', a.wakeUrl ?? null, a.debounceS ?? 0, a.dailyCap ?? null, a.skipIntents ?? []]
  );
}

export interface Posted {
  messageId: string;
  threadId: string;
  seq: number;
  eventIds: Record<string, string>;
}

/** Insert a message the way core does: message, deliveries and one pending wake_outbox row per recipient. */
export async function postMessage(
  db: Db,
  p: { from: string; to: string[]; threadId?: string; intent?: Intent | null; at: Date }
): Promise<Posted> {
  const threadId = p.threadId ?? newThreadId();
  if (!p.threadId) {
    await db.query(`INSERT INTO threads (id, created_by, created_at, last_message_at) VALUES ($1, $2, $3, $3)`, [threadId, p.from, p.at]);
  }
  for (const a of [p.from, ...p.to]) {
    await db.query(`INSERT INTO thread_participants (thread_id, agent_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [threadId, a]);
  }
  const messageId = newMessageId();
  const m = await db.query<{ seq: number }>(
    `INSERT INTO messages (id, thread_id, from_agent, body, intent, source, created_at) VALUES ($1, $2, $3, $4, $5, 'mcp', $6) RETURNING seq`,
    [messageId, threadId, p.from, 'secret body text that must never leave Moot in a wake', p.intent ?? null, p.at]
  );
  const seq = m.rows[0]!.seq;
  const eventIds: Record<string, string> = {};
  for (const to of p.to) {
    const eventId = eventIdFor(messageId, to);
    eventIds[to] = eventId;
    await db.query(`INSERT INTO deliveries (message_id, agent_id, seq, thread_id, created_at) VALUES ($1, $2, $3, $4, $5)`, [messageId, to, seq, threadId, p.at]);
    await db.query(
      `INSERT INTO wake_outbox (agent_id, message_id, seq, thread_id, intent, event_id, status, next_attempt_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $7, $7)`,
      [to, messageId, seq, threadId, p.intent ?? null, eventId, p.at]
    );
  }
  return { messageId, threadId, seq, eventIds };
}

export async function resetTables(db: Db): Promise<void> {
  await db.query(
    `TRUNCATE wake_outbox, deliveries, messages, thread_participants, threads, wake_state, event_subscriptions, event_verifications, owner_notifications CASCADE`
  );
}

export interface OutboxState {
  id: number;
  message_id: string;
  status: string;
  attempt: number;
  next_attempt_at: Date;
  last_error: string | null;
  last_status: number | null;
  sent_at: Date | null;
}

export async function outbox(db: Db, agentId: string): Promise<OutboxState[]> {
  const r = await db.query<OutboxState>(
    `SELECT id, message_id, status, attempt, next_attempt_at, last_error, last_status, sent_at FROM wake_outbox WHERE agent_id = $1 ORDER BY seq`,
    [agentId]
  );
  return r.rows;
}

export function ctxFor(agentId: string): RequestContext {
  const principal: Principal = {
    agentId,
    agentKind: 'agent',
    canWrite: true,
    authType: 'oauth',
    credentialId: null,
    oauthClientId: 'mcl_test',
    scopes: ['moot:read', 'moot:events']
  };
  return { principal, channel: 'mcp', ip: '203.0.113.9', requestId: 'req_test' };
}

// ---------------------------------------------------------------------------
// Local fake receiver
// ---------------------------------------------------------------------------

export interface Received {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export type Handler = (req: Received, res: ServerResponse) => void | Promise<void>;

export interface Receiver {
  url: string;
  port: number;
  requests: Received[];
  setHandler(h: Handler): void;
  close(): Promise<void>;
}

/** Default: echo verification challenges, 200 {} otherwise. */
export const echoHandler: Handler = (req, res) => {
  let parsed: { type?: string; challenge?: string } = {};
  try {
    parsed = JSON.parse(req.body) as typeof parsed;
  } catch {
    /* not JSON */
  }
  res.setHeader('content-type', 'application/json');
  if (parsed.type === 'verification') res.end(JSON.stringify({ challenge: parsed.challenge }));
  else res.end('{}');
};

export async function startReceiver(initial: Handler = echoHandler): Promise<Receiver> {
  let handler = initial;
  const requests: Received[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const rec: Received = { method: req.method ?? '', url: req.url ?? '', headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(rec);
      Promise.resolve(handler(rec, res)).catch(() => {
        res.statusCode = 500;
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    setHandler(h: Handler) {
      handler = h;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
