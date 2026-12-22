import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advance, register, setup, type Harness } from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h.t.drop();
});

describe('metadata', () => {
  it('serves RFC 9728 protected resource metadata at both paths', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await h.app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
      expect(await res.json()).toEqual({
        resource: 'http://localhost:8080/mcp',
        authorization_servers: ['http://localhost:8080'],
        scopes_supported: ['moot:read', 'moot:write', 'moot:events'],
        bearer_methods_supported: ['header'],
        resource_name: 'Moot'
      });
    }
  });

  it('serves RFC 8414 authorization server metadata at both paths', async () => {
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const res = await h.app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
      const m = (await res.json()) as Record<string, unknown>;
      expect(m).toMatchObject({
        issuer: 'http://localhost:8080',
        authorization_endpoint: 'http://localhost:8080/oauth/authorize',
        token_endpoint: 'http://localhost:8080/oauth/token',
        registration_endpoint: 'http://localhost:8080/oauth/register',
        revocation_endpoint: 'http://localhost:8080/oauth/revoke',
        scopes_supported: ['moot:read', 'moot:write', 'moot:events', 'offline_access'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true
      });
    }
  });
});

describe('dynamic client registration', () => {
  it('registers a public client', async () => {
    const res = await register(h, { client_name: 'ChatGPT', logo_uri: 'https://x.example/logo.png', unknown_field: 1 });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_id).toMatch(/^mcl_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(body).toMatchObject({
      client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.example/connector_platform_oauth_redirect'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code']
    });
    expect(body.client_id_issued_at).toBe(Math.floor(h.clock.now.getTime() / 1000));
    expect(body.client_secret).toBeUndefined();
    expect(h.audit.some((e) => e.action === 'oauth.register' && e.target === body.client_id && e.ok)).toBe(true);
  });

  it('issues a hashed secret to confidential clients', async () => {
    const res = await register(h, { token_endpoint_auth_method: 'client_secret_basic' }, '198.51.100.20');
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_secret).toMatch(/^moot_cs_/);
    expect(body.client_secret_expires_at).toBe(0);
    const row = await h.t.db.query<{ client_secret_hash: string }>('SELECT client_secret_hash FROM oauth_clients WHERE id = $1', [body.client_id]);
    expect(row.rows[0]!.client_secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.rows[0]!.client_secret_hash).not.toContain(String(body.client_secret));
  });

  it('always lists refresh_token, because refresh tokens are always issued', async () => {
    const res = await register(h, { grant_types: ['authorization_code'] }, '198.51.100.22');
    expect(res.status).toBe(201);
    expect(((await res.json()) as { grant_types: string[] }).grant_types).toEqual(['authorization_code', 'refresh_token']);
  });

  it('accepts localhost and 127.0.0.1 http redirect URIs on any port', async () => {
    const res = await register(h, { redirect_uris: ['http://localhost:3000/cb', 'http://127.0.0.1:61234/callback', 'https://claude.ai/api/mcp/auth_callback'] }, '198.51.100.21');
    expect(res.status).toBe(201);
  });

  it.each([
    [{ redirect_uris: [] }, 'invalid_redirect_uri'],
    [{ redirect_uris: 'https://a.example/cb' }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['http://evil.example/cb'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['https://a.example/cb#frag'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['javascript:alert(1)'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['https://user:pw@a.example/cb'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/cb${i}`) }, 'invalid_redirect_uri'],
    [{ token_endpoint_auth_method: 'private_key_jwt' }, 'invalid_client_metadata'],
    [{ grant_types: ['client_credentials'] }, 'invalid_client_metadata'],
    [{ grant_types: ['refresh_token'] }, 'invalid_client_metadata'],
    [{ response_types: ['token'] }, 'invalid_client_metadata'],
    [{ client_name: 42 }, 'invalid_client_metadata'],
    [{ application_type: 'desktop' }, 'invalid_client_metadata']
  ])('rejects %j with %s', async (body, error) => {
    const res = await register(h, body, '198.51.100.30');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(error);
  });

  it('rejects a missing redirect_uris and non-JSON bodies', async () => {
    const res = await h.app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.31' },
      body: JSON.stringify({ client_name: 'x' })
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_redirect_uri');
    const bad = await h.app.request('/oauth/register', { method: 'POST', headers: { 'x-forwarded-for': '198.51.100.31' }, body: 'nope' });
    expect(bad.status).toBe(400);
  });

  it('limits registrations to 20 per IP per hour', async () => {
    const ip = '198.51.100.99';
    for (let i = 0; i < 20; i++) expect((await register(h, {}, ip)).status).toBe(201);
    const limited = await register(h, {}, ip);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await register(h, {}, '198.51.100.98')).status).toBe(201);
    advance(h, 3601);
    expect((await register(h, {}, ip)).status).toBe(201);
  });

  it('cleans up unbound clients that never authorized after 24 h', async () => {
    const res = await register(h, {}, '198.51.100.40');
    const { client_id } = (await res.json()) as { client_id: string };
    advance(h, 24 * 3600 + 60);
    const r = await h.oauth.cleanup();
    expect(r.clients_deleted).toBeGreaterThan(0);
    const left = await h.t.db.query('SELECT 1 FROM oauth_clients WHERE id = $1', [client_id]);
    expect(left.rowCount).toBe(0);
  });
});
