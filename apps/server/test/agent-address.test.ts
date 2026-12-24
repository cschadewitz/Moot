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

  const register = async (): Promise<string> => {
    const reg = await a.app.request(`${ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test', redirect_uris: [REDIRECT] })
    });
    return ((await reg.json()) as { client_id: string }).client_id;
  };
  /** Discovery, sign-in, approval and the token, as a client does them for one address. */
  const connect = async (client_id: string, agent: string, other: string): Promise<string> => {
    const address = `${ORIGIN}/mcp?agent=${agent}`;
    const resource = await discover(address);
    expect(resource).toBe(address);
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

    expect((await post('/oauth/authorize', { ...params, action: 'approve', csrf, agent_id: other }, cookie)).status).toBe(400);
    const ok = await post('/oauth/authorize', { ...params, action: 'approve', csrf, agent_id: agent }, cookie);
    expect(ok.status).toBe(302);
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const tokens = await post('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id, code_verifier: verifier, resource });
    expect(tokens.status).toBe(200);
    return ((await tokens.json()) as { access_token: string }).access_token;
  };
  const serverName = async (address: string, token: string): Promise<string> => {
    const init = await initialize(address, token);
    expect(init.status).toBe(200);
    return ((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name;
  };

  it('a client that follows discovery is approved for that agent and works there only', async () => {
    expect(await discover(`${ORIGIN}/mcp`)).toBe(`${ORIGIN}/mcp`);
    const token = await connect(await register(), 'project', 'duet');
    expect(await serverName(`${ORIGIN}/mcp?agent=project`, token)).toBe('moot-project');
    expect((await initialize(`${ORIGIN}/mcp?agent=duet`, token)).status).toBe(403);
    expect((await initialize(`${ORIGIN}/mcp`, token)).status).toBe(200);
  });

  it('one client connects as two agents, each at its own address', async () => {
    const client = await register();
    const project = await connect(client, 'project', 'duet');
    const duet = await connect(client, 'duet', 'project');
    expect(await serverName(`${ORIGIN}/mcp?agent=project`, project)).toBe('moot-project');
    expect(await serverName(`${ORIGIN}/mcp?agent=duet`, duet)).toBe('moot-duet');
    expect((await initialize(`${ORIGIN}/mcp?agent=duet`, project)).status).toBe(403);
    expect((await initialize(`${ORIGIN}/mcp?agent=project`, duet)).status).toBe(403);
  });
});
