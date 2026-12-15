/**
 * SSRF-safe outbound HTTP for callbacks and wakes (contracts/events-and-wake.md "SSRF-safe fetch").
 *
 * - Static URL policy: http(s) only (http only when allowed), no userinfo, at most 2048 characters.
 * - Resolves the hostname and rejects it when any resolved address is not globally routable,
 *   unless private callbacks are allowed (dev only).
 * - Connects to the validated address while sending the original Host header and TLS SNI
 *   (node:http / node:https with a pinned `lookup`, so a second DNS answer cannot redirect the connection).
 * - Never follows redirects: a 3xx response is returned as is and callers treat it as a failure.
 * - Overall timeout (default 10 s) and a response body cap (default 64 KiB, extra bytes are dropped).
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { LIMITS } from '@moot/shared';

export type SafeFetchReason =
  | 'invalid_url'
  | 'blocked_address'
  | 'dns_error'
  | 'connection_refused'
  | 'timeout'
  | 'tls_error'
  | 'network_error'
  | 'aborted';

export class SafeFetchError extends Error {
  readonly reason: SafeFetchReason;
  /** True when the request may have reached the server (connection established and request written). */
  readonly requestSent: boolean;
  readonly code: string | undefined;
  constructor(reason: SafeFetchReason, message: string, opts: { requestSent?: boolean; code?: string } = {}) {
    super(message);
    this.name = 'SafeFetchError';
    this.reason = reason;
    this.requestSent = opts.requestSent ?? false;
    this.code = opts.code;
  }
}

export function isSafeFetchError(e: unknown): e is SafeFetchError {
  return e instanceof SafeFetchError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'SafeFetchError');
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface SafeFetchOptions {
  /** Allow addresses that are not globally routable (config.allowPrivateCallbacks). Default false. */
  allowPrivate?: boolean;
  /** Allow http:// URLs (config.allowHttpCallbacks). Default false. */
  allowHttp?: boolean;
  /** Overall timeout in ms (connect, response and body). Default 10 000. */
  timeoutMs?: number;
  /** Response body cap in bytes. Default 64 KiB. */
  maxResponseBytes?: number;
  /** DNS resolver (test hook). Default: node:dns lookup with all addresses. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Extra trusted CA certificates (PEM) for https, replacing the default bundle (tests, private PKI). */
  ca?: string | Buffer | Array<string | Buffer>;
}

export interface SafeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

export const MAX_CALLBACK_URL_LENGTH = 2048;
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// Address policy
// ---------------------------------------------------------------------------

const BLOCKED_V4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '255.255.255.255/32'
].map((c) => ipaddr.IPv4.parseCIDR(c));

/** IPv6 ranges rejected outright (contract list plus documentation, discard, IPv4-compatible and site-local). */
const BLOCKED_V6 = [
  '::/128',
  '::1/128',
  '::/96', // deprecated IPv4-compatible addresses
  'fc00::/7',
  'fe80::/10',
  'fec0::/10', // deprecated site-local
  'ff00::/8',
  '2001:db8::/32', // documentation
  '100::/64' // discard-only
].map((c) => ipaddr.IPv6.parseCIDR(c));

/** IPv6 ranges that embed an IPv4 address in their last 32 bits: judged by that IPv4 address. */
const EMBEDDED_V4_96 = ['::ffff:0:0/96', '64:ff9b::/96'].map((c) => ipaddr.IPv6.parseCIDR(c));
const NAT64_LOCAL = ipaddr.IPv6.parseCIDR('64:ff9b:1::/48');
const SIX_TO_FOUR = ipaddr.IPv6.parseCIDR('2002::/16');

function v4Blocked(a: ipaddr.IPv4): boolean {
  return BLOCKED_V4.some((r) => a.match(r));
}

/**
 * True when the address is not globally routable (or not an IP at all) and must not be contacted
 * unless private callbacks are allowed.
 */
export function isBlockedAddress(address: string): boolean {
  const raw = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  if (!ipaddr.isValid(raw)) return true;
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(raw);
  } catch {
    return true;
  }
  if (parsed.kind() === 'ipv4') return v4Blocked(parsed as ipaddr.IPv4);
  const v6 = parsed as ipaddr.IPv6;
  for (const r of EMBEDDED_V4_96) {
    if (v6.match(r)) {
      const b = v6.toByteArray();
      return v4Blocked(new ipaddr.IPv4(b.slice(12, 16)));
    }
  }
  if (v6.match(SIX_TO_FOUR)) {
    const b = v6.toByteArray();
    return v4Blocked(new ipaddr.IPv4(b.slice(2, 6)));
  }
  if (v6.match(NAT64_LOCAL)) return true;
  return BLOCKED_V6.some((r) => v6.match(r));
}

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

