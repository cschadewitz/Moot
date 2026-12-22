/**
 * Token issuance runs in one transaction. Every read it makes must use that transaction's connection: a read
 * through the pool would need a second connection while the transaction holds the first, and with a small pool
 * (or one busy with other requests) it would wait for a connection that the request itself is holding.
 * Here the OAuth module and the agent directory share a pool of exactly one connection.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fullGrant, setup, tokenRequest, type Harness, type TokenResponse } from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await setup({}, { poolMax: 1 });
});
afterAll(async () => {
  await h.t.drop();
});

describe('token endpoint with a one-connection pool', () => {
  it('issues tokens for an authorization code', async () => {
    const { tokens } = await fullGrant(h, { agentId: 'duet' });
    expect(tokens.access_token).toMatch(/^moot_at_/);
    expect(tokens.refresh_token).toMatch(/^moot_rt_/);
  });

  it('refreshes, and rotation and reuse detection still work', async () => {
    const { clientId, tokens } = await fullGrant(h, { agentId: 'duet' });
    const res = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(res.status).toBe(200);
    const next = (await res.json()) as TokenResponse;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);

    // The rotated token presented again is refused and revokes the grant, including the new refresh token.
    const reuse = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as { error: string }).error).toBe('invalid_grant');
    const after = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: next.refresh_token, client_id: clientId });
    expect(after.status).toBe(400);
  });

  it('a disabled agent still gets no tokens', async () => {
    const { clientId, tokens } = await fullGrant(h, { agentId: 'duet' });
    await h.t.db.query(`UPDATE agents SET status = 'disabled' WHERE id = 'duet'`);
    try {
      const res = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    } finally {
      await h.t.db.query(`UPDATE agents SET status = 'active' WHERE id = 'duet'`);
    }
  });
});
