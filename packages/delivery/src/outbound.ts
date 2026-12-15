/**
 * One outbound POST, through safeFetch or the fetchImpl test hook, reduced to an outcome the
 * dispatcher and the events service can classify. Never logs or returns secrets.
 */
import { LIMITS, type MootConfig } from '@moot/shared';
import {
  checkCallbackUrl,
  DEFAULT_MAX_RESPONSE_BYTES,
  isSafeFetchError,
  reasonForErrorCode,
  safeFetch,
  type ResolvedAddress,
  type SafeFetchReason
} from './safe-fetch.js';

export type SendOutcome =
  | { kind: 'response'; status: number; headers: Headers; body: string }
  | { kind: 'error'; reason: SafeFetchReason; requestSent: boolean };

export type Sender = (url: string, init: { headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<SendOutcome>;

export interface SenderOptions {
  config: Pick<MootConfig, 'allowHttpCallbacks' | 'allowPrivateCallbacks'>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
}

/** Reasons that prove the request never left Moot (safe to retry even for claude_fire). */
const PRE_SEND: ReadonlySet<SafeFetchReason> = new Set(['invalid_url', 'blocked_address', 'dns_error', 'connection_refused', 'tls_error']);
// Note: with a fetchImpl an abort or timeout is treated as "may have been sent".

async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > max) {
        chunks.push(value.subarray(0, max - size));
        size = max;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      size += value.length;
    }
  } catch {
    /* a broken body after the status line still counts as a response */
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createSender(opts: SenderOptions): Sender {
  const timeoutMs = opts.timeoutMs ?? LIMITS.webhookTimeoutMs;
  const policy = { allowHttp: opts.config.allowHttpCallbacks, allowPrivate: opts.config.allowPrivateCallbacks };
  return async (url, init) => {
    const headers = { ...init.headers, 'content-type': 'application/json' };
    if (opts.fetchImpl) {
      try {
        checkCallbackUrl(url, policy);
      } catch (e) {
        if (isSafeFetchError(e)) return { kind: 'error', reason: e.reason, requestSent: false };
        throw e;
      }
      try {
        const res = await opts.fetchImpl(url, {
          method: 'POST',
          headers,
          body: init.body,
          redirect: 'manual',
          signal: init.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), init.signal]) : AbortSignal.timeout(timeoutMs)
        });
        const body = await readCapped(res, DEFAULT_MAX_RESPONSE_BYTES);
        return { kind: 'response', status: res.status, headers: res.headers, body };
      } catch (e) {
        if (isSafeFetchError(e)) return { kind: 'error', reason: e.reason, requestSent: e.requestSent };
        const name = (e as { name?: string }).name;
        let reason: SafeFetchReason;
        if (init.signal?.aborted) reason = 'aborted';
        else if (name === 'TimeoutError' || name === 'AbortError') reason = 'timeout';
        else reason = reasonForErrorCode((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code);
        return { kind: 'error', reason, requestSent: !PRE_SEND.has(reason) };
      }
    }
    try {
      const res = await safeFetch(
        url,
        { method: 'POST', headers, body: init.body, ...(init.signal ? { signal: init.signal } : {}) },
        { ...policy, timeoutMs, ...(opts.resolve ? { resolve: opts.resolve } : {}) }
      );
      const body = res.body ? await res.text() : '';
      return { kind: 'response', status: res.status, headers: res.headers, body };
    } catch (e) {
      if (isSafeFetchError(e)) return { kind: 'error', reason: e.reason, requestSent: e.requestSent };
      return { kind: 'error', reason: 'network_error', requestSent: true };
    }
  };
}
