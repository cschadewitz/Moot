import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '@moot/shared';
import { OAuthStore } from '../src/store.js';
import {
  advance,
  approve,
  authzParams,
  form,
  fullGrant,
  login,
  pkce,
  REDIRECT,
  register,
  setup,
  tokenRequest,
  type Harness,
  type TokenResponse
} from './helpers.js';

/**
 * A grant (token family) has one durable state. These tests check the invariant "once a grant is recorded as
 * revoked, no token of it verifies", including when a revocation and an issuance run at the same time.
 */

let h: Harness;
let store: OAuthStore;
beforeAll(async () => {
  h = await setup();
  store = new OAuthStore(h.t.db);
});
afterAll(async () => {
  await h.t.drop();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function familyOf(token: string): Promise<string> {
  const r = await h.t.db.query<{ family_id: string }>('SELECT family_id FROM oauth_tokens WHERE token_hash = $1', [hashToken(token)]);
  return r.rows[0]!.family_id;
}

async function unrevokedTokens(familyId: string): Promise<number> {
  const r = await h.t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM oauth_tokens WHERE family_id = $1 AND revoked_at IS NULL', [familyId]);
  return r.rows[0]!.n;
}

async function familyRevoked(familyId: string): Promise<boolean> {
  const r = await h.t.db.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM oauth_token_families WHERE family_id = $1', [familyId]);
  return r.rows[0]!.revoked_at !== null;
}

/** A new client, registered from its own address so the per-address registration limit never applies. */
let nextIp = 1;
async function newClient(): Promise<string> {
  const res = await register(h, {}, `203.0.113.${nextIp++}`);
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

const grant = async () => fullGrant(h, { clientId: await newClient(), agentId: 'duet' });

/** An approved, unredeemed code for a fresh client bound to duet. */
async function freshCode(): Promise<{ clientId: string; code: string; verifier: string }> {
  const clientId = await newClient();
  const { verifier, challenge } = pkce();
  const params = authzParams(clientId, challenge);
  const cookie = await login(h, params);
  const code = (await approve(h, params, cookie, 'duet')).searchParams.get('code')!;
  return { clientId, code, verifier };
}

const redeem = (c: { clientId: string; code: string; verifier: string }, overrides: Record<string, string> = {}) =>
  tokenRequest(h, { grant_type: 'authorization_code', code: c.code, redirect_uri: REDIRECT, client_id: c.clientId, code_verifier: c.verifier, ...overrides });

describe('transaction boundary between issuance and revocation', () => {
  it('a revocation that starts while an issuance holds the grant waits, then revokes what the issuance wrote', async () => {
    const { tokens } = await grant();
    const familyId = await familyOf(tokens.refresh_token);
    const fam = (await h.t.db.query<{ client_id: string; agent_id: string }>('SELECT client_id, agent_id FROM oauth_token_families WHERE family_id = $1', [familyId])).rows[0]!;
    const lateAccess = `moot_at_${randomBytes(32).toString('base64url')}`;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));

    // Issuance, held open after writing a token, exactly as the token endpoint does it.
    const issuing = h.t.db.transaction(async (tx) => {
      const f = await store.lockFamily(tx, familyId);
      expect(f?.revoked_at).toBeNull();
      await store.insertToken(tx, {
        tokenHash: hashToken(lateAccess),
        kind: 'access',
        clientId: fam.client_id,
        agentId: fam.agent_id,
        familyId,
        scopes: ['moot:read'],
        resource: null,
        now: h.clock.now,
        expiresAt: new Date(h.clock.now.getTime() + 3600_000)
      });
      markLocked();
      await gate;
    });
    await locked;

    const revoking = store.revokeFamily(familyId, h.clock.now);
    expect(await Promise.race([revoking.then(() => 'finished'), sleep(250).then(() => 'waiting')])).toBe('waiting');
    release();
    await issuing;
    await revoking;

    expect(await familyRevoked(familyId)).toBe(true);
    expect(await unrevokedTokens(familyId)).toBe(0);
    expect(await h.oauth.tokens.verify(lateAccess, {})).toBeNull();
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
  });

  it('an issuance that starts after a revocation is recorded is refused', async () => {
    const c = await freshCode();
    const code = await store.getCode(hashToken(c.code));
    await store.revokeFamily(code!.family_id, h.clock.now);

    const res = await redeem(c);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    const n = await h.t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM oauth_tokens WHERE family_id = $1', [code!.family_id]);
    expect(n.rows[0]!.n).toBe(0);
  });

  it('a token row that is not marked revoked still fails once its grant is revoked', async () => {
    const { clientId, tokens } = await grant();
    const familyId = await familyOf(tokens.access_token);
    // Mark only the family, as if a token row had escaped the bulk update.
    await h.t.db.query('UPDATE oauth_token_families SET revoked_at = $2 WHERE family_id = $1', [familyId, h.clock.now]);
    expect(await unrevokedTokens(familyId)).toBe(2);
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    const refresh = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(refresh.status).toBe(400);
  });
});

describe('authorization code redemption', () => {
  it('two concurrent redemptions of one code: one wins, the replay revokes it, nothing from the grant verifies', async () => {
    for (let i = 0; i < 8; i++) {
      const c = await freshCode();
      const results = await Promise.all([redeem(c), redeem(c)]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 400]);
      const winner = (await results.find((r) => r.status === 200)!.json()) as TokenResponse;
      expect(await h.oauth.tokens.verify(winner.access_token, {})).toBeNull();
      const familyId = await familyOf(winner.access_token);
      expect(await familyRevoked(familyId)).toBe(true);
      expect(await unrevokedTokens(familyId)).toBe(0);
      const refresh = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: winner.refresh_token, client_id: c.clientId });
      expect(refresh.status).toBe(400);
    }
  });

  it('a wrong redirect_uri or code_verifier neither uses up the code nor revokes the grant', async () => {
    const c = await freshCode();
    expect((await redeem(c, { redirect_uri: 'https://chatgpt.example/elsewhere' })).status).toBe(400);
    expect((await redeem(c, { code_verifier: pkce().verifier })).status).toBe(400);
    const ok = await redeem(c);
    expect(ok.status).toBe(200);
    const t = (await ok.json()) as TokenResponse;

    // A replay that cannot prove possession is refused and changes nothing.
    expect((await redeem(c, { code_verifier: pkce().verifier })).status).toBe(400);
    expect((await redeem(c, { redirect_uri: 'https://chatgpt.example/elsewhere' })).status).toBe(400);
    expect(await h.oauth.tokens.verify(t.access_token, {})).not.toBeNull();

    // A replay with the real verifier is a replay: the grant is revoked.
    const replay = await redeem(c);
    expect(replay.status).toBe(400);
    expect(h.audit.some((e) => e.action === 'oauth.token' && e.error === 'code_reuse')).toBe(true);
    expect(await h.oauth.tokens.verify(t.access_token, {})).toBeNull();
  });

  it('a late replay of a used, expired code still revokes the grant', async () => {
    const c = await freshCode();
    const ok = await redeem(c);
    const t = (await ok.json()) as TokenResponse;
    advance(h, 11 * 60);
    const replay = await redeem(c);
    expect(replay.status).toBe(400);
    expect(await h.oauth.tokens.verify(t.access_token, {})).toBeNull();
  });
});

