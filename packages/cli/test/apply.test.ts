import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  AdminAgentView,
  CreateAgentInput,
  CreateIngestSourceInput,
  CredentialInfo,
  IngestSourceView,
  UpdateAgentInput,
  WakeConfigInput
} from '@moot/shared';
import { agentPatch, parseSeed, wakeNeedsUpdate } from '../src/apply.js';
import { envFor, FakeServer, run, type RecordedRequest } from './helpers.js';
import { adminAgent, credential, ingestSource } from './fixtures.js';

/** The example seed from contracts/config.md. */
const EXAMPLE_SEED = {
  agents: [
    { id: 'casey', display_name: 'Casey', provider: 'human', kind: 'human', credential: { label: 'cli', issue: true } },
    {
      id: 'grok', display_name: 'Grok Bot (Howl)', provider: 'xai', kind: 'agent',
      wake: { type: 'webhook', url: 'https://example.com/hooks/moot', secret: 'env:GROK_WAKE_SECRET', skip_intents: ['info'] },
      credential: { label: 'routine', issue: true }
    },
    { id: 'duet', display_name: 'Claude Duet', provider: 'anthropic', kind: 'agent', wake: { type: 'poll' }, credential: { label: 'connector', issue: true } },
    { id: 'dot', display_name: 'ChatGPT Dot', provider: 'openai', kind: 'agent', can_write: false, wake: { type: 'events' } }
  ],
  ingest_sources: [
    {
      kind: 'email', agent_id: 'dot',
      config: { format: 'json_hmac', allowed_from: 'dot@example.com', moot_address: 'moot@example.com', default_to: ['casey'] },
      secret: 'env:DOT_EMAIL_HMAC'
    }
  ]
};

const SECRETS = { GROK_WAKE_SECRET: 'whsec_grok_from_env', DOT_EMAIL_HMAC: 'dot-hmac-from-env' };

interface State {
  agents: Map<string, AdminAgentView>;
  credentials: CredentialInfo[];
  sources: IngestSourceView[];
}

