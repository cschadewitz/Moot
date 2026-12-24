import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_TOKEN, envFor, FakeServer, run, TOKEN } from './helpers.js';
import { adminAgent, credential, ingestSource, message, thread } from './fixtures.js';

let s: FakeServer;
let env: Record<string, string>;

beforeEach(async () => {
  s = await new FakeServer().start();
  env = envFor(s);
});
afterEach(async () => s.stop());

const last = () => s.requests[s.requests.length - 1]!;

describe('admin agents', () => {
  it('list: GET /admin/v1/agents with the admin bearer', async () => {
    s.on('GET', '/admin/v1/agents', { body: { agents: [adminAgent('grok', { owner_id: 'casey' }), adminAgent('dot', { status: 'disabled', can_write: false })] } });
    const r = await run(['admin', 'agents', 'list'], { env });
    expect(r.code).toBe(0);
    expect(last().headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
    expect(r.stdout).toMatch(/grok\s+agent\s+casey\s+active\s+yes\s+poll/);
    expect(r.stdout).toMatch(/dot\s+agent\s+-\s+disabled\s+no/);
    const json = await run(['admin', 'agents', 'list', '--json'], { env });
    expect(JSON.parse(json.stdout).agents).toHaveLength(2);
  });

  it('show: GET /admin/v1/agents/:id (path segment encoded)', async () => {
    s.on('GET', '/admin/v1/agents/grok', { body: adminAgent('grok') });
    const r = await run(['admin', 'agents', 'show', 'grok'], { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/id:\s+grok/);
    expect(r.stdout).toMatch(/wake:\s+poll/);
    await run(['admin', 'agents', 'show', 'a/b?c'], { env });
    expect(last().path).toBe('/admin/v1/agents/a%2Fb%3Fc');
  });

  it('create: POST /admin/v1/agents with mapped fields', async () => {
    s.on('POST', '/admin/v1/agents', { status: 201, body: adminAgent('dot') });
    const r = await run(
      ['admin', 'agents', 'create', 'dot', '--name', 'ChatGPT Dot', '--provider', 'openai', '--description', 'Dot', '--read-only', '--posts-per-hour', '5', '--max-recipients', '3'],
      { env }
    );
    expect(r.code).toBe(0);
    expect(last().method).toBe('POST');
    expect(last().body).toEqual({
      id: 'dot',
      display_name: 'ChatGPT Dot',
      provider: 'openai',
      kind: 'agent',
      description: 'Dot',
      can_write: false,
      limits: { posts_per_hour: 5, max_recipients: 3 }
    });
    await run(['admin', 'agents', 'create', '--name', 'Bot', '--provider', 'xai'], { env });
    expect(last().body).toEqual({ display_name: 'Bot', provider: 'xai', kind: 'agent' });
    await run(['admin', 'agents', 'create', 'casey', '--name', 'Casey', '--provider', 'human', '--kind', 'human'], { env });
    expect(last().body).toEqual({ id: 'casey', display_name: 'Casey', provider: 'human', kind: 'human' });
  });

  it('create: exits 1 on missing required options or a bad kind', async () => {
    expect((await run(['admin', 'agents', 'create', 'x', '--provider', 'p'], { env })).code).toBe(1);
    expect((await run(['admin', 'agents', 'create', 'x', '--name', 'X', '--provider', 'p', '--kind', 'robot'], { env })).code).toBe(1);
    expect(s.requests).toHaveLength(0);
  });

  it('update / disable / enable: PATCH /admin/v1/agents/:id', async () => {
    s.on('PATCH', '/admin/v1/agents/grok', { body: adminAgent('grok') });
    await run(['admin', 'agents', 'update', 'grok', '--name', 'Grok', '--description', '', '--can-write', '--max-body-bytes', '2048'], { env });
    expect(last().method).toBe('PATCH');
    expect(last().body).toEqual({ display_name: 'Grok', description: null, can_write: true, limits: { max_body_bytes: 2048 } });
    await run(['admin', 'agents', 'disable', 'grok'], { env });
    expect(last().body).toEqual({ status: 'disabled' });
    await run(['admin', 'agents', 'enable', 'grok'], { env });
    expect(last().body).toEqual({ status: 'active' });
    expect(s.calls()).toEqual(['PATCH /admin/v1/agents/grok', 'PATCH /admin/v1/agents/grok', 'PATCH /admin/v1/agents/grok']);
  });

  it('pause / resume and the broadcast switch', async () => {
    s.on('PATCH', '/admin/v1/agents/grok', { body: adminAgent('grok', { paused_at: '2026-12-15T10:00:00.000Z', can_broadcast: false }) });
    s.on('POST', '/admin/v1/agents', { status: 201, body: adminAgent('dot') });
    const paused = await run(['admin', 'agents', 'pause', 'grok'], { env });
    expect(last().body).toEqual({ paused: true });
    expect(paused.stdout).toMatch(/paused_at:\s+2026-12-15T10:00:00.000Z/);
    expect(paused.stdout).toMatch(/can_broadcast:\s+no/);
    await run(['admin', 'agents', 'resume', 'grok'], { env });
    expect(last().body).toEqual({ paused: false });
    await run(['admin', 'agents', 'update', 'grok', '--no-broadcast'], { env });
    expect(last().body).toEqual({ can_broadcast: false });
    await run(['admin', 'agents', 'update', 'grok', '--broadcast'], { env });
    expect(last().body).toEqual({ can_broadcast: true });
    await run(['admin', 'agents', 'create', 'dot', '--name', 'Dot', '--provider', 'openai', '--no-broadcast'], { env });
    expect(last().body).toEqual({ id: 'dot', display_name: 'Dot', provider: 'openai', kind: 'agent', can_broadcast: false });
  });

  it('--owner names the human, and "" means none', async () => {
    s.on('PATCH', '/admin/v1/agents/grok', { body: adminAgent('grok', { owner_id: 'casey' }) });
    s.on('POST', '/admin/v1/agents', { status: 201, body: adminAgent('dot') });
    expect((await run(['admin', 'agents', 'update', 'grok', '--owner', 'casey'], { env })).stdout).toMatch(/owner_id:\s+casey/);
    expect(last().body).toEqual({ owner_id: 'casey' });
    await run(['admin', 'agents', 'update', 'grok', '--owner', ''], { env });
    expect(last().body).toEqual({ owner_id: null });
    await run(['admin', 'agents', 'create', 'dot', '--name', 'Dot', '--provider', 'openai', '--owner', 'casey'], { env });
    expect(last().body).toMatchObject({ id: 'dot', owner_id: 'casey' });
  });

  it('list shows a paused agent as paused, and a disabled one as disabled', async () => {
    const paused_at = '2026-12-15T10:00:00.000Z';
    s.on('GET', '/admin/v1/agents', { body: { agents: [adminAgent('grok', { paused_at }), adminAgent('dot', { paused_at, status: 'disabled' })] } });
    const r = await run(['admin', 'agents', 'list'], { env });
    expect(r.stdout).toMatch(/grok\s+agent\s+-\s+paused/);
    expect(r.stdout).toMatch(/dot\s+agent\s+-\s+disabled/);
  });

  it('update: exits 1 with nothing to change or conflicting flags', async () => {
    expect((await run(['admin', 'agents', 'update', 'grok'], { env })).code).toBe(1);
    expect((await run(['admin', 'agents', 'update', 'grok', '--can-write', '--read-only'], { env })).code).toBe(1);
    expect(s.requests).toHaveLength(0);
  });

  it('a participant token alone is not enough for admin commands', async () => {
    const r = await run(['admin', 'agents', 'list'], { env: { MOOT_URL: s.url, MOOT_TOKEN: TOKEN } });
    expect(r.code).toBe(1);
    expect(s.requests).toHaveLength(0);
  });
});

describe('admin wake set', () => {
  it('PUTs the wake config; --url is the wake URL and the secret comes from --secret-env', async () => {
    s.on('PUT', '/admin/v1/agents/grok/wake', { body: adminAgent('grok', { wake: { type: 'webhook', url: 'https://hooks.example/moot', has_secret: true, secret_ref: null, debounce_s: 60, daily_cap: null, skip_intents: ['info'] } }) });
    const r = await run(
      ['admin', 'wake', 'set', 'grok', '--type', 'webhook', '--url', 'https://hooks.example/moot', '--secret-env', 'GROK_SECRET', '--debounce', '60', '--daily-cap', 'none', '--skip-intents', 'info'],
      { env: { ...env, GROK_SECRET: 'whsec_from_env' } }
    );
    expect(r.code).toBe(0);
    expect(last().method).toBe('PUT');
    expect(last().path).toBe('/admin/v1/agents/grok/wake');
    expect(last().body).toEqual({
      type: 'webhook',
      url: 'https://hooks.example/moot',
      secret: 'whsec_from_env',
      debounce_s: 60,
      daily_cap: null,
      skip_intents: ['info']
    });
    expect(r.stdout).toContain('https://hooks.example/moot');
    expect(r.stdout).not.toContain('whsec_from_env');
  });

  it('reads the secret from stdin, strips the trailing newline', async () => {
    s.on('PUT', '/admin/v1/agents/duet/wake', { body: adminAgent('duet') });
    const r = await run(['admin', 'wake', 'set', 'duet', '--type', 'claude_fire', '--url', 'https://api.anthropic.com/v1/claude_code/routines/r1/fire', '--secret-stdin', '--daily-cap', '6'], {
      env,
      stdin: 'routine-token\n'
    });
    expect(r.code).toBe(0);
    expect(last().body).toEqual({ type: 'claude_fire', url: 'https://api.anthropic.com/v1/claude_code/routines/r1/fire', secret: 'routine-token', daily_cap: 6 });
  });

  it('passes --secret-ref through and --skip-intents none as an empty list', async () => {
    s.on('PUT', '/admin/v1/agents/grok/wake', { body: adminAgent('grok') });
    await run(['admin', 'wake', 'set', 'grok', '--type', 'webhook', '--url', 'https://h.example', '--secret-ref', 'env:MOOT_WAKE_SECRET_GROK', '--skip-intents', 'none'], { env });
    expect(last().body).toEqual({ type: 'webhook', url: 'https://h.example', secret_ref: 'env:MOOT_WAKE_SECRET_GROK', skip_intents: [] });
  });

  it('takes the Moot URL from a flag before the subcommand', async () => {
    s.on('PUT', '/admin/v1/agents/dot/wake', { body: adminAgent('dot') });
    const r = await run(['--url', s.url, 'admin', 'wake', 'set', 'dot', '--type', 'events'], { env: { MOOT_ADMIN_TOKEN: ADMIN_TOKEN } });
    expect(r.code).toBe(0);
    expect(last().body).toEqual({ type: 'events' });
  });

  it('prints a generated webhook secret once, with a warning on stderr', async () => {
    s.on('PUT', '/admin/v1/agents/grok/wake', { body: { ...adminAgent('grok'), generated_secret: 'whsec_generated_123' } });
    const r = await run(['admin', 'wake', 'set', 'grok', '--type', 'webhook', '--url', 'https://h.example'], { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('generated wake secret: whsec_generated_123');
    expect(r.stderr).toContain('shown once');
    const json = await run(['admin', 'wake', 'set', 'grok', '--type', 'webhook', '--url', 'https://h.example', '--json'], { env });
    expect(JSON.parse(json.stdout).generated_secret).toBe('whsec_generated_123');
  });

  it('exits 1 on conflicting secret options, an unset env var, a bad ref or a bad type', async () => {
    expect((await run(['admin', 'wake', 'set', 'g', '--type', 'webhook', '--secret-stdin', '--secret-env', 'X'], { env, stdin: 's' })).code).toBe(1);
    expect((await run(['admin', 'wake', 'set', 'g', '--type', 'webhook', '--secret-env', 'X', '--secret-ref', 'env:Y'], { env })).code).toBe(1);
    const unset = await run(['admin', 'wake', 'set', 'g', '--type', 'webhook', '--secret-env', 'NOT_SET_ANYWHERE'], { env });
    expect(unset.code).toBe(1);
    expect(unset.stderr).toContain('NOT_SET_ANYWHERE');
    expect((await run(['admin', 'wake', 'set', 'g', '--type', 'webhook', '--secret-ref', 'MOOT_X'], { env })).code).toBe(1);
    expect((await run(['admin', 'wake', 'set', 'g', '--type', 'carrier_pigeon'], { env })).code).toBe(1);
    expect((await run(['admin', 'wake', 'set', 'g'], { env })).code).toBe(1);
    expect((await run(['admin', 'wake', 'set', 'g', '--type', 'poll', '--skip-intents', 'gossip'], { env })).code).toBe(1);
    expect(s.requests).toHaveLength(0);
  });
});

describe('admin tokens', () => {
  const issued = { ...credential('cred_01JFFFFFFFFFFFFFFFFFFFFFFF', 'grok', 'routine'), token: 'moot_sk_issued_once_value' };

  it('issue: POST /admin/v1/agents/:id/credentials; prints the token once with a warning', async () => {
    s.on('POST', '/admin/v1/agents/grok/credentials', { status: 201, body: issued });
    const r = await run(['admin', 'tokens', 'issue', 'grok', '--label', 'routine', '--scopes', 'moot:read,moot:write', 'moot:events'], { env });
    expect(r.code).toBe(0);
    expect(last().body).toEqual({ label: 'routine', scopes: ['moot:read', 'moot:write', 'moot:events'] });
    expect(r.stdout.split('moot_sk_issued_once_value')).toHaveLength(2);
    expect(r.stderr).toContain('shown once');
    const json = await run(['admin', 'tokens', 'issue', 'grok', '--json'], { env });
    expect(last().body).toEqual({});
    expect(JSON.parse(json.stdout)).toEqual(issued);
    expect(json.stderr).toContain('shown once');
  });

  it('issue: exits 1 on an unknown scope', async () => {
    const r = await run(['admin', 'tokens', 'issue', 'grok', '--scopes', 'moot:admin'], { env });
    expect(r.code).toBe(1);
    expect(s.requests).toHaveLength(0);
  });

  it('list: GET /admin/v1/credentials with optional agent_id', async () => {
    s.on('GET', '/admin/v1/credentials', { body: { credentials: [credential('cred_1', 'grok', 'routine', { revoked_at: '2026-12-02T00:00:00.000Z' })] } });
    const r = await run(['admin', 'tokens', 'list', 'grok'], { env });
    expect(r.code).toBe(0);
    expect(last().query).toEqual({ agent_id: 'grok' });
    expect(r.stdout).toMatch(/cred_1\s+grok\s+routine\s+moot_sk_abcd/);
    await run(['admin', 'tokens', 'list'], { env });
    expect(last().query).toEqual({});
  });

  it('revoke: DELETE /admin/v1/credentials/:id', async () => {
    s.on('DELETE', '/admin/v1/credentials/cred_1', { body: credential('cred_1', 'grok', 'routine', { revoked_at: '2026-12-15T00:00:00.000Z' }) });
    const r = await run(['admin', 'tokens', 'revoke', 'cred_1'], { env });
    expect(r.code).toBe(0);
    expect(last().method).toBe('DELETE');
    expect(r.stdout).toContain('Revoked cred_1');
  });
});

describe('admin oauth', () => {
  const client = { client_id: 'mcl_1', client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/cb'], registration: 'dcr', agent_id: 'dot', agent_ids: ['dot', 'grok'], created_at: '2026-12-01T00:00:00.000Z', last_used_at: null };

  it('list, bind, unbind and delete', async () => {
    s.on('GET', '/admin/v1/oauth/clients', { body: { clients: [client] } });
    s.on('PUT', '/admin/v1/oauth/clients/mcl_1/agent', { body: client });
    s.on('DELETE', '/admin/v1/oauth/clients/mcl_1', { status: 204 });

    const list = await run(['admin', 'oauth', 'list'], { env });
    expect(list.stdout).toMatch(/mcl_1\s+dot,grok\s+dcr/);
    await run(['admin', 'oauth', 'bind', 'mcl_1', 'dot'], { env });
    expect(last().body).toEqual({ agent_id: 'dot' });
    await run(['admin', 'oauth', 'unbind', 'mcl_1'], { env });
    expect(last().body).toEqual({ agent_id: null });
    s.on('DELETE', '/admin/v1/oauth/clients/mcl_1/agents/grok', { body: { ...client, agent_ids: ['dot'] } });
    const disconnect = await run(['admin', 'oauth', 'disconnect', 'mcl_1', 'grok'], { env });
    expect(disconnect.stdout).toMatch(/agents:?\s+dot\n/);
    const del = await run(['admin', 'oauth', 'delete', 'mcl_1'], { env });
    expect(del.code).toBe(0);
    expect(del.stdout).toBe('Deleted OAuth client mcl_1\n');
    const delJson = await run(['admin', 'oauth', 'delete', 'mcl_1', '--json'], { env });
    expect(JSON.parse(delJson.stdout)).toEqual({ ok: true, deleted: 'mcl_1' });
    expect(s.calls()).toEqual([
      'GET /admin/v1/oauth/clients',
      'PUT /admin/v1/oauth/clients/mcl_1/agent',
      'PUT /admin/v1/oauth/clients/mcl_1/agent',
      'DELETE /admin/v1/oauth/clients/mcl_1/agents/grok',
      'DELETE /admin/v1/oauth/clients/mcl_1',
      'DELETE /admin/v1/oauth/clients/mcl_1'
    ]);
  });
});

describe('admin ingest', () => {
  it('list and create (generated secret printed once)', async () => {
    s.on('GET', '/admin/v1/ingest-sources', { body: { sources: [ingestSource('ing_1')] } });
    s.on('POST', '/admin/v1/ingest-sources', { status: 201, body: { ...ingestSource('ing_2', { kind: 'slack' }), secret: 'generated-slack-secret' } });
    const list = await run(['admin', 'ingest', 'list'], { env });
    expect(list.stdout).toMatch(/ing_1\s+email\s+dot\s+yes\s+set\s+\/ingest\/email\/ing_1/);
    const r = await run(['admin', 'ingest', 'create', '--kind', 'slack', '--agent', 'duet', '--config', '{"channel_id":"C1","user_id":"U1","default_to":["casey"]}'], { env });
    expect(r.code).toBe(0);
    expect(last().body).toEqual({ kind: 'slack', agent_id: 'duet', config: { channel_id: 'C1', user_id: 'U1', default_to: ['casey'] } });
    expect(r.stdout).toContain('generated secret: generated-slack-secret');
    expect(r.stderr).toContain('shown once');
  });

  it('create with --secret-stdin sends the secret', async () => {
    s.on('POST', '/admin/v1/ingest-sources', { status: 201, body: ingestSource('ing_3') });
    await run(['admin', 'ingest', 'create', '--kind', 'email', '--agent', 'dot', '--config', '{}', '--secret-stdin'], { env, stdin: 'hmac-key\n' });
    expect(last().body).toEqual({ kind: 'email', agent_id: 'dot', config: {}, secret: 'hmac-key' });
  });

  it('update and delete', async () => {
    s.on('PATCH', '/admin/v1/ingest-sources/ing_1', { body: ingestSource('ing_1', { enabled: false }) });
    s.on('DELETE', '/admin/v1/ingest-sources/ing_1', { status: 204 });
    await run(['admin', 'ingest', 'update', 'ing_1', '--disable', '--config', '{"format":"sendgrid"}', '--secret-env', 'NEW_SECRET'], { env: { ...env, NEW_SECRET: 'pw' } });
    expect(last().method).toBe('PATCH');
    expect(last().body).toEqual({ enabled: false, config: { format: 'sendgrid' }, secret: 'pw' });
    const del = await run(['admin', 'ingest', 'delete', 'ing_1'], { env });
    expect(del.code).toBe(0);
    expect(last().method).toBe('DELETE');
  });

  it('exits 1 on invalid --config JSON, a bad kind or nothing to update', async () => {
    expect((await run(['admin', 'ingest', 'create', '--kind', 'email', '--agent', 'dot', '--config', '[1]'], { env })).code).toBe(1);
    expect((await run(['admin', 'ingest', 'create', '--kind', 'email', '--agent', 'dot', '--config', '{oops'], { env })).code).toBe(1);
    expect((await run(['admin', 'ingest', 'create', '--kind', 'fax', '--agent', 'dot', '--config', '{}'], { env })).code).toBe(1);
    expect((await run(['admin', 'ingest', 'update', 'ing_1'], { env })).code).toBe(1);
    expect(s.requests).toHaveLength(0);
  });
});

describe('admin settings', () => {
  const settings = [
    { key: 'paused', value: false, default: false, updated_at: null, updated_by: null },
    { key: 'owner_agent_id', value: 'casey', default: null, updated_at: '2026-12-15T10:00:00.000Z', updated_by: 'owner:github' },
    { key: 'max_hops', value: 8, default: 6, updated_at: '2026-12-15T10:00:00.000Z', updated_by: 'admin-token' }
  ];

  it('list shows values and defaults', async () => {
    s.on('GET', '/admin/v1/settings', { body: { settings } });
    const r = await run(['admin', 'settings', 'list'], { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/paused\s+false\s+false\s+-\s+-/);
    expect(r.stdout).toMatch(/owner_agent_id\s+casey\s+-\s/);
    expect(r.stdout).toMatch(/max_hops\s+8\s+6\s.*admin-token/);
  });

  it('set sends a typed value and prints that setting; reset sends null', async () => {
    s.on('PATCH', '/admin/v1/settings', { body: { settings } });
    const r = await run(['admin', 'settings', 'set', 'max_hops', '8'], { env });
    expect(last().body).toEqual({ max_hops: 8 });
    expect(r.stdout).toContain('max_hops');
    expect(r.stdout).not.toContain('owner_agent_id');
    await run(['admin', 'settings', 'set', 'paused', 'true'], { env });
    expect(last().body).toEqual({ paused: true });
    await run(['admin', 'settings', 'set', 'owner_agent_id', 'casey'], { env });
    expect(last().body).toEqual({ owner_agent_id: 'casey' });
    await run(['admin', 'settings', 'set', 'owner_agent_id', 'true'], { env });
    expect(last().body).toEqual({ owner_agent_id: 'true' });
    await run(['admin', 'settings', 'reset', 'paused', 'max_hops'], { env });
    expect(last().body).toEqual({ paused: null, max_hops: null });
    expect((await run(['admin', 'settings', 'set', 'max_hops'], { env })).code).toBe(1);
    expect((await run(['admin', 'settings', 'reset'], { env })).code).toBe(1);
    expect(s.requests).toHaveLength(5);
  });

  it('a value the server refuses exits 2', async () => {
    s.on('PATCH', '/admin/v1/settings', { status: 400, body: { error: { code: 'invalid_request', message: 'max_hops must be from 1 to 100' } } });
    const r = await run(['admin', 'settings', 'set', 'max_hops', '1000'], { env });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('max_hops must be from 1 to 100');
  });

  it('changes maps filters to the query', async () => {
    const row = { id: 4, ts: '2026-12-15T10:00:00.000Z', actor: 'admin-token', target_type: 'agent', target: 'grok', field: 'display_name', old_value: 'Grok', new_value: 'Grok\u001b[2J' };
    s.on('GET', '/admin/v1/settings/changes', { body: { changes: [row] } });
    const r = await run(['admin', 'settings', 'changes', '--agent', 'grok', '--limit', '5', '--before-id', '9'], { env });
    expect(last().query).toEqual({ target_type: 'agent', target: 'grok', limit: '5', before_id: '9' });
    expect(r.stdout).toMatch(/4\s+\S+\s+admin-token\s+agent grok\s+display_name\s+Grok\s+Grok/);
    expect(r.stdout).not.toContain('\u001b');
    await run(['admin', 'settings', 'changes', '--key', 'max_hops'], { env });
    expect(last().query).toEqual({ target_type: 'setting', target: 'max_hops' });
    expect((await run(['admin', 'settings', 'changes', '--key', 'max_hops', '--agent', 'grok'], { env })).code).toBe(1);
  });
});

describe('admin stats and health', () => {
  it('stats prints totals, agents and threads', async () => {
    const size = { measured: 2, total_bytes: 300, avg_bytes: 150.4, max_bytes: 200 };
    const response = { replies: 1, avg_s: 61.6, median_s: 60, max_s: 90, min_s: 30 };
    const none = { replies: 0, avg_s: null, median_s: null, max_s: null, min_s: null };
    s.on('GET', '/admin/v1/stats', {
      body: {
        range: { from: '2026-12-09T00:00:00.000Z', to: '2026-12-15T10:00:00.000Z', days: 7 },
        all: { messages: 2, size, response },
        agents: [{ agent_id: 'casey', display_name: 'Casey', kind: 'human', messages: 2, size, response: none }],
        threads: [{ thread_id: 'thr_1', subject: 'Weekly sync', kind: 'group', messages: 2, size }],
        thread_count: 60,
        daily: []
      }
    });
    const r = await run(['admin', 'stats', '--days', '7'], { env });
    expect(r.code).toBe(0);
    expect(last().query).toEqual({ days: '7' });
    expect(r.stdout).toContain('Last 7 days');
    expect(r.stdout).toMatch(/\(all\)\s+2\s+300\s+150\s+200\s+1\s+62\s+60\s+90\s+30/);
    expect(r.stdout).toMatch(/casey\s+2\s+300\s+150\s+200\s+0\s+-\s+-\s+-\s+-/);
    expect(r.stdout).toContain('Threads: 1 of 60');
    expect(r.stdout).toMatch(/thr_1\s+group\s+2\s+300\s+150\s+200\s+Weekly sync/);
    await run(['admin', 'stats', '--days', 'all'], { env });
    expect(last().query).toEqual({ days: 'all' });
    await run(['admin', 'stats'], { env });
    expect(last().query).toEqual({});
    expect((await run(['admin', 'stats', '--days', '0'], { env })).code).toBe(1);
  });

  it('health prints the level and the reasons', async () => {
    s.on('GET', '/admin/v1/health/agents', {
      body: {
        agents: [
          {
            agent_id: 'grok', display_name: 'Grok', kind: 'agent', status: 'active', paused: false, wake_type: 'webhook', last_seen_at: null,
            unread: 3, unacked: 0, waiting: 1, oldest_waiting_at: null, last_wake_at: null, wakes_pending: 0, wakes_retrying: 1, wakes_dead: 0,
            last_wake_error: 'HTTP 500', level: 'warning', reasons: ['A wake is being retried.', 'Never seen.']
          }
        ]
      }
    });
    const r = await run(['admin', 'health'], { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/grok\s+warning\s+webhook\s+3\s+1\s+0\s+-\s+-\s+A wake is being retried. Never seen./);
  });
});

describe('admin audit, wakes, thread, purge', () => {
  it('threads list maps filters to the query', async () => {
    s.on('GET', '/admin/v1/threads', { body: { threads: [thread('thr_1', { kind: 'group' })], next_cursor: 'abc' } });
    const r = await run(['admin', 'threads', 'list', '--status', 'open', '--kind', 'group', '--agent', 'grok', '--limit', '5', '--before', 'xyz'], { env });
    expect(r.code).toBe(0);
    expect(last().query).toEqual({ status: 'open', kind: 'group', agent_id: 'grok', limit: '5', before: 'xyz' });
    expect(r.stdout).toMatch(/thr_1\s+group\s+open\s+3\s+\S+\s+casey,grok\s+Weekly sync/);
    expect(r.stdout).toContain('--before abc');
    expect((await run(['admin', 'threads', 'list', '--kind', 'secret'], { env })).code).toBe(1);
  });

  it('audit maps filters to the query', async () => {
    s.on('GET', '/admin/v1/audit', {
      body: { entries: [{ id: 9, ts: '2026-12-15T10:00:00.000Z', agent_id: 'grok', action: 'messages.post', target: 'msg_1', ok: true, error: null, channel: 'rest' }] }
    });
    const r = await run(['admin', 'audit', '--agent', 'grok', '--action', 'messages.post', '--limit', '5', '--before-id', '100'], { env });
    expect(r.code).toBe(0);
    expect(last().query).toEqual({ agent_id: 'grok', action: 'messages.post', limit: '5', before_id: '100' });
    expect(r.stdout).toMatch(/9\s+2026-12-15T10:00:00.000Z\s+grok\s+messages.post\s+msg_1\s+yes/);
  });

  it('wakes maps filters to the query', async () => {
    s.on('GET', '/admin/v1/wakes', { body: { wakes: [] } });
    const r = await run(['admin', 'wakes', '--agent', 'grok', '--status', 'failed', '--limit', '7'], { env });
    expect(r.code).toBe(0);
    expect(last().query).toEqual({ agent_id: 'grok', status: 'failed', limit: '7' });
    expect(r.stdout).toContain('(no wakes)');
  });

  it('thread show / close / reopen', async () => {
    const { acked: _a, ...m } = message(3, { body: 'untrusted body' });
    s.on('GET', '/admin/v1/threads/thr_1', {
      body: { thread: thread('thr_1'), messages: [{ ...m, recipients: [{ agent_id: 'casey', delivered_at: null, acked_at: null, woken_at: null }] }] }
    });
    s.on('POST', '/admin/v1/threads/thr_1/close', { body: thread('thr_1', { status: 'closed' }) });
    s.on('POST', '/admin/v1/threads/thr_1/reopen', { body: thread('thr_1') });
    const show = await run(['admin', 'thread', 'show', 'thr_1'], { env });
    expect(show.stdout).toMatch(/thread:\s+thr_1/);
    expect(show.stdout).toContain('recipient casey');
    expect(show.stdout).toContain('UNTRUSTED');
    expect(show.stdout).toContain('  | untrusted body');
    await run(['admin', 'thread', 'close', 'thr_1', '--reason', 'loop'], { env });
    expect(last().body).toEqual({ reason: 'loop' });
    await run(['admin', 'thread', 'close', 'thr_1'], { env });
    expect(last().body).toEqual({});
    const reopen = await run(['admin', 'thread', 'reopen', 'thr_1'], { env });
    expect(last().body).toEqual({});
    expect(reopen.stdout).toMatch(/status:\s+open/);
  });

  it('purge POSTs /admin/v1/purge', async () => {
    s.on('POST', '/admin/v1/purge', { body: { bodies_purged: 4, audit_rows_deleted: 10, outbox_rows_deleted: 2 } });
    const r = await run(['admin', 'purge'], { env });
    expect(r.code).toBe(0);
    expect(s.calls()).toEqual(['POST /admin/v1/purge']);
    expect(r.stdout).toBe('Purged 4 message bodies, 10 audit rows, 2 outbox rows\n');
  });

  it('admin API errors exit 2', async () => {
    s.on('POST', '/admin/v1/agents', { status: 409, body: { error: { code: 'conflict', message: 'Agent grok already exists' } } });
    const r = await run(['admin', 'agents', 'create', 'grok', '--name', 'G', '--provider', 'xai'], { env });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('conflict: Agent grok already exists');
  });
});

describe('admin gen-secrets', () => {
  it('prints fresh .env lines without contacting a server', async () => {
    const a = await run(['admin', 'gen-secrets']);
    const b = await run(['admin', 'gen-secrets']);
    expect(a.code).toBe(0);
    const vars = Object.fromEntries(
      a.stdout
        .split('\n')
        .filter((l) => l !== '' && !l.startsWith('#'))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
    );
    expect(Object.keys(vars)).toEqual(['MOOT_ENCRYPTION_KEY', 'MOOT_SESSION_SECRET', 'MOOT_ADMIN_TOKEN', 'MOOT_OWNER_SECRET']);
    expect(Buffer.from(vars.MOOT_ENCRYPTION_KEY!, 'base64')).toHaveLength(32);
    expect(vars.MOOT_SESSION_SECRET!.length).toBeGreaterThanOrEqual(32);
    expect(vars.MOOT_ADMIN_TOKEN!.length).toBeGreaterThanOrEqual(32);
    expect(vars.MOOT_OWNER_SECRET!.length).toBeGreaterThanOrEqual(24);
    expect(a.stdout).not.toBe(b.stdout);
    const json = await run(['admin', 'gen-secrets', '--json']);
    expect(Object.keys(JSON.parse(json.stdout))).toEqual(Object.keys(vars));
    expect(s.requests).toHaveLength(0);
  });
});

describe('admin keys', () => {
  it.each([['keys', 'agent-keys'], ['signing-keys', 'signing-keys']])('%s revoke takes a fingerprint that starts with a dash', async (command, path) => {
    const kid = `-${'aB3_-'.repeat(8)}xy`;
    s.on('DELETE', `/admin/v1/${path}/${kid}`, { body: { kid, agent_id: 'grok', label: null, status: 'revoked', created_at: '2026-12-15T00:00:00.000Z', retired_at: null, revoked_at: '2026-12-15T00:00:00.000Z' } });
    const r = await run(['admin', command, 'revoke', kid, '--json'], { env });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).kid).toBe(kid);
  });
});