export interface UrlPolicy {
  allowHttp?: boolean;
  allowPrivate?: boolean;
}

/** Hostname without IPv6 brackets. */
function bareHost(u: URL): string {
  const h = u.hostname;
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

/**
 * Static checks that need no DNS: scheme, userinfo, length, and (when the host is an IP literal)
 * the address policy. Returns the parsed URL or throws SafeFetchError('invalid_url' | 'blocked_address').
 */
export function checkCallbackUrl(input: string | URL, policy: UrlPolicy = {}): URL {
  const text = typeof input === 'string' ? input : input.toString();
  if (text.length > MAX_CALLBACK_URL_LENGTH) throw new SafeFetchError('invalid_url', `URL longer than ${MAX_CALLBACK_URL_LENGTH} characters`);
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new SafeFetchError('invalid_url', 'URL is not valid');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && policy.allowHttp)) {
    throw new SafeFetchError('invalid_url', policy.allowHttp ? 'URL must use http or https' : 'URL must use https');
  }
  if (u.username !== '' || u.password !== '') throw new SafeFetchError('invalid_url', 'URL must not contain credentials');
  const host = bareHost(u);
  if (host === '') throw new SafeFetchError('invalid_url', 'URL has no host');
  if (isIP(host) !== 0 && !policy.allowPrivate && isBlockedAddress(host)) {
    throw new SafeFetchError('blocked_address', 'URL points to a non-public address');
  }
  return u;
}

async function defaultResolve(hostname: string): Promise<ResolvedAddress[]> {
  const res = await dnsLookup(hostname, { all: true, verbatim: true });
  return res.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
}

function dnsErrorReason(code: string | undefined): SafeFetchReason {
  return code === 'ETIMEOUT' ? 'timeout' : 'dns_error';
}

/**
 * Resolve the URL's host and apply the address policy. Returns the address to connect to.
 * IP-literal hosts are returned as is (already checked by checkCallbackUrl).
 */
export async function resolveCallbackHost(u: URL, opts: SafeFetchOptions = {}): Promise<ResolvedAddress> {
  const host = bareHost(u);
  const literal = isIP(host);
  if (literal !== 0) {
    if (!opts.allowPrivate && isBlockedAddress(host)) throw new SafeFetchError('blocked_address', 'URL points to a non-public address');
    return { address: host, family: literal === 6 ? 6 : 4 };
  }
  let addrs: ResolvedAddress[];
  try {
    addrs = await (opts.resolve ?? defaultResolve)(host);
  } catch (e) {
    const code = (e as { code?: string }).code;
    throw new SafeFetchError(dnsErrorReason(code), 'DNS lookup failed', code !== undefined ? { code } : {});
  }
  if (addrs.length === 0) throw new SafeFetchError('dns_error', 'DNS lookup returned no addresses');
  if (!opts.allowPrivate && addrs.some((a) => isBlockedAddress(a.address))) {
    throw new SafeFetchError('blocked_address', 'URL resolves to a non-public address');
  }
  // Prefer IPv4 (more often reachable from containers), else the first answer.
  const chosen = addrs.find((a) => a.family === 4) ?? addrs[0]!;
  return chosen;
}

/** Map a socket / TLS / parser error code to a reason. */
export function reasonForErrorCode(code: string | undefined): SafeFetchReason {
  if (!code) return 'network_error';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') return 'timeout';
  if (code === 'ENOTFOUND' || code.startsWith('EAI_')) return 'dns_error';
  if (code === 'EPROTO' || /CERT|SSL|TLS/.test(code)) return 'tls_error';
  return 'network_error';
}

function pinnedLookup(addr: ResolvedAddress): LookupFunction {
  return ((_hostname: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options && options.all) cb(null, [{ address: addr.address, family: addr.family }]);
    else cb(null, addr.address, addr.family);
  }) as unknown as LookupFunction;
}

function toHeaders(raw: string[]): Headers {
  const h = new Headers();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try {
      h.append(raw[i]!, raw[i + 1]!);
    } catch {
      /* skip headers the Fetch API rejects */
    }
  }
  return h;
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

/**
 * SSRF-safe fetch. Returns a Web `Response` (body already read, capped). Throws SafeFetchError for
 * policy violations, DNS, connection, TLS and timeout failures. 3xx responses are returned, not followed.
 */
