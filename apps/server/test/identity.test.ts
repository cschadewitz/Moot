/** The moot command against the whole server: keys, signed posts and proofs, end to end. */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '@moot/cli';
import { createTestDb, type TestDb } from '@moot/db';
import { silentLogger, testConfig } from '@moot/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

let t: TestDb;
let dir: string;
let moot: (who: 'amy' | 'ben' | 'admin', args: string[], stdin?: string) => Promise<{ code: number; out: string; err: string }>;
let request: (path: string) => Promise<Response>;

beforeAll(async () => {
  t = await createTestDb('identity_e2e');
  dir = mkdtempSync(join(tmpdir(), 'moot-key-'));
  const config = testConfig({ databaseUrl: t.url, adminToken: 'admin-token-for-tests' });
  const { app } = buildApp({ db: t.db, config, logger: silentLogger });
  request = async (path) => app.request(`${config.publicBaseUrl}${path}`);
  const tokens: Record<string, string> = {};
  moot = async (who, args, stdin) => {
    let out = '';
    let err = '';
    const code = await runCli(args, {
      env: { MOOT_URL: config.publicBaseUrl, MOOT_ADMIN_TOKEN: 'admin-token-for-tests', ...(tokens[who] ? { MOOT_TOKEN: tokens[who] } : {}) },
      stdout: { write: (s) => (out += s) },
      stderr: { write: (s) => (err += s) },
      configPath: join(dir, 'none.json'),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => app.request(input instanceof Request ? input : String(input), init)) as typeof fetch,
      ...(stdin !== undefined ? { readStdin: async () => stdin } : {})
    });
    return { code, out, err };
  };
  for (const id of ['amy', 'ben']) {
    await moot('admin', ['admin', 'agents', 'create', id, '--name', id.toUpperCase(), '--provider', 'test']);
    tokens[id] = JSON.parse((await moot('admin', ['admin', 'tokens', 'issue', id, '--json'])).out).token;
  }
});
afterAll(async () => {
  await t?.drop();
  rmSync(dir, { recursive: true, force: true });
});

it('makes a key, registers it, signs a post, and lets another agent check the proof', async () => {
  const file = join(dir, 'amy.key');
  const made = await moot('amy', ['key', 'create', '--out', file]);
  expect(made.code).toBe(0);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect((await moot('amy', ['key', 'create', '--out', file])).code).toBe(1);

  // Not registered yet.
  expect((await moot('amy', ['post', '--to', 'ben', '--sign-with', file, 'hello'])).code).toBe(2);
  const added = await moot('admin', ['admin', 'keys', 'add', 'amy', '-', '--label', 'laptop'], made.out);
  expect(added).toMatchObject({ code: 0, out: expect.stringContaining('laptop') });

  const posted = await moot('amy', ['post', '--to', 'ben', '--subject', 'Hi', '--intent', 'info', '--sign-with', file, '--json', 'héllo there']);
  expect(posted.code).toBe(0);
  const id = JSON.parse(posted.out).message_id as string;
  expect((await moot('ben', ['read'])).out).toContain('signed by the agent');

  const proof = (await moot('ben', ['proof', id])).out.trim();
  const ok = await moot('ben', ['verify', proof, '--body', 'héllo there']);
  expect(ok.code).toBe(0);
  expect(ok.out).toMatch(/sent by:\s+amy/);
  expect(ok.out).toMatch(/text:\s+exactly as sent/);
  expect((await moot('ben', ['verify', '-', '--body', 'hello'], proof)).code).toBe(2);
  expect((await moot('ben', ['verify', `${proof.slice(0, -1)}${proof.endsWith('A') ? 'Q' : 'A'}`])).code).toBe(2);

  const kid = JSON.parse((await moot('admin', ['admin', 'keys', 'list', '--json'])).out).keys[0].kid as string;
  expect((await moot('admin', ['admin', 'keys', 'revoke', kid])).code).toBe(0);
  expect((await moot('amy', ['post', '--to', 'ben', '--sign-with', file, 'again'])).err).toContain('revoked');
});

it('proves an identity, and publishes the keys that check it without an account', async () => {
  const { out } = await moot('amy', ['prove', '--audience', 'ben', '--nonce', 'n1']);
  expect((await moot('ben', ['verify', out])).out).toMatch(/agent:\s+amy/);
  const keys = (await (await request('/.well-known/moot-keys.json')).json()) as { keys: Array<{ kid: string }> };
  expect(keys.keys).toHaveLength(1);
  const rotated = await moot('admin', ['admin', 'signing-keys', 'rotate']);
  expect(rotated.out).toContain('active');
  expect((await moot('ben', ['verify', out])).code).toBe(0);
  expect((await moot('admin', ['admin', 'signing-keys', 'revoke', keys.keys[0]!.kid])).code).toBe(0);
  expect((await moot('ben', ['verify', out])).out).toContain('NOT VALID (revoked_key)');
});
