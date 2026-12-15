import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isMootError } from '@moot/shared';
import { isPublicAddress } from '../src/ssrf.js';
import {
  advance,
  approve,
  authzParams,
  fullGrant,
  getAuthorize,
  login,
  pkce,
  REDIRECT,
  setup,
  tokenRequest,
  type Harness,
  type TokenResponse
} from './helpers.js';

const CIMD_ID = 'https://client.example.com/oauth/client-metadata.json';

function cimdDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { client_id: CIMD_ID, client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', ...overrides };
}

describe('CIMD', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterAll(async () => {
    await h.t.drop();
  });

  it('fetches, validates and caches a client metadata document, then completes the flow', async () => {
    h.setFetch((url, init) => {
      expect(url).toBe(CIMD_ID);
      expect(init?.redirect).toBe('manual');
      return Response.json(cimdDoc());
    });
    const before = h.fetchCalls.length;
    const { verifier, challenge } = pkce();
    const params = authzParams(CIMD_ID, challenge);
    const page = await getAuthorize(h, params);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Claude');
    expect(h.fetchCalls.length).toBe(before + 1);
    const row = await h.t.db.query<{ registration: string; client_name: string }>('SELECT registration, client_name FROM oauth_clients WHERE id = $1', [CIMD_ID]);
    expect(row.rows[0]).toEqual({ registration: 'cimd', client_name: 'Claude' });

    const cookie = await login(h, params);
    const code = (await approve(h, params, cookie, 'duet')).searchParams.get('code')!;
    // Cached: login + consent + approve did not refetch.
    expect(h.fetchCalls.length).toBe(before + 1);
    const tr = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CIMD_ID, code_verifier: verifier });
    expect(tr.status).toBe(200);
    const t = (await tr.json()) as TokenResponse;
    expect(await h.oauth.tokens.verify(t.access_token, {})).toMatchObject({ agentId: 'duet', oauthClientId: CIMD_ID });

    // After an hour the document is fetched again; the binding survives the refresh.
    advance(h, 3601);
    h.setFetch(() => Response.json(cimdDoc({ client_name: 'Claude (renamed)' })));
    const again = await getAuthorize(h, authzParams(CIMD_ID, pkce().challenge));
    expect(again.status).toBe(200);
    expect(h.fetchCalls.length).toBe(before + 2);
    const row2 = await h.t.db.query<{ client_name: string; agent_id: string }>('SELECT client_name, agent_id FROM oauth_clients WHERE id = $1', [CIMD_ID]);
    expect(row2.rows[0]).toEqual({ client_name: 'Claude (renamed)', agent_id: 'duet' });
  });

  it.each([
    ['a client_id mismatch', () => Response.json(cimdDoc({ client_id: 'https://other.example.com/x.json' }))],
    ['a redirect', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/doc.json' } })],
    ['a server error', () => new Response('oops', { status: 500 })],
    ['non-JSON', () => new Response('<html>', { status: 200 })],
    ['a bad redirect URI', () => Response.json(cimdDoc({ redirect_uris: ['http://evil.example/cb'] }))],
    ['a client secret', () => Response.json(cimdDoc({ client_secret: 'x' }))],
    ['private_key_jwt', () => Response.json(cimdDoc({ token_endpoint_auth_method: 'private_key_jwt' }))],
    ['an oversized document', () => Response.json(cimdDoc({ padding: 'x'.repeat(70 * 1024) }))]
  ])('rejects %s with an error page', async (_name, respond) => {
    const id = `https://bad-${Math.random().toString(36).slice(2)}.example.com/meta.json`;
    h.setFetch((url) => {
      const r = respond();
      if (r.status === 200 && r.headers.get('content-type')?.includes('json')) {
        return r.json().then((raw) => {
          const d = raw as Record<string, unknown>;
          return Response.json({ ...d, client_id: d.client_id === CIMD_ID ? url : d.client_id });
        });
      }
      return r;
    });
    const res = await getAuthorize(h, authzParams(id, pkce().challenge));
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    const row = await h.t.db.query('SELECT 1 FROM oauth_clients WHERE id = $1', [id]);
    expect(row.rowCount).toBe(0);
  });

  it('only treats well-formed https URLs as CIMD client ids', async () => {
    const calls = h.fetchCalls.length;
    for (const id of ['http://client.example.com/meta.json', 'https://client.example.com/', 'https://client.example.com/a/../b.json', 'https://u:p@client.example.com/m.json']) {
      const res = await getAuthorize(h, authzParams(id, pkce().challenge));
      expect(res.status).toBe(400);
    }
    expect(h.fetchCalls.length).toBe(calls);
  });

  it('refuses private addresses unless allowPrivateCallbacks', async () => {
    const strict = await setup({ allowPrivateCallbacks: false });
    try {
      strict.setFetch(() => Response.json({}));
      for (const id of ['https://127.0.0.1/meta.json', 'https://10.1.2.3/meta.json', 'https://[::1]/meta.json', 'https://169.254.169.254/latest/meta.json', 'https://localhost/meta.json']) {
        const res = await getAuthorize(strict, authzParams(id, pkce().challenge));
        expect(res.status).toBe(400);
      }
      expect(strict.fetchCalls).toEqual([]);
    } finally {
      await strict.t.drop();
    }
  });

  it('limits CIMD fetches to 30 per IP per hour', async () => {
    h.setFetch(() => new Response('nope', { status: 404 }));
    const ip = '198.51.100.123';
    const calls = h.fetchCalls.length;
    for (let i = 0; i < 30; i++) {
      expect((await getAuthorize(h, authzParams(`https://spam${i}.example.com/m.json`, pkce().challenge), undefined, ip)).status).toBe(400);
    }
    expect(h.fetchCalls.length).toBe(calls + 30);
    expect((await getAuthorize(h, authzParams('https://spam-last.example.com/m.json', pkce().challenge), undefined, ip)).status).toBe(400);
    expect(h.fetchCalls.length).toBe(calls + 30);
    // Another IP still gets through.
    await getAuthorize(h, authzParams('https://spam-other.example.com/m.json', pkce().challenge), undefined, '198.51.100.124');
    expect(h.fetchCalls.length).toBe(calls + 31);
  });

  it('classifies addresses', () => {
    for (const a of ['127.0.0.1', '10.0.0.1', '172.16.5.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '64:ff9b::a00:1', '198.51.100.1']) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
      expect(isPublicAddress(a), a).toBe(true);
    }
    expect(isPublicAddress('not-an-ip')).toBe(false);
  });
});

