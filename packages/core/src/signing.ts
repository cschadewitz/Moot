/**
 * Moot's own signing key (contracts/identity.md). It lives in the database, sealed with MOOT_ENCRYPTION_KEY, and is
 * made on first use, so a deployment needs no new secret.
 */
import {
  checkStandardClaims,
  createSecretBox,
  decodeJws,
  generateSigningKey,
  keyThumbprint,
  publishedJwk,
  signJws,
  verifyJws,
  type Db,
  type JwkSet,
  type Logger,
  type MootConfig,
  type PrivateJwk,
  type ProofType,
  type PublicJwk,
  type Queryable,
  type SecretBox,
  type SigningService,
  type VerifyResult
} from '@moot/shared';

/** The stored key cannot be opened. Raised before anything is written, so a transaction can go on without it. */
export class SigningKeyUnreadable extends Error {}

export const jwk = (x: string): PublicJwk => ({ kty: 'OKP', crv: 'Ed25519', x });

/** Makes a key and stores it as the active one, unless there is one already. */
export async function insertActiveKey(q: Queryable, box: SecretBox): Promise<void> {
  const key = await generateSigningKey();
  await q.query(
    `INSERT INTO signing_keys (kid, public_key, private_key_ciphertext) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [keyThumbprint(key), key.x, box.encrypt(key.d)]
  );
}

export function createSigning(db: Db, config: MootConfig): SigningService {
  const box = createSecretBox(config.encryptionKey);

  /**
   * The active key, held until `tx` ends: a rotation or revocation waits for what is being signed, and signing that
   * starts after one uses the new key.
   */
  async function holdActiveKey(tx: Queryable): Promise<PrivateJwk> {
    const find = async () =>
      (
        await tx.query<{ public_key: string; private_key_ciphertext: string }>(
          `SELECT public_key, private_key_ciphertext FROM signing_keys WHERE status = 'active' FOR SHARE`
        )
      ).rows[0];
    let row = await find();
    // None yet, or the one we waited for was just replaced: then nothing is inserted, and the next look finds the new one.
    for (let i = 0; !row && i < 5; i++) {
      await insertActiveKey(tx, box);
      row = await find();
    }
    if (!row) throw new Error('No active signing key: it was replaced again and again');
    let d: string;
    try {
      d = box.decrypt(row.private_key_ciphertext);
    } catch {
      throw new SigningKeyUnreadable('The signing key could not be decrypted (MOOT_ENCRYPTION_KEY changed?). Rotate the signing key to make a new one.');
    }
    return { ...jwk(row.public_key), d };
  }

  return {
    async sign(typ, claims, tx) {
      if (!tx) return db.transaction((own) => this.sign(typ, claims, own));
      const key = await holdActiveKey(tx);
      return { token: await signJws(typ, { iss: config.publicBaseUrl, ...claims }, key), kid: keyThumbprint(key) };
    },

    async verify(typ: ProofType, token: unknown, now: Date = new Date()): Promise<VerifyResult> {
      const d = decodeJws(token);
      if (!d) return { ok: false, reason: 'malformed' };
      if (d.header.typ !== typ) return { ok: false, reason: 'wrong_type' };
      const r = await db.query<{ public_key: string; status: string }>('SELECT public_key, status FROM signing_keys WHERE kid = $1', [d.header.kid]);
      const key = r.rows[0];
      if (!key) return { ok: false, reason: 'unknown_key' };
      if (key.status === 'revoked') return { ok: false, reason: 'revoked_key' };
      if (!(await verifyJws(token as string, typ, jwk(key.public_key)))) return { ok: false, reason: 'bad_signature' };
      const reason = checkStandardClaims(d.claims, config.publicBaseUrl, now);
      return reason ? { ok: false, reason } : { ok: true, kid: d.header.kid, claims: d.claims };
    },

    async jwks(): Promise<JwkSet> {
      const find = () => db.query<{ public_key: string }>(`SELECT public_key FROM signing_keys WHERE status <> 'revoked' ORDER BY created_at DESC, kid`);
      let r = await find();
      if (r.rows.length === 0) {
        await insertActiveKey(db, box);
        r = await find();
      }
      return { keys: r.rows.map((k) => publishedJwk(jwk(k.public_key))) };
    }
  };
}

/** Signs the message that insertMessage stores. */
export type MessageSigner = (tx: Queryable, claims: Record<string, unknown> & { iat: number }) => Promise<string | null>;

/** Mail still goes through when the signing key cannot be opened: the message then has no proof, and the log says why. */
export function createMessageSigner(signing: SigningService, logger: Logger): MessageSigner {
  return async (tx, claims) => {
    try {
      return (await signing.sign('moot-message+jwt', claims, tx)).token;
    } catch (err) {
      if (!(err instanceof SigningKeyUnreadable)) throw err;
      logger.error('message stored without a proof', { message_id: claims.jti, err: err.message });
      return null;
    }
  };
}
