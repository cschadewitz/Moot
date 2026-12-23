/** Connecting to one agent's own address (/mcp?agent=<id>), from discovery to an MCP call, through the whole composed app. */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@moot/db';
import { silentLogger, testConfig } from '@moot/shared';
import { buildApp, type MootApp } from '../src/app.js';

const ORIGIN = 'http://localhost:8080';
const REDIRECT = 'https://client.example/callback';

describe("an agent's own MCP address", () => {
  let t: TestDb;
  let a: MootApp;
  beforeAll(async () => {
    t = await createTestDb('moot_agent_address');
    a = buildApp({ db: t.db, config: testConfig(), logger: silentLogger });
    for (const id of ['duet', 'project']) {
      await a.core.admin.createAgent({ ip: null }, { id, display_name: id, provider: 'test', kind: 'agent' });
    }
  });
  afterAll(async () => {
    await t?.drop();
  });

  const post = (path: string, fields: Record<string, string>, cookie = '') =>
    a.app.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams(fields).toString()
    });
  const initialize = (address: string, token?: string) =>
    a.app.request(address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
    });
  /** What a client does with a 401: read the metadata it points to and use the resource named there. */
  const discover = async (address: string): Promise<string> => {
    const challenge = (await initialize(address)).headers.get('www-authenticate')!;
    const metadata = /resource_metadata="([^"]+)"/.exec(challenge)![1]!;
    return ((await (await a.app.request(metadata)).json()) as { resource: string }).resource;
  };

  it('a client that follows discovery is approved for that agent and works there only', async () => {
    const address = `${ORIGIN}/mcp?agent=project`;
    expect(await discover(`${ORIGIN}/mcp`)).toBe(`${ORIGIN}/mcp`);
    const resource = await discover(address);
    expect(resource).toBe(address);

    const reg = await a.app.request(`${ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test', redirect_uris: [REDIRECT] })
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const verifier = randomBytes(32).toString('base64url');
    const params = {
      response_type: 'code',
      client_id,
      redirect_uri: REDIRECT,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource
    };
    const signedIn = await post('/oauth/authorize', { ...params, action: 'login', password: 'test-owner-secret' });
    const cookie = signedIn.headers.getSetCookie()[0]!.split(';')[0]!;
    const page = await (await a.app.request(`${ORIGIN}${signedIn.headers.get('location')}`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;

    expect((await post('/oauth/authorize', { ...params, action: 'approve', csrf, agent_id: 'duet' }, cookie)).status).toBe(400);
    const ok = await post('/oauth/authorize', { ...params, action: 'approve', csrf, agent_id: 'project' }, cookie);
    expect(ok.status).toBe(302);
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const tokens = await post('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id, code_verifier: verifier, resource });
    expect(tokens.status).toBe(200);
    const { access_token } = (await tokens.json()) as { access_token: string };

    const init = await initialize(address, access_token);
    expect(init.status).toBe(200);
    expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('moot-project');
    expect((await initialize(`${ORIGIN}/mcp?agent=duet`, access_token)).status).toBe(403);
    expect((await initialize(`${ORIGIN}/mcp`, access_token)).status).toBe(200);
  });
});
