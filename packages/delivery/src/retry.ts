/**
 * Retry classification and backoff for wakes (contracts/events-and-wake.md "Wake dispatcher").
 */
import type { SendOutcome } from './outbound.js';

/** Delay after attempt n (1-based) failed. After the 6th failed attempt the row is dead. */
export const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000] as const;
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;

/** A 429 with Retry-After consumes at most one attempt per this window. */
export const RATE_LIMIT_ATTEMPT_WINDOW_MS = 60 * 60 * 1000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

const PERMANENT_STATUS = new Set([400, 401, 403, 404, 410, 413, 422]);
const TRANSIENT_STATUS = new Set([408, 409, 425, 429]);

export type Verdict =
  | { kind: 'ok'; status: number }
  /** Retry later. retryAfterMs set for 429 with a usable Retry-After. */
  | { kind: 'transient'; status: number | null; error: string; retryAfterMs?: number }
  /** Never retry. gone = 410 (events: delete the subscription). */
  | { kind: 'permanent'; status: number | null; error: string; gone?: boolean };

/** Parse Retry-After (delta seconds or HTTP date) into a delay in ms, clamped to [1 s, 24 h]. */
export function parseRetryAfter(value: string | null | undefined, now: Date): number | undefined {
  if (value === null || value === undefined) return undefined;
  const v = value.trim();
  if (v === '') return undefined;
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else {
    const t = Date.parse(v);
    if (Number.isNaN(t)) return undefined;
    ms = t - now.getTime();
  }
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, ms));
}

/**
 * Classify one outbound attempt. `mayHaveFired` makes "network error after the request was sent"
 * permanent (claude_fire has no idempotency key, so a fire that may have succeeded is never repeated).
 */
export function classify(outcome: SendOutcome, now: Date, opts: { noRetryAfterSend?: boolean } = {}): Verdict {
  if (outcome.kind === 'error') {
    if (outcome.reason === 'blocked_address' || outcome.reason === 'invalid_url') {
      return { kind: 'permanent', status: null, error: outcome.reason };
    }
    if (opts.noRetryAfterSend && outcome.requestSent) {
      return { kind: 'permanent', status: null, error: `${outcome.reason}_after_send` };
    }
    return { kind: 'transient', status: null, error: outcome.reason };
  }
  const s = outcome.status;
  if (s >= 200 && s < 300) return { kind: 'ok', status: s };
  if (s >= 300 && s < 400) return { kind: 'permanent', status: s, error: 'redirect' };
  if (s === 429) {
    const retryAfterMs = parseRetryAfter(outcome.headers.get('retry-after'), now);
    return retryAfterMs === undefined
      ? { kind: 'transient', status: s, error: 'http_429' }
      : { kind: 'transient', status: s, error: 'http_429', retryAfterMs };
  }
  if (s === 410) return { kind: 'permanent', status: s, error: 'http_410', gone: true };
  if (PERMANENT_STATUS.has(s)) return { kind: 'permanent', status: s, error: `http_${s}` };
  if (TRANSIENT_STATUS.has(s) || s >= 500) return { kind: 'transient', status: s, error: `http_${s}` };
  if (s >= 400) return { kind: 'permanent', status: s, error: `http_${s}` };
  return { kind: 'transient', status: s, error: `http_${s}` };
}

/** Backoff delay for a batch whose highest attempt number (after this failure) is `attempt`. */
export function backoffMs(attempt: number): number {
  const i = Math.min(Math.max(attempt, 1), BACKOFF_MS.length) - 1;
  return BACKOFF_MS[i]!;
}
