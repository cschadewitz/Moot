import { createHash, randomBytes } from 'node:crypto';
import { expect } from 'vitest';
import { createDb, createTestDb, type TestDb } from '@moot/db';
import { defaultSettings, silentLogger, testConfig, type Agent, type AgentDirectory, type AuditEntry, type Db, type MootConfig, type MootSettings } from '@moot/shared';
import { createOAuth, type OAuthModule } from '../src/index.js';

/** Tiny AgentDirectory over the shared agents table (tests only; core owns the real one). */
export function dbAgentDirectory(db: Db): AgentDirectory & { touched: string[]; touchLastSeen(id: string, at: Date): Promise<void> } {
  interface Row {
    id: string;
    display_name: string;
    provider: string;
    kind: Agent['kind'];
    description: string | null;
    can_write: boolean;
    status: Agent['status'];
    wake_type: Agent['wake']['type'];
    wake_url: string | null;
    wake_secret_ref: string | null;
    wake_secret_ciphertext: string | null;
    wake_debounce_s: number;
    wake_daily_cap: number | null;
    wake_skip_intents: Agent['wake']['skipIntents'];
    posts_per_hour: number;
    max_body_bytes: number;
    max_recipients: number;
    last_seen_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }
  const map = (r: Row): Agent => ({
    id: r.id,
    displayName: r.display_name,
    provider: r.provider,
    kind: r.kind,
    description: r.description,
    canWrite: r.can_write,
    status: r.status,
    wake: {
      type: r.wake_type,
      url: r.wake_url,
      hasSecret: !!(r.wake_secret_ref || r.wake_secret_ciphertext),
      secretRef: r.wake_secret_ref,
      debounceSeconds: r.wake_debounce_s,
      dailyCap: r.wake_daily_cap,
      skipIntents: r.wake_skip_intents
    },
    limits: { postsPerHour: r.posts_per_hour, maxBodyBytes: r.max_body_bytes, maxRecipients: r.max_recipients },
    lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString()
  });
  const touched: string[] = [];
  return {
    touched,
    async get(id) {
      const r = await db.query<Row>('SELECT * FROM agents WHERE id = $1', [id]);
      return r.rows[0] ? map(r.rows[0]) : null;
    },
    async list(opts) {
      const r = await db.query<Row>(
        opts?.includeDisabled ? 'SELECT * FROM agents ORDER BY id' : `SELECT * FROM agents WHERE status = 'active' ORDER BY id`
      );
      return r.rows.map(map);
    },
    async getWakeSecret() {
      return null;
    },
    async touchLastSeen(id) {
      touched.push(id);
    }
  };
}

export async function seedAgents(db: Db): Promise<void> {
  await db.query(
    `INSERT INTO agents (id, display_name, provider, kind, can_write, status) VALUES
      ('duet', 'Claude Duet', 'anthropic', 'agent', true, 'active'),
      ('dot', 'ChatGPT Dot', 'openai', 'agent', false, 'active'),
      ('orrery', 'Orrery', 'local', 'service', true, 'active'),
      ('casey', 'Casey', 'human', 'human', true, 'active'),
      ('ghost', 'Ghost', 'x', 'agent', true, 'disabled')`
  );
}

export interface Harness {
  t: TestDb;
  oauth: OAuthModule;
  app: OAuthModule['routes'];
  config: MootConfig;
  clock: { now: Date };
  /** Overrides of the default settings; change it at any time. */
  settings: Partial<MootSettings>;
  audit: AuditEntry[];
  agents: ReturnType<typeof dbAgentDirectory>;
  fetchCalls: string[];
  setFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void;
}

/**
 * opts.poolMax: run the OAuth module and the agent directory on their own pool of that many connections
 * (sharing it, as in the server), which gives up after 3 s instead of waiting for a free connection.
 */
export async function setup(overrides: Partial<MootConfig> = {}, opts: { poolMax?: number } = {}): Promise<Harness> {
  const t = await createTestDb('moot_oauth');
  await seedAgents(t.db);
  let db = t.db;
  if (opts.poolMax !== undefined) {
    const own = createDb(t.url, { max: opts.poolMax, pool: { connectionTimeoutMillis: 3000 } });
    const drop = t.drop.bind(t);
    t.drop = async () => {
      await own.close();
      await drop();
    };
    db = own;
  }
  const clock = { now: new Date('2026-12-15T12:00:00.000Z') };
  const audit: AuditEntry[] = [];
  const config = testConfig({ trustProxy: 1, ...overrides });
  const agents = dbAgentDirectory(db);
  const settings: Partial<MootSettings> = {};
  const fetchCalls: string[] = [];
  let handler: (url: string, init?: RequestInit) => Response | Promise<Response> = () => new Response('no handler', { status: 599 });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push(url);
    return handler(url, init);
  }) as typeof fetch;
  const oauth = createOAuth({
    db,
    config,
    logger: silentLogger,
    audit: { record: async (e) => void audit.push(e) },
    agents,
    settings: { get: async () => ({ ...defaultSettings(config), ...settings }) },
    clock: () => clock.now,
    fetchImpl
  });
  return {
    t,
    oauth,
    app: oauth.routes,
    config,
    clock,
    settings,
    audit,
    agents,
    fetchCalls,
    setFetch(h) {
      handler = h;
    }
  };
}