describe('OAuthClientAdmin', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterAll(async () => {
    await h.t.drop();
  });

  it('rebinding a client revokes its tokens; the next grant maps to the new agent', async () => {
    const { clientId, tokens } = await fullGrant(h, { agentId: 'duet' });
    // Same agent: no change, tokens survive.
    await h.oauth.clients.bindClient({ ip: '198.51.100.1' }, clientId, 'duet');
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).not.toBeNull();

    const view = await h.oauth.clients.bindClient({ ip: '198.51.100.1' }, clientId, 'orrery');
    expect(view).toMatchObject({ client_id: clientId, agent_id: 'orrery', registration: 'dcr' });
    expect(h.audit.some((e) => e.action === 'admin.oauth_client.bind' && e.target === clientId && e.ok && e.channel === 'admin')).toBe(true);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    const r = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(r.status).toBe(400);

    const next = await fullGrant(h, { clientId });
    expect((await h.oauth.tokens.verify(next.tokens.access_token, {}))!.agentId).toBe('orrery');

    // Unbinding revokes too, and the consent page then offers the select again.
    await h.oauth.clients.bindClient({}, clientId, null);
    expect(await h.oauth.tokens.verify(next.tokens.access_token, {})).toBeNull();
    const params = authzParams(clientId, pkce().challenge);
    const cookie = await login(h, params);
    expect(await (await getAuthorize(h, params, cookie)).text()).toContain('<select');
  });

  it('rejects unknown clients and unbindable agents', async () => {
    const { clientId } = await fullGrant(h, { agentId: 'duet' });
    const err = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (isMootError(e) ? e.code : 'other'));
    expect(await err(h.oauth.clients.bindClient({}, 'mcl_missing', 'duet'))).toBe('not_found');
    expect(await err(h.oauth.clients.bindClient({}, clientId, 'nobody'))).toBe('unknown_agent');
    expect(await err(h.oauth.clients.bindClient({}, clientId, 'casey'))).toBe('invalid_request');
    expect(await err(h.oauth.clients.bindClient({}, clientId, 'moot'))).toBe('invalid_request');
    expect(await err(h.oauth.clients.bindClient({}, clientId, 'ghost'))).toBe('invalid_request');
    expect(await err(h.oauth.clients.deleteClient({}, 'mcl_missing'))).toBe('not_found');
  });

  it('deleting a client revokes all its tokens', async () => {
    const { clientId, tokens } = await fullGrant(h, { agentId: 'duet' });
    await h.oauth.clients.deleteClient({}, clientId);
    expect(h.audit.some((e) => e.action === 'admin.oauth_client.delete' && e.target === clientId && e.ok)).toBe(true);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    expect((await h.oauth.clients.listClients({})).some((c) => c.client_id === clientId)).toBe(false);
    const r = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(r.status).toBe(401);
  });

  it('throttles last_used updates to once a minute', async () => {
    const { tokens } = await fullGrant(h, { agentId: 'duet' });
    const hash = (await import('@moot/shared')).hashToken(tokens.access_token);
    const read = async () => (await h.t.db.query<{ last_used_at: Date | null }>('SELECT last_used_at FROM oauth_tokens WHERE token_hash = $1', [hash])).rows[0]!.last_used_at;
    await h.oauth.tokens.verify(tokens.access_token, {});
    const first = await read();
    expect(first).not.toBeNull();
    advance(h, 30);
    await h.oauth.tokens.verify(tokens.access_token, {});
    expect((await read())!.getTime()).toBe(first!.getTime());
    advance(h, 31);
    await h.oauth.tokens.verify(tokens.access_token, {});
    expect((await read())!.getTime()).toBeGreaterThan(first!.getTime());
  });

  it('cleanup drops expired tokens and keeps bound clients', async () => {
    const { clientId } = await fullGrant(h, { agentId: 'duet' });
    advance(h, 31 * 24 * 3600);
    const res = await h.oauth.cleanup();
    expect(res.tokens_deleted).toBeGreaterThan(0);
    expect((await h.oauth.clients.listClients({})).some((c) => c.client_id === clientId)).toBe(true);
  });
});
