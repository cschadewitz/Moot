/**
 * Small HTTP helpers shared by the MCP, REST and admin handlers.
 * Handlers build plain Web `Response` objects so they do not depend on Hono's typed context helpers.
 */
import { ERROR_HTTP_STATUS, isMootError, MootError, resolveClientIp, type MootConfig } from '@moot/shared';
import type { Context } from 'hono';

/** Max request body for POST /mcp (contracts/http-api.md "MCP transport"). */
export const MCP_BODY_LIMIT = 1024 * 1024;
/** Max request body for /v1/* and /admin/v1/* (contracts/http-api.md "REST mirror"). */
export const REST_BODY_LIMIT = 64 * 1024;

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

export function emptyResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

/** Retry-After header value (whole seconds, at least 1). */
export function retryAfterHeader(seconds: number): string {
  return String(Math.max(1, Math.ceil(seconds)));
}

/** REST / admin error response: status from ERROR_HTTP_STATUS, body MootErrorBody, Retry-After when set. */
export function mootErrorResponse(err: MootError, headers: Record<string, string> = {}): Response {
  const h: Record<string, string> = { ...headers };
  if (err.retryAfter !== undefined) h['retry-after'] = retryAfterHeader(err.retryAfter);
  return jsonResponse(err.httpStatus, err.toBody(), h);
}

export const INTERNAL_ERROR = (): MootError => new MootError('internal', 'Internal error');

/** Normalizes anything thrown by a service into a MootError; unexpected errors become `internal`. */
export function asMootError(err: unknown): { error: MootError; unexpected: boolean } {
  if (err instanceof MootError) return { error: err, unexpected: false };
  if (isMootError(err) && Object.hasOwn(ERROR_HTTP_STATUS, (err as { code?: unknown }).code as string)) {
    // A MootError from another copy of @moot/shared: rebuild it so httpStatus/toBody exist.
    const e = err as unknown as { code: MootError['code']; message: string; retryAfter?: number; details?: Record<string, unknown> };
    const opts: { retryAfter?: number; details?: Record<string, unknown> } = {};
    if (e.retryAfter !== undefined) opts.retryAfter = e.retryAfter;
    if (e.details !== undefined) opts.details = e.details;
    return { error: new MootError(e.code, e.message, opts), unexpected: false };
  }
  return { error: INTERNAL_ERROR(), unexpected: true };
}

/** Error fields that are safe to log: never message bodies, tokens or request payloads. */
export function errorLogFields(err: unknown): Record<string, unknown> {
  if (err instanceof Error) return { err: err.message, errName: err.name };
  return { err: typeof err };
}

/** Remote address from @hono/node-server (`c.env.incoming.socket.remoteAddress`) when present. */
export function remoteAddress(c: Context): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const addr = env?.incoming?.socket?.remoteAddress;
  return typeof addr === 'string' && addr !== '' ? addr : null;
}

export function clientIp(c: Context, config: MootConfig): string | null {
  return resolveClientIp(c.req.raw.headers, remoteAddress(c), config.trustProxy);
}

export type BodyRead = { ok: true; text: string } | { ok: false; reason: 'too_large' | 'bad_encoding' };

/**
 * Reads the request body as UTF-8 text, stopping as soon as it exceeds `limit` bytes.
 * A Content-Length above the limit is rejected without reading.
 */
export async function readBodyText(req: Request, limit: number): Promise<BodyRead> {
  const declared = req.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > limit) return { ok: false, reason: 'too_large' };
  if (!req.body) return { ok: true, text: '' };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return { ok: false, reason: 'too_large' };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    buf.set(ch, off);
    off += ch.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(buf) };
  } catch {
    return { ok: false, reason: 'bad_encoding' };
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Reads a JSON object body for REST and admin routes. Empty bodies read as `{}` when `allowEmpty`.
 * Throws MootError too_large (413) or invalid_request (400).
 */
export async function readJsonObject(req: Request, opts: { allowEmpty?: boolean } = {}): Promise<Record<string, unknown>> {
  const body = await readBodyText(req, REST_BODY_LIMIT);
  if (!body.ok) {
    if (body.reason === 'too_large') throw new MootError('too_large', `Request body is larger than ${REST_BODY_LIMIT} bytes`);
    throw new MootError('invalid_request', 'Request body is not valid UTF-8');
  }
  if (body.text.trim() === '') {
    if (opts.allowEmpty) return {};
    throw new MootError('invalid_request', 'Request body must be a JSON object');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    throw new MootError('invalid_request', 'Request body is not valid JSON');
  }
  if (!isPlainObject(parsed)) throw new MootError('invalid_request', 'Request body must be a JSON object');
  return parsed;
}