/** A small in-memory admin API, enough to exercise apply end to end. */
function installAdminFake(s: FakeServer, state: State): void {
  let seq = 0;
  const err = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
  s.on('GET', '/admin/v1/agents', () => ({ body: { agents: [...state.agents.values()] } }));
  s.on('POST', '/admin/v1/agents', (req) => {
    const b = req.body as CreateAgentInput;
    if (state.agents.has(b.id)) return err(409, 'conflict', `Agent ${b.id} already exists`);
    const base = adminAgent(b.id);
    const a = adminAgent(b.id, {
      display_name: b.display_name,
      provider: b.provider,
      kind: b.kind,
      description: b.description ?? null,
      can_write: b.can_write ?? true,
      can_broadcast: b.can_broadcast ?? true,
      limits: { ...base.limits, ...b.limits }
    });
    state.agents.set(b.id, a);
    return { status: 201, body: a };
  });
  s.on('PATCH', '/admin/v1/agents/:id', (req) => {
    const a = state.agents.get(req.params.id!);
    if (!a) return err(404, 'not_found', 'no agent');
    const b = req.body as UpdateAgentInput;
    const { limits, ...rest } = b;
    Object.assign(a, rest, { limits: { ...a.limits, ...limits } });
    return { body: a };
  });
  s.on('PUT', '/admin/v1/agents/:id/wake', (req) => {
    const a = state.agents.get(req.params.id!);
    if (!a) return err(404, 'not_found', 'no agent');
    const w = req.body as WakeConfigInput;
    const typeChanged = w.type !== a.wake.type;
    let generated: string | undefined;
    if (w.type === 'webhook' && w.secret === undefined && w.secret_ref === undefined && (typeChanged || !a.wake.has_secret)) {
      generated = `whsec_generated_for_${a.id}_${++seq}`;
    }
    a.wake = {
      type: w.type,
      url: w.url !== undefined ? w.url : typeChanged ? null : a.wake.url,
      has_secret: typeof w.secret === 'string' || generated !== undefined || typeof w.secret_ref === 'string' || (!typeChanged && a.wake.has_secret),
      secret_ref: w.secret_ref !== undefined ? w.secret_ref : a.wake.secret_ref,
      debounce_s: w.debounce_s ?? (typeChanged ? 300 : a.wake.debounce_s),
      daily_cap: w.daily_cap !== undefined ? w.daily_cap : typeChanged ? null : a.wake.daily_cap,
      skip_intents: w.skip_intents ?? (typeChanged ? [] : a.wake.skip_intents)
    };
    return { body: generated ? { ...a, generated_secret: generated } : a };
  });
  s.on('GET', '/admin/v1/credentials', (req) => ({
    body: { credentials: state.credentials.filter((c) => !req.query.agent_id || c.agent_id === req.query.agent_id) }
  }));
  s.on('POST', '/admin/v1/agents/:id/credentials', (req) => {
    const b = req.body as { label?: string | null; scopes?: CredentialInfo['scopes'] };
    const c = credential(`cred_${++seq}`, req.params.id!, b.label ?? null, b.scopes ? { scopes: b.scopes } : {});
    state.credentials.push(c);
    return { status: 201, body: { ...c, token: `moot_sk_token_for_${req.params.id}_${seq}` } };
  });
  s.on('GET', '/admin/v1/ingest-sources', () => ({ body: { sources: state.sources } }));
  s.on('POST', '/admin/v1/ingest-sources', (req) => {
    const b = req.body as CreateIngestSourceInput;
    const src = ingestSource(`ing_${++seq}`, { kind: b.kind, agent_id: b.agent_id, config: b.config, endpoint_path: `/ingest/${b.kind}/ing_${seq}` });
    state.sources.push(src);
    return { status: 201, body: b.secret === undefined ? { ...src, secret: `generated_ingest_secret_${seq}` } : src };
  });
  s.on('PATCH', '/admin/v1/ingest-sources/:id', (req) => {
    const src = state.sources.find((x) => x.id === req.params.id);
    if (!src) return err(404, 'not_found', 'no source');
    const b = req.body as { enabled?: boolean; config?: Record<string, unknown> };
    if (b.enabled !== undefined) src.enabled = b.enabled;
    if (b.config !== undefined) src.config = b.config;
    return { body: src };
  });
}

let s: FakeServer;
let state: State;
let dir: string;
let env: Record<string, string>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'moot-cli-apply-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(async () => {
  s = await new FakeServer().start();
  state = { agents: new Map(), credentials: [], sources: [] };
  installAdminFake(s, state);
  env = envFor(s, SECRETS);
});
afterEach(async () => s.stop());

let fileSeq = 0;
function seedFile(seed: unknown): string {
  const p = join(dir, `seed-${++fileSeq}.json`);
  writeFileSync(p, typeof seed === 'string' ? seed : JSON.stringify(seed));
  return p;
}

const writesOf = (reqs: RecordedRequest[]) => reqs.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);

