import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseScopeParam } from '../src/util.js';
import {
  approve,
  authzParams,
  fullGrant,
  getAuthorize,
  login,
  pkce,
  register,
  setup,
  tokenRequest,
  type Harness,
  type TokenResponse
} from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h.t.drop();
});

let nextIp = 1;
async function newClient(body: Record<string, unknown> = {}): Promise<string> {
  const res = await register(h, body, `203.0.113.${nextIp++}`);
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** The authorization error a client gets redirected with, or null when the request reached the sign-in page. */
async function authorizeError(clientId: string, scope: string): Promise<string | null> {
  const res = await getAuthorize(h, authzParams(clientId, pkce().challenge, { scope }));
  if (res.status === 200) return null;
  expect(res.status).toBe(302);
  return new URL(res.headers.get('location')!).searchParams.get('error');
}

describe('parseScopeParam', () => {
  it('treats an absent or blank parameter as omitted', () => {
    expect(parseScopeParam(null)).toEqual({ kind: 'omitted' });
    expect(parseScopeParam(undefined)).toEqual({ kind: 'omitted' });
    expect(parseScopeParam('')).toEqual({ kind: 'omitted' });
    expect(parseScopeParam('   ')).toEqual({ kind: 'omitted' });
  });

  it('keeps offline_access apart from the Moot scopes', () => {
    expect(parseScopeParam('offline_access')).toEqual({ kind: 'ok', scopes: [], offlineAccess: true });
    expect(parseScopeParam('moot:events moot:read offline_access moot:read')).toEqual({
      kind: 'ok',
      scopes: ['moot:read', 'moot:events'],
      offlineAccess: true
    });
  });

  it('rejects unknown names, alone or mixed with valid ones', () => {
    expect(parseScopeParam('admin')).toEqual({ kind: 'invalid', unknown: ['admin'] });
    expect(parseScopeParam('moot:read moot:admin')).toEqual({ kind: 'invalid', unknown: ['moot:admin'] });
    expect(parseScopeParam('MOOT:READ')).toEqual({ kind: 'invalid', unknown: ['MOOT:READ'] });
    expect(parseScopeParam('moot:read\tmoot:write').kind).toBe('invalid');
  });
});

describe('authorization request scope', () => {
  it('answers invalid_scope for an unsupported or mixed scope instead of granting the default', async () => {
    const clientId = await newClient();
    expect(await authorizeError(clientId, 'admin')).toBe('invalid_scope');
    expect(await authorizeError(clientId, 'moot:read moot:admin')).toBe('invalid_scope');
    expect(await authorizeError(clientId, 'openid')).toBe('invalid_scope');
    expect(await authorizeError(clientId, 'moot:read offline_access')).toBeNull();
  });

  it('grants every scope the agent allows when scope is omitted or only offline_access', async () => {
    const omitted = await fullGrant(h, { clientId: await newClient(), agentId: 'duet' });
    expect(omitted.tokens.scope).toBe('moot:read moot:write moot:events');
    const offline = await fullGrant(h, { clientId: await newClient(), agentId: 'duet', scope: 'offline_access' });
    expect(offline.tokens.scope).toBe('moot:read moot:write moot:events');
  });

  it('grants exactly the named scopes', async () => {
    const g = await fullGrant(h, { clientId: await newClient(), agentId: 'duet', scope: 'moot:events moot:read' });
    expect(g.tokens.scope).toBe('moot:read moot:events');
  });

  it('keeps a client within the Moot scopes it registered', async () => {
    const clientId = await newClient({ scope: 'moot:read offline_access' });
    expect(await authorizeError(clientId, 'moot:write')).toBe('invalid_scope');
    expect(await authorizeError(clientId, 'moot:read moot:events')).toBe('invalid_scope');
    const g = await fullGrant(h, { clientId, agentId: 'duet' }); // omitted: the registered scopes
    expect(g.tokens.scope).toBe('moot:read');
  });

  it('narrows a read-only agent to what it allows, and refuses a request for nothing it allows', async () => {
    const mixed = await fullGrant(h, { clientId: await newClient(), agentId: 'dot', scope: 'moot:read moot:write' });
    expect(mixed.tokens.scope).toBe('moot:read');

    const clientId = await newClient();
    const params = authzParams(clientId, pkce().challenge, { scope: 'moot:write' });
    const cookie = await login(h, params);
    const loc = await approve(h, params, cookie, 'dot');
    expect(loc.searchParams.get('error')).toBe('invalid_scope');
    expect(loc.searchParams.get('code')).toBeNull();
  });
});

describe('refresh request scope', () => {
  it('rejects unknown names without rotating, and treats blank or offline_access as no narrowing', async () => {
    const { clientId, tokens } = await fullGrant(h, { clientId: await newClient(), agentId: 'duet' });
    const refresh = (rt: string, scope?: string) =>
      tokenRequest(h, { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId, ...(scope !== undefined ? { scope } : {}) });

    const bad = await refresh(tokens.refresh_token, 'moot:read moot:admin');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('invalid_scope');

    // Not rotated: the same refresh token still works.
    const blank = await refresh(tokens.refresh_token, '');
    expect(blank.status).toBe(200);
    const t1 = (await blank.json()) as TokenResponse;
    expect(t1.scope).toBe('moot:read moot:write moot:events');

    const offline = await refresh(t1.refresh_token, 'offline_access');
    expect(offline.status).toBe(200);
    const t2 = (await offline.json()) as TokenResponse;
    expect(t2.scope).toBe('moot:read moot:write moot:events');

    const narrow = await refresh(t2.refresh_token, 'moot:read');
    expect(narrow.status).toBe(200);
    const t3 = (await narrow.json()) as TokenResponse;
    expect(t3.scope).toBe('moot:read');

    // Narrowing applies to the access token only; the grant keeps its scopes and can never widen.
    const back = await refresh(t3.refresh_token);
    expect(((await back.json()) as TokenResponse).scope).toBe('moot:read moot:write moot:events');
  });

  it('refuses to widen a narrower grant', async () => {
    const { clientId, tokens } = await fullGrant(h, { clientId: await newClient(), agentId: 'duet', scope: 'moot:read' });
    const res = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, scope: 'moot:read moot:write' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_scope');
  });
});