describe('refresh rotation', () => {
  it('two concurrent refreshes with one token: one rotation, the reuse revokes the grant', async () => {
    for (let i = 0; i < 8; i++) {
      const { clientId, tokens } = await grant();
      const req = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId };
      const results = await Promise.all([tokenRequest(h, req), tokenRequest(h, req)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      const rotated = (await results.find((r) => r.status === 200)!.json()) as TokenResponse;
      expect(await h.oauth.tokens.verify(rotated.access_token, {})).toBeNull();
      expect(await unrevokedTokens(await familyOf(rotated.access_token))).toBe(0);
    }
  });

  it('a refresh racing a revocation never leaves a usable token', async () => {
    for (let i = 0; i < 8; i++) {
      const { clientId, tokens } = await grant();
      const familyId = await familyOf(tokens.refresh_token);
      const [refreshed] = await Promise.all([
        tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }),
        h.app.request('/oauth/revoke', form({ token: tokens.refresh_token, client_id: clientId }))
      ]);
      expect(await familyRevoked(familyId)).toBe(true);
      expect(await unrevokedTokens(familyId)).toBe(0);
      if (refreshed.status === 200) {
        const t = (await refreshed.json()) as TokenResponse;
        expect(await h.oauth.tokens.verify(t.access_token, {})).toBeNull();
      }
      expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    }
  });

  it('rebinding a client revokes its grants for good', async () => {
    const { clientId, tokens } = await grant();
    const familyId = await familyOf(tokens.refresh_token);
    await h.oauth.clients.bindClient({}, clientId, 'orrery');
    expect(await familyRevoked(familyId)).toBe(true);
    // Even binding back does not revive the old grant.
    await h.oauth.clients.bindClient({}, clientId, 'duet');
    expect(await h.oauth.tokens.verify(tokens.access_token, {})).toBeNull();
    const refresh = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(refresh.status).toBe(400);
  });
});

describe('cleanup', () => {
  it('removes grants with nothing left and keeps the ones with live tokens', async () => {
    const { tokens } = await grant();
    const live = await familyOf(tokens.refresh_token);
    const c = await freshCode();
    const unused = (await store.getCode(hashToken(c.code)))!.family_id;

    advance(h, 2 * 24 * 3600); // the unused code and the access token expire; the refresh token lives 30 days
    await h.oauth.cleanup(h.clock.now);
    advance(h, 1); // a second pass sees the family whose code the first pass deleted
    await h.oauth.cleanup(h.clock.now);

    const left = await h.t.db.query<{ family_id: string }>('SELECT family_id FROM oauth_token_families WHERE family_id = ANY($1)', [[live, unused]]);
    expect(left.rows.map((r) => r.family_id)).toEqual([live]);
  });
});
