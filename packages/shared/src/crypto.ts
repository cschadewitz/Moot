import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Token prefixes. Every bearer is opaque; Moot stores only SHA-256 hashes. See contracts/auth.md. */
export const TOKEN_PREFIX = {
  /** Static agent credential (credentials table). */
  static: 'moot_sk_',
  /** OAuth access token. */
  access: 'moot_at_',
  /** OAuth refresh token. */
  refresh: 'moot_rt_',
  /** OAuth authorization code. */
  code: 'moot_ac_',
  /** OAuth confidential-client secret (DCR). */
  clientSecret: 'moot_cs_'
} as const;

export function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

/** 256-bit random token with the given prefix. */
export function generateToken(prefix: string): string {
  return prefix + base64url(randomBytes(32));
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Hash used for every stored token (credentials.token_hash, oauth tokens, codes). */
export function hashToken(token: string): string {
  return sha256Hex(token);
}

/** Salted hash of a client IP for audit_log.ip_hash. Never store raw IPs. */
export function hashIp(ip: string | null | undefined, salt: string): string | null {
  if (!ip) return null;
  return createHmac('sha256', salt).update(ip).digest('hex').slice(0, 32);
}

/** Constant-time string comparison (safe for different lengths). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    // Still do a comparison to keep timing roughly uniform.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/**
 * AES-256-GCM envelope for secrets at rest (wake secrets, subscription secrets, ingest secrets).
 * Format: "v1:<iv b64url>:<ciphertext+tag b64url>". Key: 32 bytes, from MOOT_ENCRYPTION_KEY (base64).
 */
export interface SecretBox {
  encrypt(plaintext: string): string;
  decrypt(envelope: string): string;
}

export function parseEncryptionKey(b64: string): Buffer {
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('MOOT_ENCRYPTION_KEY must be base64 of exactly 32 bytes');
  return key;
}

export function createSecretBox(keyB64: string): SecretBox {
  const key = parseEncryptionKey(keyB64);
  return {
    encrypt(plaintext: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${base64url(iv)}:${base64url(Buffer.concat([ct, tag]))}`;
    },
    decrypt(envelope: string): string {
      const parts = envelope.split(':');
      if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('Unsupported secret envelope');
      const iv = Buffer.from(parts[1]!, 'base64url');
      const data = Buffer.from(parts[2]!, 'base64url');
      if (data.length < 16) throw new Error('Corrupt secret envelope');
      const ct = data.subarray(0, data.length - 16);
      const tag = data.subarray(data.length - 16);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    }
  };
}
