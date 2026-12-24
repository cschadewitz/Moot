import { decodeJws, generateSigningKey, signJws, silentLogger, verifyJws } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, scanForSecrets } from '../src/index.js';
import { setup, type Env } from './helpers.js';

let env: Env;
beforeAll(async () => {
  env = await setup('signing');
});
afterAll(async () => {
  await env.t.drop();
});

const now = (): number => Math.floor(Date.now() / 1000);

describe('signing service', () => {
  it('signs a statement anyone can check with the published key', async () => {
    const { token, kid } = await env.core.signing.sign('moot-identity+jwt', { sub: 'a', iat: now() });
    const { keys } = await env.core.signing.jwks();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kid, kty: 'OKP', crv: 'Ed25519', use: 'sig', alg: 'EdDSA' });
    expect(JSON.stringify(keys)).not.toContain('"d"');
    expect(await verifyJws(token, 'moot-identity+jwt', keys[0]!)).toBe(true);
    expect(await env.core.signing.verify('moot-identity+jwt', token)).toMatchObject({ ok: true, kid, claims: { iss: env.config.publicBaseUrl, sub: 'a' } });
  });

  it('makes one key when several servers start signing at once', async () => {
    const fresh = await setup('signing_race');
    try {
      const other = createCore({ db: fresh.t.db, config: fresh.config, logger: silentLogger });
      const kids = await Promise.all(
        [fresh.core, other, fresh.core, other].map(async (c) => (await c.signing.sign('moot-message+jwt', { iat: now() })).kid)
      );
      expect(new Set(kids).size).toBe(1);
    } finally {
      await fresh.t.drop();
    }
  });

  it('refuses another type, a changed claim, another issuer, a foreign key and an ended statement', async () => {
    const { signing } = env.core;
    const { token } = await signing.sign('moot-identity+jwt', { sub: 'a', iat: now() });
    expect(await signing.verify('moot-approval+jwt', token)).toEqual({ ok: false, reason: 'wrong_type' });

    const [h, , s] = token.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...decodeJws(token)!.claims, sub: 'b' })).toString('base64url')}.${s}`;
    expect(await signing.verify('moot-identity+jwt', forged)).toEqual({ ok: false, reason: 'bad_signature' });

    // The issuer is Moot's own word, so only a second Moot on the same keys could get it wrong.
    const elsewhere = createCore({ db: env.t.db, config: { ...env.config, publicBaseUrl: 'https://other.example' }, logger: silentLogger });
    expect(await elsewhere.signing.verify('moot-identity+jwt', token)).toEqual({ ok: false, reason: 'wrong_issuer' });

    const foreign = await signJws('moot-identity+jwt', { iss: env.config.publicBaseUrl, iat: now() }, await generateSigningKey());
    expect(await signing.verify('moot-identity+jwt', foreign)).toEqual({ ok: false, reason: 'unknown_key' });

    const old = await signing.sign('moot-identity+jwt', { iat: now() - 100, exp: now() - 1 });
    expect(await signing.verify('moot-identity+jwt', old.token)).toEqual({ ok: false, reason: 'expired' });
    const early = await signing.sign('moot-identity+jwt', { iat: now() + 3600 });
    expect(await signing.verify('moot-identity+jwt', early.token)).toEqual({ ok: false, reason: 'not_yet_valid' });
    for (const junk of [undefined, null, 5, '', 'a.b.c', token.slice(0, -4), `${token}x`]) {
      expect(await signing.verify('moot-identity+jwt', junk)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('keeps the private key sealed in the database', async () => {
    const r = await env.t.db.query<{ private_key_ciphertext: string }>('SELECT private_key_ciphertext FROM signing_keys');
    expect(r.rows[0]!.private_key_ciphertext).toMatch(/^v1:/);
  });
});

describe('secret scan of signed statements', () => {
  it('lets Moot statements through, and nothing that only looks like one', async () => {
    const { token } = await env.core.signing.sign('moot-approval+jwt', { sub: 'a', iat: now() });
    expect(scanForSecrets(`Here is the approval: ${token}`)).toBeNull();
    const key = await generateSigningKey();
    expect(scanForSecrets(await signJws('moot-post+jwt', { iss: 'a' }, key))).toBe('jwt');
    expect(scanForSecrets(`eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.${'a'.repeat(43)}`)).toBe('jwt');
    // A secret hidden in the readable claims is still found.
    const hiding = await env.core.signing.sign('moot-approval+jwt', { iat: now(), note: `AKIA${'A'.repeat(16)}` });
    expect(scanForSecrets(hiding.token)).toBe('aws_access_key_id');
  });
});
