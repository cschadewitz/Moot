/**
 * Signed statements (contracts/identity.md): compact JWS, Ed25519 (RFC 8037), with the kind of statement in the
 * protected `typ` header, so one kind can never pass as another. WebCrypto only: the same code runs on Node and Workers.
 */
import { createHash, type webcrypto } from 'node:crypto';
import { sha256Hex } from './crypto.js';
import type { PostMessageInput } from './types.js';

/** What Moot's own key signs. */
export const PROOF_TYPES = ['moot-message+jwt', 'moot-identity+jwt', 'moot-approval+jwt'] as const;
export type ProofType = (typeof PROOF_TYPES)[number];

/** What an agent's own key signs: a message before it is posted, and the request to register the key. */
export const POST_SIGNATURE_TYPE = 'moot-post+jwt';
export const KEY_REGISTRATION_TYPE = 'moot-key+jwt';

export type JwsType = ProofType | typeof POST_SIGNATURE_TYPE | typeof KEY_REGISTRATION_TYPE;

/** Longest token accepted anywhere. It leaves room for the message text in a REST request of 64 KiB. */
export const MAX_PROOF_CHARS = 32_768;

/**
 * A message proof names up to this many recipients. A broadcast can have any number, so a longer list is given as its
 * count and hash: every proof then stays far below MAX_PROOF_CHARS, whoever checks it and however it is sent.
 */
export const MAX_PROOF_RECIPIENTS = 100;
export type RecipientClaims = { to: string[] } | { to_count: number; to_sha256: string };

export function recipientClaims(to: readonly string[]): RecipientClaims {
  if (to.length <= MAX_PROOF_RECIPIENTS) return { to: [...to] };
  return { to_count: to.length, to_sha256: sha256Hex([...to].sort().join('\n')) };
}

export interface PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  /** The public key, base64url. */
  x: string;
}
export interface PrivateJwk extends PublicJwk {
  d: string;
}
export interface PublishedJwk extends PublicJwk {
  kid: string;
  use: 'sig';
  alg: 'EdDSA';
}
export interface JwkSet {
  keys: PublishedJwk[];
}

export interface JwsHeader {
  alg: 'EdDSA';
  typ: string;
  kid: string;
  /** Only in a key registration, where the key is not known yet. */
  jwk?: PublicJwk;
}
export interface DecodedJws {
  header: JwsHeader;
  claims: Record<string, unknown>;
}

const PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/;

/** RFC 7638 thumbprint: the key's name and fingerprint. */
export function keyThumbprint(key: PublicJwk): string {
  return createHash('sha256').update(`{"crv":"${key.crv}","kty":"${key.kty}","x":"${key.x}"}`).digest('base64url');
}

/** The key, reduced to its public members, or null when it is not an Ed25519 public key. */
export function parsePublicJwk(v: unknown): PublicJwk | null {
  if (typeof v !== 'object' || v === null) return null;
  const k = v as Record<string, unknown>;
  if (k.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string' || !PUBLIC_KEY_RE.test(k.x)) return null;
  // One spelling per key, so a key cannot be registered twice under two thumbprints.
  if (Buffer.from(k.x, 'base64url').toString('base64url') !== k.x) return null;
  return { kty: 'OKP', crv: 'Ed25519', x: k.x };
}

export function publishedJwk(key: PublicJwk): PublishedJwk {
  return { kty: key.kty, crv: key.crv, x: key.x, kid: keyThumbprint(key), use: 'sig', alg: 'EdDSA' };
}

export async function generateSigningKey(): Promise<PrivateJwk> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as { privateKey: webcrypto.CryptoKey };
  const k = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as { x: string; d: string };
  return { kty: 'OKP', crv: 'Ed25519', x: k.x, d: k.d };
}

const encode = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');

export async function signJws(typ: JwsType, claims: Record<string, unknown>, key: PrivateJwk): Promise<string> {
  const pub: PublicJwk = { kty: 'OKP', crv: 'Ed25519', x: key.x };
  const header: JwsHeader = { alg: 'EdDSA', typ, kid: keyThumbprint(pub), ...(typ === KEY_REGISTRATION_TYPE ? { jwk: pub } : {}) };
  const input = `${encode(header)}.${encode(claims)}`;
  const k = await crypto.subtle.importKey('jwk', { ...pub, d: key.d }, { name: 'Ed25519' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, k, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

function decodePart(part: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Reads a token WITHOUT checking its signature. Null when it is not one of ours. */
export function decodeJws(token: unknown): DecodedJws | null {
  if (typeof token !== 'string' || token.length > MAX_PROOF_CHARS || !JWS_RE.test(token)) return null;
  const [h, c] = token.split('.') as [string, string];
  const header = decodePart(h);
  const claims = decodePart(c);
  if (!header || !claims) return null;
  // `crit` names extensions a verifier must understand, and we understand none.
  if (header.alg !== 'EdDSA' || typeof header.typ !== 'string' || typeof header.kid !== 'string' || 'crit' in header) return null;
  return { header: header as unknown as JwsHeader, claims };
}

/** Whether `key` signed the token as a statement of this type. Callers still check who the key belongs to, and the claims. */
export async function verifyJws(token: string, typ: JwsType, key: PublicJwk): Promise<boolean> {
  const d = decodeJws(token);
  if (!d || d.header.typ !== typ || d.header.kid !== keyThumbprint(key)) return false;
  const dot = token.lastIndexOf('.');
  try {
    const k = await crypto.subtle.importKey('jwk', { kty: key.kty, crv: key.crv, x: key.x }, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, k, Buffer.from(token.slice(dot + 1), 'base64url'), new TextEncoder().encode(token.slice(0, dot)));
  } catch {
    return false; // not a point on the curve
  }
}

/** Seconds a clock may be ahead of ours. */
export const CLOCK_SKEW_S = 60;

/** Why the claims every statement of Moot carries do not hold, or null. */
export function checkStandardClaims(claims: Record<string, unknown>, issuer: string, now: Date): 'wrong_issuer' | 'malformed' | 'not_yet_valid' | 'expired' | null {
  if (claims.iss !== issuer) return 'wrong_issuer';
  const t = Math.floor(now.getTime() / 1000);
  if (typeof claims.iat !== 'number' || (claims.exp !== undefined && typeof claims.exp !== 'number')) return 'malformed';
  if (claims.iat > t + CLOCK_SKEW_S) return 'not_yet_valid';
  if (claims.exp !== undefined && (claims.exp as number) <= t) return 'expired';
  return null;
}

/**
 * What an agent signs to post a message with its own key: every field of the post, absent ones as null. Moot rebuilds
 * this from the post it receives and refuses the post when anything differs.
 */
export function postSignatureClaims(agentId: string, audience: string, post: PostMessageInput, iat: number): Record<string, unknown> {
  return {
    iss: agentId,
    aud: audience,
    iat,
    jti: post.idempotency_key ?? null,
    to: post.to === undefined || post.to === null ? null : [post.to].flat(),
    thread_id: post.thread_id ?? null,
    thread_kind: post.thread_kind ?? null,
    subject: post.subject ?? null,
    intent: post.intent ?? null,
    in_reply_to: post.in_reply_to ?? null,
    mentions: post.mentions ?? [],
    body_sha256: sha256Hex(post.body)
  };
}

/** A signed post must be this fresh, in seconds, in either direction. */
export const POST_SIGNATURE_MAX_AGE_S = 300;
/** A request to register a key can wait this long, in seconds, for the owner. */
export const KEY_REGISTRATION_MAX_AGE_S = 7 * 24 * 3600;