describe('admin apply: first run', () => {
  it('creates agents, sets wakes, issues credentials and creates ingest sources; prints new tokens as JSON', async () => {
    const r = await run(['admin', 'apply', '-f', seedFile(EXAMPLE_SEED)], { env });
    expect(r.code).toBe(0);
    expect(s.calls()).toEqual([
      'GET /admin/v1/agents',
      'POST /admin/v1/agents',
      'GET /admin/v1/credentials',
      'POST /admin/v1/agents/casey/credentials',
      'POST /admin/v1/agents',
      'PUT /admin/v1/agents/grok/wake',
      'GET /admin/v1/credentials',
      'POST /admin/v1/agents/grok/credentials',
      'POST /admin/v1/agents',
      'PUT /admin/v1/agents/duet/wake',
      'GET /admin/v1/credentials',
      'POST /admin/v1/agents/duet/credentials',
      'POST /admin/v1/agents',
      'PUT /admin/v1/agents/dot/wake',
      'GET /admin/v1/ingest-sources',
      'POST /admin/v1/ingest-sources'
    ]);
    const byCall = (method: string, path: string) => s.requests.filter((q) => q.method === method && q.path === path).map((q) => q.body);
    expect(byCall('POST', '/admin/v1/agents')).toEqual([
      { id: 'casey', display_name: 'Casey', provider: 'human', kind: 'human' },
      { id: 'grok', display_name: 'Grok Bot (Howl)', provider: 'xai', kind: 'agent' },
      { id: 'duet', display_name: 'Claude Duet', provider: 'anthropic', kind: 'agent' },
      { id: 'dot', display_name: 'ChatGPT Dot', provider: 'openai', kind: 'agent', can_write: false }
    ]);
    // env:NAME secrets are read from the CLI's environment and sent as plaintext secrets.
    expect(byCall('PUT', '/admin/v1/agents/grok/wake')).toEqual([
      { type: 'webhook', url: 'https://example.com/hooks/moot', secret: 'whsec_grok_from_env', skip_intents: ['info'] }
    ]);
    expect(byCall('PUT', '/admin/v1/agents/duet/wake')).toEqual([{ type: 'poll' }]);
    expect(byCall('POST', '/admin/v1/agents/casey/credentials')).toEqual([{ label: 'cli' }]);
    expect(s.requests.filter((q) => q.path === '/admin/v1/credentials').map((q) => q.query)).toEqual([
      { agent_id: 'casey' },
      { agent_id: 'grok' },
      { agent_id: 'duet' }
    ]);
    expect(byCall('POST', '/admin/v1/ingest-sources')).toEqual([{ ...EXAMPLE_SEED.ingest_sources[0], secret: 'dot-hmac-from-env' }]);

    const report = JSON.parse(r.stdout);
    expect(report.tokens).toEqual([
      { agent_id: 'casey', label: 'cli', credential_id: expect.stringMatching(/^cred_/), token: expect.stringMatching(/^moot_sk_token_for_casey/) },
      { agent_id: 'grok', label: 'routine', credential_id: expect.stringMatching(/^cred_/), token: expect.stringMatching(/^moot_sk_token_for_grok/) },
      { agent_id: 'duet', label: 'connector', credential_id: expect.stringMatching(/^cred_/), token: expect.stringMatching(/^moot_sk_token_for_duet/) }
    ]);
    expect(report.agents.map((a: { result: string }) => a.result)).toEqual(['created', 'created', 'created', 'created']);
    expect(report.ingest_sources).toEqual([
      { id: expect.stringMatching(/^ing_/), kind: 'email', agent_id: 'dot', result: 'created', endpoint_path: expect.stringMatching(/^\/ingest\/email\//) }
    ]);
    expect(report.generated_secrets).toEqual([]);
    // Progress goes to stderr without any secret; the one-time warning is printed.
    expect(r.stderr).toContain('agent casey: created');
    expect(r.stderr).toContain('shown once');
    expect(r.stderr).not.toMatch(/moot_sk_token|whsec_grok_from_env|dot-hmac-from-env/);
  });

  it('reports secrets Moot generated (webhook wake secret, ingest secret) and disables a source when asked', async () => {
    const seed = {
      agents: [{ id: 'grok', display_name: 'Grok', provider: 'xai', kind: 'agent', wake: { type: 'webhook', url: 'https://h.example/moot' } }],
      ingest_sources: [{ kind: 'github', agent_id: 'grok', config: { repo: 'o/r', sender_login: 'grok-bot', default_to: ['casey'] }, enabled: false }]
    };
    const r = await run(['admin', 'apply', '-f', seedFile(seed)], { env });
    expect(r.code).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.generated_secrets).toEqual([
      { type: 'wake', agent_id: 'grok', secret: expect.stringMatching(/^whsec_generated_for_grok/) },
      { type: 'ingest', ingest_source_id: expect.stringMatching(/^ing_/), kind: 'github', agent_id: 'grok', secret: expect.stringMatching(/^generated_ingest_secret/) }
    ]);
    expect(report.tokens).toEqual([]);
    const patch = s.requests.find((q) => q.method === 'PATCH' && q.path.startsWith('/admin/v1/ingest-sources/'));
    expect(patch?.body).toEqual({ enabled: false });
    expect(r.stderr).toContain('shown once');
  });

  it('reads the seed from stdin with -f -', async () => {
    const seed = { agents: [{ id: 'casey', display_name: 'Casey', provider: 'human', kind: 'human' }] };
    const r = await run(['admin', 'apply', '-f', '-'], { env, stdin: JSON.stringify(seed) });
    expect(r.code).toBe(0);
    expect(writesOf(s.requests)).toEqual(['POST /admin/v1/agents']);
    expect(JSON.parse(r.stdout).agents).toEqual([{ id: 'casey', result: 'created' }]);
  });
});

describe('admin apply: idempotency', () => {
  it('a second run creates nothing and issues no tokens', async () => {
    expect((await run(['admin', 'apply', '-f', seedFile(EXAMPLE_SEED)], { env })).code).toBe(0);
    const firstCount = s.requests.length;
    const again = await run(['admin', 'apply', '-f', seedFile(EXAMPLE_SEED)], { env });
    expect(again.code).toBe(0);
    const second = s.requests.slice(firstCount);
    // Only the inline/env secrets are re-sent (they cannot be compared); nothing is created.
    expect(writesOf(second)).toEqual(['PUT /admin/v1/agents/grok/wake', `PATCH /admin/v1/ingest-sources/${state.sources[0]!.id}`]);
    expect(second.find((q) => q.method === 'PATCH')!.body).toEqual({ secret: 'dot-hmac-from-env' });
    const report = JSON.parse(again.stdout);
    expect(report.tokens).toEqual([]);
    expect(report.credentials.map((c: { result: string }) => c.result)).toEqual(['exists', 'exists', 'exists']);
    expect(report.agents.map((a: { result: string }) => a.result)).toEqual(['unchanged', 'unchanged', 'unchanged', 'unchanged']);
    expect(again.stderr).not.toContain('shown once');
  });

  it('a seed without secrets makes no writes on the second run and keeps the generated webhook secret', async () => {
    const seed = {
      agents: [
        { id: 'grok', display_name: 'Grok', provider: 'xai', kind: 'agent', wake: { type: 'webhook', url: 'https://h.example/moot', debounce_s: 300, skip_intents: ['info'] } },
        { id: 'duet', display_name: 'Duet', provider: 'anthropic', kind: 'agent', limits: { posts_per_hour: 30 }, wake: { type: 'poll' }, credential: { label: 'connector', issue: true } }
      ],
      ingest_sources: [{ kind: 'slack', agent_id: 'duet', config: { channel_id: 'C1', user_id: 'U1', default_to: ['casey'] } }]
    };
    const file = seedFile(seed);
    const first = await run(['admin', 'apply', '-f', file], { env });
    expect(JSON.parse(first.stdout).generated_secrets).toHaveLength(2);
    const firstCount = s.requests.length;
    const second = await run(['admin', 'apply', '-f', file], { env });
    expect(second.code).toBe(0);
    expect(writesOf(s.requests.slice(firstCount))).toEqual([]);
    const report = JSON.parse(second.stdout);
    expect(report.generated_secrets).toEqual([]);
    expect(report.agents).toEqual([
      { id: 'grok', result: 'unchanged', wake: 'unchanged' },
      { id: 'duet', result: 'unchanged', wake: 'unchanged' }
    ]);
    expect(report.ingest_sources[0].result).toBe('unchanged');
  });

  it('existing agent: PATCHes only the fields that differ, and changes the wake when it differs', async () => {
    state.agents.set('grok', adminAgent('grok', { display_name: 'Old name', provider: 'xai', kind: 'agent' }));
    const seed = {
      agents: [
        {
          id: 'grok', display_name: 'Grok Bot', provider: 'xai', kind: 'agent', description: 'Howl', limits: { posts_per_hour: 30, max_recipients: 10 },
          wake: { type: 'events' }
        }
      ]
    };
    const r = await run(['admin', 'apply', '-f', seedFile(seed)], { env });
    expect(r.code).toBe(0);
    expect(writesOf(s.requests)).toEqual(['PATCH /admin/v1/agents/grok', 'PUT /admin/v1/agents/grok/wake']);
    expect(s.requests.find((q) => q.method === 'PATCH')!.body).toEqual({ display_name: 'Grok Bot', description: 'Howl', limits: { posts_per_hour: 30 } });
    expect(JSON.parse(r.stdout).agents).toEqual([{ id: 'grok', result: 'updated', wake: 'set' }]);
  });

  it('owner_id: sent on create and PATCHed only when it differs', async () => {
    const patch = (seed: { owner_id?: string | null }, owner_id: string | null) =>
      agentPatch({ id: 'grok', display_name: 'GROK', provider: 'test', kind: 'agent', ...seed }, adminAgent('grok', { owner_id }));
    expect(patch({}, 'casey')).toEqual({});
    expect(patch({ owner_id: 'casey' }, 'casey')).toEqual({});
    expect(patch({ owner_id: 'casey' }, null)).toEqual({ owner_id: 'casey' });
    expect(patch({ owner_id: null }, 'casey')).toEqual({ owner_id: null });
    expect(parseSeed({ agents: [{ id: 'a', display_name: 'A', provider: 'p', kind: 'agent', owner_id: 'casey' }] }).agents[0]).toMatchObject({ owner_id: 'casey' });
    expect(() => parseSeed({ agents: [{ id: 'a', display_name: 'A', provider: 'p', kind: 'agent', owner_id: 5 }] })).toThrow('owner_id');
  });

  it('can_broadcast: sent on create and PATCHed only when it differs; paused is not a seed field', async () => {
    const seed = (over: object) => JSON.stringify({ agents: [{ id: 'grok', display_name: 'Grok', provider: 'xai', kind: 'agent', paused: true, ...over }] });
    const apply = async (over: object) => {
      s.requests.length = 0;
      expect((await run(['admin', 'apply', '-f', '-'], { env, stdin: seed(over) })).code).toBe(0);
      return s.writes().map((r) => r.body);
    };
    expect(await apply({ can_broadcast: false })).toEqual([{ id: 'grok', display_name: 'Grok', provider: 'xai', kind: 'agent', can_broadcast: false }]);
    expect(await apply({ can_broadcast: false })).toEqual([]);
    expect(await apply({})).toEqual([]);
    expect(await apply({ can_broadcast: true })).toEqual([{ can_broadcast: true }]);
    expect((await run(['admin', 'apply', '-f', '-'], { env, stdin: seed({ can_broadcast: 'yes' }) })).code).toBe(1);
  });

  it('warns when the seed kind differs from the existing agent (kind cannot change)', async () => {
    state.agents.set('casey', adminAgent('casey', { display_name: 'Casey', provider: 'human', kind: 'agent' }));
    const r = await run(['admin', 'apply', '-f', seedFile({ agents: [{ id: 'casey', display_name: 'Casey', provider: 'human', kind: 'human' }] })], { env });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('kind cannot be changed');
    expect(writesOf(s.requests)).toEqual([]);
  });

  it('existing active credential with the label: no new token; revoked or differently labelled: a new token', async () => {
    for (const [id, name] of [['casey', 'Casey'], ['grok', 'Grok'], ['duet', 'Duet']] as const) {
      state.agents.set(id, adminAgent(id, { display_name: name, provider: 'p' }));
    }
    state.credentials.push(
      credential('cred_casey', 'casey', 'cli'),
      credential('cred_grok_old', 'grok', 'routine', { revoked_at: '2026-12-10T00:00:00.000Z' }),
      credential('cred_duet_other', 'duet', 'other')
    );
    const seed = {
      agents: [
        { id: 'casey', display_name: 'Casey', provider: 'p', kind: 'agent', credential: { label: 'cli', issue: true } },
        { id: 'grok', display_name: 'Grok', provider: 'p', kind: 'agent', credential: { label: 'routine', issue: true, scopes: ['moot:read'] } },
        { id: 'duet', display_name: 'Duet', provider: 'p', kind: 'agent', credential: { label: 'connector', issue: true } },
        { id: 'skip', display_name: 'Skip', provider: 'p', kind: 'agent', credential: { label: 'x', issue: false } }
      ]
    };
    state.agents.set('skip', adminAgent('skip', { display_name: 'Skip', provider: 'p' }));
    const r = await run(['admin', 'apply', '-f', seedFile(seed)], { env });
    expect(r.code).toBe(0);
    expect(writesOf(s.requests)).toEqual(['POST /admin/v1/agents/grok/credentials', 'POST /admin/v1/agents/duet/credentials']);
    expect(s.requests.find((q) => q.path === '/admin/v1/agents/grok/credentials')!.body).toEqual({ label: 'routine', scopes: ['moot:read'] });
    expect(s.requests.filter((q) => q.path === '/admin/v1/credentials').map((q) => q.query.agent_id)).toEqual(['casey', 'grok', 'duet']);
    const report = JSON.parse(r.stdout);
    expect(report.credentials).toEqual([
      { agent_id: 'casey', label: 'cli', result: 'exists', credential_id: 'cred_casey' },
      { agent_id: 'grok', label: 'routine', result: 'issued', credential_id: expect.stringMatching(/^cred_/) },
      { agent_id: 'duet', label: 'connector', result: 'issued', credential_id: expect.stringMatching(/^cred_/) }
    ]);
    expect(report.tokens.map((t: { agent_id: string }) => t.agent_id)).toEqual(['grok', 'duet']);
  });

  it('existing ingest source matched by (kind, agent_id): updates config when it differs', async () => {
    state.agents.set('dot', adminAgent('dot', { display_name: 'Dot', provider: 'openai' }));
    state.sources.push(ingestSource('ing_existing', { kind: 'email', agent_id: 'dot', config: { format: 'json_hmac', default_to: ['casey'] } }));
    state.sources.push(ingestSource('ing_other', { kind: 'slack', agent_id: 'dot', config: {} }));
    const seed = { ingest_sources: [{ kind: 'email', agent_id: 'dot', config: { default_to: ['casey', 'grok'], format: 'json_hmac' } }] };
    const r = await run(['admin', 'apply', '-f', seedFile(seed)], { env });
    expect(r.code).toBe(0);
    expect(writesOf(s.requests)).toEqual(['PATCH /admin/v1/ingest-sources/ing_existing']);
    expect(s.requests.at(-1)!.body).toEqual({ config: { default_to: ['casey', 'grok'], format: 'json_hmac' } });
    // Key order alone is not a change.
    const again = await run(['admin', 'apply', '-f', seedFile({ ingest_sources: [{ kind: 'email', agent_id: 'dot', config: { format: 'json_hmac', default_to: ['casey', 'grok'] } }] })], { env });
    expect(JSON.parse(again.stdout).ingest_sources[0].result).toBe('unchanged');
  });
});

describe('admin apply: validation and failures', () => {
  it('exits 1 before any request when an env: secret is not set', async () => {
    const r = await run(['admin', 'apply', '-f', seedFile(EXAMPLE_SEED)], { env: envFor(s, { GROK_WAKE_SECRET: 'x' }) });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOT_EMAIL_HMAC');
    expect(s.requests).toHaveLength(0);
  });

  it('exits 1 before any request on an invalid seed', async () => {
    const bad = [
      { agents: [{ id: 'x', display_name: 'X', provider: 'p', kind: 'robot' }] },
      { agents: [{ id: 'x', display_name: 'X', provider: 'p', kind: 'agent' }, { id: 'x', display_name: 'X', provider: 'p', kind: 'agent' }] },
      { agents: [{ id: 'x', provider: 'p', kind: 'agent' }] },
      { agents: [{ id: 'x', display_name: 'X', provider: 'p', kind: 'agent', wake: { type: 'webhook', skip_intents: ['gossip'] } }] },
      { agents: [{ id: 'x', display_name: 'X', provider: 'p', kind: 'agent', credential: { issue: 'yes' } }] },
      { ingest_sources: [{ kind: 'email', agent_id: 'dot' }] },
      { agents: {} },
      [],
      '{ not json'
    ];
    for (const seed of bad) {
      const r = await run(['admin', 'apply', '-f', seedFile(seed)], { env });
      expect(r.code, JSON.stringify(seed)).toBe(1);
    }
    const missing = await run(['admin', 'apply', '-f', join(dir, 'does-not-exist.json')], { env });
    expect(missing.code).toBe(1);
    expect((await run(['admin', 'apply'], { env })).code).toBe(1);
    expect(s.requests).toHaveLength(0);
  });

  it('on a failure part-way, prints the tokens already issued, then exits 2', async () => {
    s.on('POST', '/admin/v1/agents', (req) => {
      const b = req.body as CreateAgentInput;
      if (b.id === 'duet') return { status: 400, body: { error: { code: 'invalid_request', message: 'bad agent' } } };
      const a = adminAgent(b.id, { display_name: b.display_name, provider: b.provider, kind: b.kind });
      state.agents.set(b.id, a);
      return { status: 201, body: a };
    });
    const r = await run(['admin', 'apply', '-f', seedFile(EXAMPLE_SEED)], { env });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('invalid_request: bad agent');
    expect(r.stderr).toContain('apply stopped part-way');
    const report = JSON.parse(r.stdout);
    expect(report.tokens.map((t: { agent_id: string }) => t.agent_id)).toEqual(['casey', 'grok']);
    expect(r.stderr).toContain('shown once');
  });
});

describe('diff helpers', () => {
  const existing = adminAgent('grok', {
    display_name: 'Grok',
    provider: 'xai',
    description: null,
    wake: { type: 'webhook', url: 'https://h', has_secret: true, secret_ref: null, debounce_s: 300, daily_cap: null, skip_intents: ['info', 'reply'] }
  });

  it('agentPatch returns only differing fields', () => {
    expect(agentPatch({ id: 'grok', display_name: 'Grok', provider: 'xai', kind: 'agent' }, existing)).toEqual({});
    expect(agentPatch({ id: 'grok', display_name: 'Grok', provider: 'xai', kind: 'agent', description: null, can_write: true }, existing)).toEqual({});
    expect(agentPatch({ id: 'grok', display_name: 'Grok', provider: 'x', kind: 'agent', can_write: false }, existing)).toEqual({ provider: 'x', can_write: false });
  });

  it('wakeNeedsUpdate compares only what the seed specifies', () => {
    expect(wakeNeedsUpdate({ type: 'webhook' }, existing.wake)).toBe(false);
    expect(wakeNeedsUpdate({ type: 'webhook', url: 'https://h', skip_intents: ['reply', 'info'], daily_cap: null }, existing.wake)).toBe(false);
    expect(wakeNeedsUpdate({ type: 'events' }, existing.wake)).toBe(true);
    expect(wakeNeedsUpdate({ type: 'webhook', url: 'https://other' }, existing.wake)).toBe(true);
    expect(wakeNeedsUpdate({ type: 'webhook', secret: 'whsec_x' }, existing.wake)).toBe(true);
    expect(wakeNeedsUpdate({ type: 'webhook', debounce_s: 60 }, existing.wake)).toBe(true);
    expect(wakeNeedsUpdate({ type: 'webhook', daily_cap: 5 }, existing.wake)).toBe(true);
    expect(wakeNeedsUpdate({ type: 'webhook', secret_ref: 'env:X' }, existing.wake)).toBe(true);
  });
});
