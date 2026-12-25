import { createSecretBox, decodeJws, generateSigningKey, signJws, silentLogger, verifyJws, type ProofType } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, scanForSecrets, scanMessageText } from '../src/index.js';
import { insertActiveKey } from '../src/signing.js';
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

describe('signing while the key changes', () => {
  /** Resolves once some session waits for a lock, so the order of the two sides is certain. */
  const someoneWaits = async (): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      const r = await env.t.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      );
      if (r.rows[0]!.n > 0) return;
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error('nothing waited for a lock');
  };
  const admin = { ip: null } as never;
  const active = async (): Promise<string> => (await env.core.keys.listSigningKeys(admin)).find((k) => k.status === 'active')!.kid;

  it.each(['rotate', 'revoke'] as const)('makes %s wait until what was signed is stored', async (how) => {
    const { signing, keys } = env.core;
    await signing.jwks();
    const before = await active();
    let done = false;
    let change: Promise<unknown> | undefined;
    const signed = await env.t.db.transaction(async (tx) => {
      const s = await signing.sign('moot-message+jwt', { iat: now() }, tx);
      change = (how === 'rotate' ? keys.rotateSigningKey(admin) : keys.revokeSigningKey(admin, before)).then(() => (done = true));
      await someoneWaits();
      expect(done).toBe(false);
      return s;
    });
    await change;
    expect(signed.kid).toBe(before);
    expect(await active()).not.toBe(before);
    // Signed before the change: valid after a rotation, and covered by a revocation.
    expect(await signing.verify('moot-message+jwt', signed.token)).toMatchObject(how === 'rotate' ? { ok: true } : { ok: false, reason: 'revoked_key' });
  });

  it.each(['retired', 'revoked'] as const)('signs with the new key when the old one is being %s', async (status) => {
    const before = await active();
    let signed: ReturnType<typeof env.core.signing.sign> | undefined;
    await env.t.db.transaction(async (tx) => {
      // What rotateSigningKey and revokeSigningKey do, stopped before they commit.
      await tx.query(
        `UPDATE signing_keys SET status = $1, private_key_ciphertext = NULL, retired_at = now(),
                revoked_at = CASE WHEN $1 = 'revoked' THEN now() END WHERE status = 'active'`,
        [status]
      );
      await insertActiveKey(tx, createSecretBox(env.config.encryptionKey));
      signed = env.core.signing.sign('moot-identity+jwt', { iat: now() });
      await someoneWaits();
    });
    const s = await signed!;
    expect(s.kid).not.toBe(before);
    expect(s.kid).toBe(await active());
    expect(await env.core.signing.verify('moot-identity+jwt', s.token)).toMatchObject({ ok: true });
  });
});

describe('secret scan of signed statements', () => {
  const scan = (text: string) => scanMessageText(text, env.core.signing);
  const sign = async (typ: ProofType, claims = {}): Promise<string> => (await env.core.signing.sign(typ, { sub: 'a', iat: now(), ...claims })).token;

  it('lets through what this Moot signed to be passed on, also with a retired key', async () => {
    const message = await sign('moot-message+jwt');
    const approval = await sign('moot-approval+jwt');
    expect(await scan(`Proof: ${message}, approval: ${approval}.`)).toBeNull();
    await env.core.keys.rotateSigningKey({ ip: null } as never);
    expect(await scan(message)).toBeNull();
    // The plain scan knows no exceptions.
    expect(scanForSecrets(message)).toBe('jwt');
  });

  it('refuses everything it has not verified', async () => {
    const good = await sign('moot-message+jwt');
    const [h, c, s] = good.split('.') as [string, string, string];
    const key = await generateSigningKey();
    const claims = { iss: env.config.publicBaseUrl, iat: now() };
    const refused = {
      'signed with a key that is not ours': await signJws('moot-message+jwt', claims, key),
      'changed claims': `${h}.${Buffer.from(JSON.stringify({ ...claims, sub: 'b' })).toString('base64url')}.${s}`,
      'made-up signature': `${h}.${c}.${'A'.repeat(86)}`,
      expired: await sign('moot-approval+jwt', { iat: now() - 100, exp: now() - 1 }),
      'an identity statement': await sign('moot-identity+jwt', { aud: 'b' }),
      'an agent signature': await signJws('moot-post+jwt', claims, key),
      'another JWT': `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.${'a'.repeat(43)}`
    };
    for (const [what, token] of Object.entries(refused)) {
      expect(await scan(token), what).toBe('jwt');
      expect(await scan(`${good} ${token}`), `${what}, after a good one`).toBe('jwt');
    }
    expect(await scan(Array(11).fill(good).join(' '))).toBe('jwt');
    const { kid } = decodeJws(good)!.header;
    await env.core.keys.revokeSigningKey({ ip: null } as never, kid);
    expect(await scan(good)).toBe('jwt');
  });

  it('finds a secret in the claims of a valid proof, and next to it', async () => {
    const secret = `AKIA${'A'.repeat(16)}`;
    expect(await scan(await sign('moot-approval+jwt', { note: secret }))).toBe('aws_access_key_id');
    expect(await scan(`${await sign('moot-approval+jwt')} ${secret}`)).toBe('aws_access_key_id');
  });
});
