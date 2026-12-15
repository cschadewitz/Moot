import { MootApiError, MootNetworkError, UsageError } from './errors.js';
import { VERSION } from './version.js';

export interface HttpClientOptions {
  /** Base URL of the Moot server, e.g. `https://moot.example.com` (a path prefix is kept). */
  url: string;
  /** Bearer token. Sent only in the Authorization header, never in a URL. */
  token: string;
  /** fetch implementation (default: the global fetch). */
  fetch?: typeof fetch;
  /** Default per-request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** User-Agent header (default `moot-cli/<version>`). */
  userAgent?: string;
}

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  /** JSON body. */
  body?: unknown;
  /** Overrides the client's default timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Validates and normalizes a base URL: http(s) only, no credentials, no trailing slash. */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UsageError(`Invalid Moot URL "${trimmed}": expected an absolute http(s) URL such as https://moot.example.com`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UsageError(`Invalid Moot URL: protocol must be http or https, got ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new UsageError('Invalid Moot URL: do not put credentials in the URL; use a token instead');
  }
  if (parsed.search || parsed.hash) {
    throw new UsageError('Invalid Moot URL: it must not contain a query string or fragment');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

/** Minimal JSON-over-HTTP client with Moot error mapping. Shared by MootClient and MootAdminClient. */
export class HttpClient {
  readonly baseUrl: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #userAgent: string;

  constructor(opts: HttpClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.url);
    if (!opts.token) throw new UsageError('A bearer token is required');
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#userAgent = opts.userAgent ?? `moot-cli/${VERSION}`;
  }

  /** Performs a request and returns the parsed JSON body (undefined for 204 / empty bodies). */
  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
      accept: 'application/json',
      'user-agent': this.#userAgent
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const timeoutMs = opts.timeoutMs ?? this.#timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const origin = url.origin;

    let res: Response;
    let text: string;
    try {
      // Redirects are not followed so the bearer token is never replayed to another location.
      res = await this.#fetch(url, { method, headers, body, signal, redirect: 'manual' });
      text = await res.text();
    } catch (err) {
      throw toNetworkError(err, origin, timeoutMs, timeout.aborted);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      throw new MootApiError(
        res.status,
        'redirect',
        `Server answered ${res.status} with a redirect${location ? ` to ${location}` : ''}; set the Moot URL to the final address`
      );
    }

    let parsed: unknown = undefined;
    let parseFailed = false;
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parseFailed = true;
      }
    }

    if (res.ok) {
      if (parseFailed) throw new MootApiError(res.status, 'invalid_response', `Server answered ${res.status} with a body that is not JSON`);
      return parsed as T;
    }
    throw toApiError(res, parsed);
  }
}

function toApiError(res: Response, parsed: unknown): MootApiError {
  const headerRetry = Number(res.headers.get('retry-after'));
  const retryFromHeader = Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : undefined;
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
  if (error && typeof error.code === 'string') {
    const message = typeof error.message === 'string' ? error.message : res.statusText || `HTTP ${res.status}`;
    const retryAfter = typeof error.retry_after === 'number' ? error.retry_after : retryFromHeader;
    const opts: { retryAfter?: number; details?: Record<string, unknown> } = {};
    if (retryAfter !== undefined) opts.retryAfter = retryAfter;
    if (isRecord(error.details)) opts.details = error.details;
    return new MootApiError(res.status, error.code, message, opts);
  }
  const opts = retryFromHeader !== undefined ? { retryAfter: retryFromHeader } : {};
  return new MootApiError(res.status, `http_${res.status}`, `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`, opts);
}

function toNetworkError(err: unknown, origin: string, timeoutMs: number, timedOut: boolean): MootNetworkError {
  if (timedOut || (err instanceof Error && err.name === 'TimeoutError')) {
    return new MootNetworkError(`Request to ${origin} timed out after ${Math.round(timeoutMs / 1000)} s`, { cause: err });
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return new MootNetworkError(`Request to ${origin} was aborted`, { cause: err });
  }
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : undefined;
  const causeCode: unknown = cause ? (cause as Error & { code?: unknown }).code : undefined;
  const code = typeof causeCode === 'string' ? causeCode : undefined;
  const detail = code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
  return new MootNetworkError(`Could not reach Moot at ${origin}: ${detail}`, { cause: err });
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