export async function safeFetch(input: string | URL, init: SafeFetchInit = {}, opts: SafeFetchOptions = {}): Promise<Response> {
  const u = checkCallbackUrl(input, opts);
  const timeoutMs = opts.timeoutMs ?? LIMITS.webhookTimeoutMs;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const deadline = Date.now() + timeoutMs;

  const addr = await withDeadline(resolveCallbackHost(u, opts), deadline, init.signal);

  const isHttps = u.protocol === 'https:';
  const host = bareHost(u);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) {
    if (k.toLowerCase() === 'host' || k.toLowerCase() === 'connection') continue;
    headers[k] = v;
  }
  const body = init.body === undefined ? undefined : typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body);
  if (body !== undefined) headers['content-length'] = String(body.length);
  headers['connection'] = 'close';

  const reqOpts: https.RequestOptions = {
    protocol: u.protocol,
    hostname: host,
    port: u.port === '' ? (isHttps ? 443 : 80) : Number(u.port),
    path: `${u.pathname}${u.search}`,
    method: init.method ?? 'GET',
    headers,
    agent: false,
    lookup: pinnedLookup(addr)
  };
  if (isHttps && isIP(host) === 0) reqOpts.servername = host;
  if (isHttps && opts.ca !== undefined) reqOpts.ca = opts.ca;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let connected = false;
    let finished = false;
    const sent = (): boolean => connected && finished;
    const fail = (err: SafeFetchError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const remaining = Math.max(1, deadline - Date.now());
    const timer = setTimeout(() => {
      const err = new SafeFetchError('timeout', `request timed out after ${timeoutMs} ms`, { requestSent: sent() });
      fail(err);
      req.destroy(err);
    }, remaining);
    const onAbort = (): void => {
      const err = new SafeFetchError('aborted', 'request aborted', { requestSent: sent() });
      fail(err);
      req.destroy(err);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', onAbort);
    };
    if (init.signal?.aborted) {
      clearTimeout(timer);
      reject(new SafeFetchError('aborted', 'request aborted'));
      return;
    }
    init.signal?.addEventListener('abort', onAbort, { once: true });

    const mod = isHttps ? https : http;
    const req = mod.request(reqOpts, (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (status < 200 || status > 599) {
          reject(new SafeFetchError('network_error', `invalid HTTP status ${status}`, { requestSent: true }));
          return;
        }
        const buf = Buffer.concat(chunks);
        resolve(
          new Response(NULL_BODY_STATUS.has(status) ? null : buf, {
            status,
            statusText: res.statusMessage ?? '',
            headers: toHeaders(res.rawHeaders)
          })
        );
      };
      res.on('data', (chunk: Buffer) => {
        if (truncated) return;
        if (size + chunk.length > maxBytes) {
          chunks.push(chunk.subarray(0, maxBytes - size));
          size = maxBytes;
          truncated = true;
          finish();
          res.destroy();
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      res.on('end', finish);
      res.on('error', (e: NodeJS.ErrnoException) => {
        if (truncated) return;
        fail(new SafeFetchError(reasonForErrorCode(e.code), 'error while reading the response', { requestSent: true, ...(e.code ? { code: e.code } : {}) }));
      });
      res.on('close', () => {
        if (!truncated && !res.complete) fail(new SafeFetchError('network_error', 'response closed early', { requestSent: true }));
      });
    });
    req.on('socket', (socket) => {
      socket.once(isHttps ? 'secureConnect' : 'connect', () => {
        connected = true;
      });
    });
    req.on('finish', () => {
      finished = true;
    });
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (isSafeFetchError(e)) {
        fail(e);
        return;
      }
      fail(new SafeFetchError(reasonForErrorCode(e.code), e.code ? `request failed (${e.code})` : 'request failed', { requestSent: sent(), ...(e.code ? { code: e.code } : {}) }));
    });
    req.end(body);
  });
}

async function withDeadline<T>(p: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SafeFetchError('timeout', 'DNS lookup timed out')), Math.max(1, deadline - Date.now()));
        if (signal) {
          onAbort = () => reject(new SafeFetchError('aborted', 'request aborted'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** A fetch-shaped function bound to options, e.g. for packages that want `typeof fetch`-like calls. */
export function createSafeFetch(opts: SafeFetchOptions): (input: string | URL, init?: SafeFetchInit) => Promise<Response> {
  return (input, init) => safeFetch(input, init, opts);
}
