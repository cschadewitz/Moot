import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { generateSigningKey, KEY_REGISTRATION_TYPE, parsePublicJwk, POST_SIGNATURE_TYPE, postSignatureClaims, signJws, type PostMessageInput, type PrivateJwk } from '@moot/shared';
import { UsageError } from './errors.js';
import { isRecord } from './http.js';

/** The agent's own signing key (contracts/identity.md): a private JWK in a file only its user can read. */

const now = (): number => Math.floor(Date.now() / 1000);

/** Makes a key file. Never overwrites: the old key would be lost. */
export async function createKeyFile(path: string): Promise<PrivateJwk> {
  const key = await generateSigningKey();
  try {
    writeFileSync(path, `${JSON.stringify(key)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(path, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new UsageError(`${path} exists already; choose another file, or print its registration with "moot key register"`);
    throw new UsageError(`cannot write ${path}: ${(e as Error).message}`);
  }
  return key;
}

export function readKeyFile(path: string, warn: (message: string) => void): PrivateJwk {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(path, 'utf8'));
    if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) warn(`signing key ${path} is readable by other users; run: chmod 600 ${path}`);
  } catch (e) {
    throw new UsageError(e instanceof SyntaxError ? `${path} is not a signing key` : `cannot read signing key ${path}: ${(e as Error).message}`);
  }
  const pub = parsePublicJwk(v);
  if (!pub || !isRecord(v) || typeof v.d !== 'string') throw new UsageError(`${path} is not a signing key made by "moot key create"`);
  return { ...pub, d: v.d };
}

/** Proves to the owner's Moot that the agent holds the key, without showing it. */
export const keyRegistration = (key: PrivateJwk, agentId: string, mootUrl: string): Promise<string> =>
  signJws(KEY_REGISTRATION_TYPE, { sub: agentId, aud: mootUrl, iat: now() }, key);

export const signPost = (key: PrivateJwk, agentId: string, mootUrl: string, post: PostMessageInput): Promise<string> =>
  signJws(POST_SIGNATURE_TYPE, postSignatureClaims(agentId, mootUrl, post, now()), key);
