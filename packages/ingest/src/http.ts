import type { Context } from 'hono';
import { resolveClientIp } from '@moot/shared';

/** Payload limits (bytes). Anything larger is refused with 413 before it is parsed. */
export const BODY_LIMITS = {
  /** Slack events, GitHub webhooks and json_hmac email relays. */
  json: 1024 * 1024,
  /** SendGrid Inbound Parse posts attachments too; they are ignored but must be read. */
  sendgrid: 10 * 1024 * 1024
} as const;

/**
 * Read the raw request body as bytes, refusing anything over `limit`.
 * Signatures are always computed over these exact bytes, before any parsing.
 */
export async function readRawBody(req: Request, limit: number): Promise<Uint8Array | 'too_large'> {
  const declared = req.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) return 'too_large';
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return 'too_large';
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const utf8 = new TextDecoder('utf-8');

export function decodeUtf8(bytes: Uint8Array): string {
  return utf8.decode(bytes);
}

/** Parse a JSON object; null for anything that is not a JSON object. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Client IP for audit (hashed by the audit log). Works under @hono/node-server and in tests. */
export function clientIp(c: Context, trustProxy: boolean | number): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const remote = env?.incoming?.socket?.remoteAddress ?? null;
  return resolveClientIp(c.req.raw.headers, remote, trustProxy);
}

/** Generic rejection bodies: they never say which check failed. */
const GENERIC = {
  400: { code: 'invalid_request', message: 'Malformed request' },
  401: { code: 'unauthorized', message: 'Unauthorized' },
  403: { code: 'forbidden', message: 'Forbidden' },
  404: { code: 'not_found', message: 'Not found' },
  413: { code: 'too_large', message: 'Payload too large' },
  429: { code: 'rate_limited', message: 'Try again later' },
  503: { code: 'unavailable', message: 'Try again later' }
} as const;

export type ErrorStatus = keyof typeof GENERIC;

export function errorResponse(status: ErrorStatus, retryAfter?: number): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=UTF-8' };
  if (retryAfter !== undefined && retryAfter > 0) headers['retry-after'] = String(Math.ceil(retryAfter));
  return new Response(JSON.stringify({ error: GENERIC[status] }), { status, headers });
}

/** 200 with `{ ok }`: accepted, ignored or duplicate (`true`); dropped after verification (`false`). */
export function okResponse(ok = true): Response {
  return new Response(JSON.stringify({ ok }), { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' } });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8' } });
}
