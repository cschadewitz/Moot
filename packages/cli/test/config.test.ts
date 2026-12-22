import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveConfig } from '@moot/cli';
import { ADMIN_TOKEN, closedPortUrl, FakeServer, run, TOKEN } from './helpers.js';

const me = { agent_id: 'casey', kind: 'human', can_write: true, scopes: ['moot:read', 'moot:write'], auth_type: 'static' };

let server: FakeServer;
let dir: string;
let deadUrl: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'moot-cli-config-'));
  deadUrl = await closedPortUrl();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(async () => server?.stop());

async function startServer(): Promise<FakeServer> {
  server = await new FakeServer().on('GET', '/v1/me', { body: me }).on('GET', '/admin/v1/agents', { body: { agents: [] } }).start();
  return server;
}

function writeConfig(name: string, content: unknown, mode = 0o600): string {
  const p = join(dir, name);
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  chmodSync(p, mode);
  return p;
}

describe('resolveConfig precedence', () => {
  it('prefers flags, then env, then the file', () => {
    const file = { url: 'https://file', token: 'file-token', admin_token: 'file-admin' };
    const env = { MOOT_URL: 'https://env', MOOT_TOKEN: 'env-token', MOOT_ADMIN_TOKEN: 'env-admin' };
    expect(resolveConfig({ url: 'https://flag', token: 'flag-token', adminToken: 'flag-admin' }, env, file)).toMatchObject({
      url: 'https://flag',
      token: 'flag-token',
      adminToken: 'flag-admin',
      sources: { url: 'flag', token: 'flag', adminToken: 'flag' }
    });
    expect(resolveConfig({}, env, file)).toMatchObject({ url: 'https://env', token: 'env-token', adminToken: 'env-admin' });
    expect(resolveConfig({}, {}, file)).toMatchObject({ url: 'https://file', token: 'file-token', adminToken: 'file-admin' });
    expect(resolveConfig({}, {}, {})).toEqual({ sources: {} });
  });

  it('treats empty values as unset', () => {
    expect(resolveConfig({ token: '' }, { MOOT_TOKEN: '  ' }, { token: 'file-token' })).toMatchObject({ token: 'file-token', sources: { token: 'file' } });
  });
});

describe('config resolution in commands', () => {
  it('uses the config file when nothing else is set', async () => {
    const s = await startServer();
    const configPath = writeConfig('file-only.json', { url: s.url, token: 'file-token' });
    const r = await run(['whoami'], { configPath });
    expect(r.code).toBe(0);
    expect(s.requests[0]!.headers.authorization).toBe('Bearer file-token');
  });

  it('env overrides the config file', async () => {
    const s = await startServer();
    const configPath = writeConfig('env-over-file.json', { url: deadUrl, token: 'file-token' });
    const r = await run(['whoami'], { configPath, env: { MOOT_URL: s.url, MOOT_TOKEN: 'env-token' } });
    expect(r.code).toBe(0);
    expect(s.requests[0]!.headers.authorization).toBe('Bearer env-token');
  });

  it('flags override env and file, before or after the subcommand', async () => {
    const s = await startServer();
    const configPath = writeConfig('flags.json', { url: deadUrl, token: 'file-token' });
    const env = { MOOT_URL: deadUrl, MOOT_TOKEN: 'env-token' };
    expect((await run(['--url', s.url, '--token', 'flag-token', 'whoami'], { configPath, env })).code).toBe(0);
    expect((await run(['whoami', '--url', s.url, '--token', 'flag-token-2'], { configPath, env })).code).toBe(0);
    expect(s.requests.map((q) => q.headers.authorization)).toEqual(['Bearer flag-token', 'Bearer flag-token-2']);
  });

  it('admin commands use the admin token from flag, env or file (admin_token)', async () => {
    const s = await startServer();
    const configPath = writeConfig('admin.json', { url: s.url, token: TOKEN, admin_token: 'file-admin' });
    expect((await run(['admin', 'agents', 'list'], { configPath })).code).toBe(0);
    expect((await run(['admin', 'agents', 'list'], { configPath, env: { MOOT_ADMIN_TOKEN: ADMIN_TOKEN } })).code).toBe(0);
    expect((await run(['admin', 'agents', 'list', '--admin-token', 'flag-admin'], { configPath, env: { MOOT_ADMIN_TOKEN: ADMIN_TOKEN } })).code).toBe(0);
    expect((await run(['admin', '--admin-token', 'mid-admin', 'agents', 'list'], { configPath })).code).toBe(0);
    expect(s.requests.map((q) => q.headers.authorization)).toEqual([
      'Bearer file-admin',
      `Bearer ${ADMIN_TOKEN}`,
      'Bearer flag-admin',
      'Bearer mid-admin'
    ]);
  });

  it('normalizes the base URL and keeps a path prefix', async () => {
    const s = await startServer();
    s.on('GET', '/prefix/v1/me', { body: me });
    const r = await run(['whoami'], { env: { MOOT_URL: `${s.url}/prefix///`, MOOT_TOKEN: TOKEN } });
    expect(r.code).toBe(0);
    expect(s.requests[0]!.path).toBe('/prefix/v1/me');
  });

  it('exits 1 without a URL or token, naming where to set them', async () => {
    const noUrl = await run(['whoami'], { env: { MOOT_TOKEN: TOKEN } });
    expect(noUrl.code).toBe(1);
    expect(noUrl.stderr).toContain('MOOT_URL');
    const noToken = await run(['agents'], { env: { MOOT_URL: 'http://127.0.0.1:9' } });
    expect(noToken.code).toBe(1);
    expect(noToken.stderr).toContain('MOOT_TOKEN');
    const noAdmin = await run(['admin', 'agents', 'list'], { env: { MOOT_URL: 'http://127.0.0.1:9', MOOT_TOKEN: TOKEN } });
    expect(noAdmin.code).toBe(1);
    expect(noAdmin.stderr).toContain('MOOT_ADMIN_TOKEN');
  });

  it('exits 1 on a malformed config file or URL', async () => {
    const bad = writeConfig('bad.json', '{ not json');
    const r = await run(['whoami'], { configPath: bad, env: { MOOT_URL: 'http://x', MOOT_TOKEN: TOKEN } });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('not valid JSON');
    const wrongType = writeConfig('wrong-type.json', { url: 5 });
    expect((await run(['whoami'], { configPath: wrongType })).code).toBe(1);
    const creds = await run(['whoami'], { env: { MOOT_URL: 'https://user:pw@moot.example', MOOT_TOKEN: TOKEN } });
    expect(creds.code).toBe(1);
    expect(creds.stderr).toContain('credentials');
    expect((await run(['whoami'], { env: { MOOT_URL: 'ftp://moot.example', MOOT_TOKEN: TOKEN } })).code).toBe(1);
  });

  it('warns when a config file with tokens is readable by others, without printing the token', async () => {
    const s = await startServer();
    const configPath = writeConfig('loose.json', { url: s.url, token: 'secret-file-token' }, 0o644);
    const r = await run(['whoami'], { configPath });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('chmod 600');
    expect(r.stderr + r.stdout).not.toContain('secret-file-token');
  });
});
