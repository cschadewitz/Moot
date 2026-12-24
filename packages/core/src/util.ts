import { MootError, type Queryable } from '@moot/shared';

/** ISO 8601 UTC with Z, or null. pg returns timestamptz as Date. */
export function iso(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return new Date(v).toISOString();
}

export function isoReq(v: Date | string): string {
  return new Date(v).toISOString();
}

export function invalid(message: string, details?: Record<string, unknown>): MootError {
  return new MootError('invalid_request', message, details ? { details } : {});
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Input objects: undefined/null means "no arguments"; anything else must be an object. */
export function asInput(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (!isPlainObject(v)) throw invalid('Arguments must be a JSON object');
  return v;
}

/**
 * Optional integer. Accepts numbers and decimal strings (query-string values).
 * Returns undefined when absent (undefined or null).
 */
export function optInt(v: unknown, name: string, min: number, max: number = Number.MAX_SAFE_INTEGER): number | undefined {
  if (v === undefined || v === null) return undefined;
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^-?\d{1,16}$/.test(v.trim())) n = Number(v.trim());
  else throw invalid(`${name} must be an integer`);
  if (!Number.isSafeInteger(n)) throw invalid(`${name} must be an integer`);
  if (n < min || n > max) throw invalid(`${name} must be between ${min} and ${max}`);
  return n;
}

/** Integer clamped into [min, max]; non-integers are rejected. */
export function optClampedInt(v: unknown, name: string, min: number, max: number): number | undefined {
  const n = optInt(v, name, Number.MIN_SAFE_INTEGER);
  if (n === undefined) return undefined;
  return Math.min(max, Math.max(min, n));
}

/** Optional finite number (or numeric string) clamped into [min, max]. */
export function optClampedNumber(v: unknown, name: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : Number.NaN;
  if (!Number.isFinite(n)) throw invalid(`${name} must be a number`);
  return Math.min(max, Math.max(min, n));
}

export function optBool(v: unknown, name: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  throw invalid(`${name} must be a boolean`);
}

export function optString(v: unknown, name: string, maxChars: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw invalid(`${name} must be a string`);
  if (charLength(v) > maxChars) throw invalid(`${name} must be at most ${maxChars} characters`);
  if (v.includes('\u0000')) throw invalid(`${name} must not contain NUL characters`);
  return v;
}

/** Length in Unicode code points. */
export function charLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** Two-key advisory lock namespaces (pg_advisory_xact_lock(int4, int4)). */
export const LOCK = {
  /** Per-sender post serialization: (LOCK.sender, hashtext(agent_id)). */
  sender: 72741,
  /** Global message insert serialization so commit order equals seq order: (LOCK.seq, 0). */
  seq: 72742,
  /** Settings against the writes that depend on them: (LOCK.settings, 0). Shared by writes, exclusive for a change. */
  settings: 72743,
  /** Checking and saving a display name: (LOCK.agentNames, 0). Taken before the agent row. */
  agentNames: 72744
} as const;

export async function lockSender(tx: Queryable, agentId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [LOCK.sender, agentId]);
}

export async function lockSeq(tx: Queryable): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1::int, 0)', [LOCK.seq]);
}

/**
 * Keeps settings as they are until the transaction ends. Anything that stores a decision based on a setting takes it,
 * then reads the setting. Order of locks: sender, settings, agent row, thread row, seq.
 */
export async function holdSettings(tx: Queryable): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock_shared($1::int, 0)', [LOCK.settings]);
}

/** For a change of settings: waits for the writes in progress, and holds back new ones until it commits. */
export async function lockSettings(tx: Queryable): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1::int, 0)', [LOCK.settings]);
}

export function errorCode(err: unknown): string {
  if (err instanceof MootError) return err.code;
  if (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'MootError') {
    return String((err as { code?: unknown }).code ?? 'internal');
  }
  return 'internal';
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Taken before a display name is checked and saved, so that two agents cannot get the same one at once. */
export async function lockAgentNames(tx: Queryable): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1::int, 0)', [LOCK.agentNames]);
}