export function advance(h: Harness, seconds: number): void {
  h.clock.now = new Date(h.clock.now.getTime() + seconds * 1000);
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export const REDIRECT = 'https://chatgpt.example/connector_platform_oauth_redirect';
export const DEFAULT_IP = '198.51.100.7';

export function form(fields: Record<string, string>): { method: 'POST'; headers: Record<string, string>; body: string } {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': DEFAULT_IP },
    body: new URLSearchParams(fields).toString()
  };
}

export async function register(h: Harness, body: Record<string, unknown> = {}, ip = DEFAULT_IP): Promise<Response> {
  return h.app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'ChatGPT', ...body })
  });
}

export async function registerClient(h: Harness, body: Record<string, unknown> = {}): Promise<{ client_id: string; client_secret?: string }> {
  const res = await register(h, body);
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string; client_secret?: string };
}

export function authzParams(clientId: string, challenge: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    ...extra
  };
}

export function getAuthorize(h: Harness, params: Record<string, string>, cookie?: string, ip = DEFAULT_IP): Promise<Response> {
  const headers: Record<string, string> = { 'x-forwarded-for': ip };
  if (cookie) headers.cookie = cookie;
  return Promise.resolve(h.app.request(`/oauth/authorize?${new URLSearchParams(params).toString()}`, { headers }));
}

export function postAuthorize(h: Harness, fields: Record<string, string>, cookie?: string, ip = DEFAULT_IP): Promise<Response> {
  const init = form(fields);
  init.headers['x-forwarded-for'] = ip;
  if (cookie) init.headers.cookie = cookie;
  return Promise.resolve(h.app.request('/oauth/authorize', init));
}

/** Cookie header value ("name=value") from a response's Set-Cookie for one cookie name. */
export function cookieFrom(res: Response, name: string): string | null {
  for (const sc of res.headers.getSetCookie()) {
    const first = sc.split(';')[0]!;
    if (first.startsWith(`${name}=`) && first.length > name.length + 1) return first;
  }
  return null;
}

/** Sign in with the owner secret; returns the session cookie. */
export async function login(h: Harness, params: Record<string, string>): Promise<string> {
  const res = await postAuthorize(h, { ...params, action: 'login', password: h.config.ownerSecret! });
  expect(res.status).toBe(303);
  const cookie = cookieFrom(res, 'moot_owner');
  expect(cookie).toBeTruthy();
  return cookie!;
}

export function csrfFrom(html: string): string {
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error('no csrf field');
  return m[1]!;
}

/** Full browser leg: consent page -> approve (optionally with an agent) -> returns the redirect URL. */
export async function approve(h: Harness, params: Record<string, string>, cookie: string, agentId?: string): Promise<URL> {
  const page = await getAuthorize(h, params, cookie);
  expect(page.status).toBe(200);
  const csrf = csrfFrom(await page.text());
  const res = await postAuthorize(h, { ...params, action: 'approve', csrf, ...(agentId ? { agent_id: agentId } : {}) }, cookie);
  expect(res.status).toBe(302);
  return new URL(res.headers.get('location')!);
}

export async function tokenRequest(h: Harness, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  const init = form(fields);
  Object.assign(init.headers, headers);
  return h.app.request('/oauth/token', init);
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** Register (or reuse) a client, sign in, approve as agentId, exchange the code. */
export async function fullGrant(
  h: Harness,
  opts: { clientId?: string; agentId?: string; scope?: string } = {}
): Promise<{ clientId: string; tokens: TokenResponse; verifier: string }> {
  const clientId = opts.clientId ?? (await registerClient(h)).client_id;
  const { verifier, challenge } = pkce();
  const params = authzParams(clientId, challenge, opts.scope ? { scope: opts.scope } : {});
  const cookie = await login(h, params);
  const loc = await approve(h, params, cookie, opts.agentId);
  const code = loc.searchParams.get('code');
  expect(code).toMatch(/^moot_ac_/);
  const res = await tokenRequest(h, { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
  expect(res.status).toBe(200);
  return { clientId, tokens: (await res.json()) as TokenResponse, verifier };
}
