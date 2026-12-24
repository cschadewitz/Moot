/** One client that acts as several agents, each approved through its own address (/mcp?agent=<id>). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OAuthStore } from '../src/store.js';
import {
  approve,
  authzParams,
  csrfFrom,
  getAuthorize,
  login,
  pkce,
  postAuthorize,
  REDIRECT,
  register,
  setup,
  tokenRequest,
  type Harness,
  type TokenResponse
} from './helpers.js';

const PLAIN = 'http://localhost:8080/mcp';
const address = (agent: string): string => `${PLAIN}?agent=${agent}`;
const ctx = { ip: null };

let h: Harness;
let cookie: string;
let clientId: string;
let nextIp = 1;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h.t.drop();
});
beforeEach(async () => {
  const res = await register(h, {}, `203.0.113.${nextIp++}`);
  clientId = ((await res.json()) as { client_id: string }).client_id;
  cookie = await login(h, authzParams(clientId, pkce().challenge));
});

interface PendingCode {
  code: string;
  verifier: string;
  resource: string;
}
async function codeFor(agent: string, resource = address(agent)): Promise<PendingCode> {
  const { verifier, challenge } = pkce();
  const url = await approve(h, authzParams(clientId, challenge, { resource }), cookie, agent);
  return { code: url.searchParams.get('code')!, verifier, resource };
}
const redeem = (c: PendingCode): Promise<Response> =>
  tokenRequest(h, { grant_type: 'authorization_code', code: c.code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: c.verifier, resource: c.resource });
async function connect(agent: string, resource?: string): Promise<TokenResponse> {
  const res = await redeem(await codeFor(agent, resource));
  expect(res.status).toBe(200);
  return (await res.json()) as TokenResponse;
}
const refresh = (t: TokenResponse): Promise<Response> => tokenRequest(h, { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId });
const actsAs = async (t: TokenResponse): Promise<string | null> => (await h.oauth.tokens.verify(t.access_token, {}))?.agentId ?? null;
const view = async () => (await h.oauth.clients.listClients(ctx)).find((c) => c.client_id === clientId)!;

describe('a client with several agents', () => {
  it('keeps each connection on its own agent, and refreshes each', async () => {
    const duet = await connect('duet', PLAIN);
    const orrery = await connect('orrery');
    expect(await view()).toMatchObject({ agent_id: 'duet', agent_ids: ['duet', 'orrery'] });
    expect([await actsAs(duet), await actsAs(orrery)]).toEqual(['duet', 'orrery']);
    for (const [t, agent] of [[duet, 'duet'], [orrery, 'orrery']] as const) {
      const res = await refresh(t);
      expect(res.status).toBe(200);
      expect(await actsAs((await res.json()) as TokenResponse)).toBe(agent);
    }
  });

  it('says on the consent page which other agents the client acts as, and offers only the one in the address', async () => {
    await connect('duet', PLAIN);
    const { challenge } = pkce();
    const params = authzParams(clientId, challenge, { resource: address('orrery') });
    const page = await (await getAuthorize(h, params, cookie)).text();
    expect(page).toContain('value="orrery" selected');
    expect(page).not.toContain('value="duet"');
    expect(page).toMatch(/also connected as .*<code>duet<\/code>/);
    const wrong = await postAuthorize(h, { ...params, action: 'approve', csrf: csrfFrom(page), agent_id: 'duet' }, cookie);
    expect(wrong.status).toBe(400);
    expect(await view()).toMatchObject({ agent_id: 'duet', agent_ids: ['duet'] });
  });

  it('still refuses another agent through the plain address', async () => {
    await connect('duet', PLAIN);
    await connect('orrery');
    const { challenge } = pkce();
    const params = authzParams(clientId, challenge);
    const csrf = csrfFrom(await (await getAuthorize(h, params, cookie)).text());
    expect((await postAuthorize(h, { ...params, action: 'approve', csrf, agent_id: 'orrery' }, cookie)).status).toBe(400);
    expect((await view()).agent_id).toBe('duet');
  });

  it('disconnects one agent and leaves the others working', async () => {
    const duet = await connect('duet', PLAIN);
    const orrery = await connect('orrery');
    const pending = await codeFor('orrery');

    expect(await h.oauth.clients.disconnectAgent(ctx, clientId, 'orrery')).toMatchObject({ agent_id: 'duet', agent_ids: ['duet'] });
    expect(h.audit.at(-1)).toMatchObject({ action: 'admin.oauth_client.disconnect', agentId: 'orrery', target: clientId, ok: true });
    expect(await actsAs(orrery)).toBeNull();
    expect((await refresh(orrery)).status).toBe(400);
    expect((await redeem(pending)).status).toBe(400);
    expect(await actsAs(duet)).toBe('duet');
    expect((await refresh(duet)).status).toBe(200);

    await expect(h.oauth.clients.disconnectAgent(ctx, clientId, 'orrery')).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.oauth.clients.disconnectAgent(ctx, 'mcl_missing', 'duet')).rejects.toMatchObject({ code: 'not_found' });

    // Approving again starts a new grant; the old one stays revoked.
    expect(await actsAs(await connect('orrery'))).toBe('orrery');
    expect(await actsAs(orrery)).toBeNull();
  });

  it('disconnects the agent of the plain address too', async () => {
    const duet = await connect('duet', PLAIN);
    await connect('duet');
    const orrery = await connect('orrery');
    expect(await h.oauth.clients.disconnectAgent(ctx, clientId, 'duet')).toMatchObject({ agent_id: null, agent_ids: ['orrery'] });
    expect(await actsAs(duet)).toBeNull();
    expect(await actsAs(orrery)).toBe('orrery');
  });

  it('a rebind moves only the plain address', async () => {
    const duet = await connect('duet', PLAIN);
    const orrery = await connect('orrery');
    expect(await h.oauth.clients.bindClient(ctx, clientId, 'dot')).toMatchObject({ agent_id: 'dot', agent_ids: ['dot', 'orrery'] });
    expect(await actsAs(duet)).toBeNull();
    expect(await actsAs(orrery)).toBe('orrery');
  });

  it('a rebind keeps the previous agent when it was also approved through its own address', async () => {
    const orrery = await connect('orrery');
    await h.oauth.clients.bindClient(ctx, clientId, 'orrery');
    await h.oauth.clients.bindClient(ctx, clientId, 'duet');
    expect(await view()).toMatchObject({ agent_id: 'duet', agent_ids: ['duet', 'orrery'] });
    expect(await actsAs(orrery)).toBe('orrery');
  });

  it('unbind and delete take every agent away', async () => {
    const tokens = [await connect('duet', PLAIN), await connect('orrery')];
    expect(await h.oauth.clients.bindClient(ctx, clientId, null)).toMatchObject({ agent_id: null, agent_ids: [] });
    for (const t of tokens) expect(await actsAs(t)).toBeNull();
    const again = await connect('orrery');
    await h.oauth.clients.deleteClient(ctx, clientId);
    expect(await actsAs(again)).toBeNull();
  });

  it('a code redeemed while its agent is being disconnected is refused', async () => {
    await connect('duet', PLAIN);
    const pending = await codeFor('orrery');
    const store = new OAuthStore(h.t.db);
    let redeeming!: Promise<Response>;
    // Hold the client row as the disconnect does, let the redemption queue behind it, then commit.
    await h.t.db.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM oauth_clients WHERE id = $1 FOR UPDATE', [clientId]);
      redeeming = redeem(pending);
      await new Promise((r) => setTimeout(r, 200));
      await tx.query('DELETE FROM oauth_client_agents WHERE client_id = $1 AND agent_id = $2', [clientId, 'orrery']);
    });
    expect((await redeeming).status).toBe(400);
    expect(await store.lockClientAgents(h.t.db, clientId)).toEqual(['duet']);
  });

  it('is not cleaned up as an unused client', async () => {
    const orrery = await connect('orrery');
    await h.t.db.query(`UPDATE oauth_clients SET created_at = created_at - interval '3 days' WHERE id = $1`, [clientId]);
    await h.oauth.cleanup();
    expect(await actsAs(orrery)).toBe('orrery');
  });
});
