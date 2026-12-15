/**
 * Error types used by the Moot clients and the CLI, and the CLI exit codes (contracts/config.md):
 * 0 ok, 1 usage, 2 HTTP/API error, 3 network error.
 */

export const EXIT = {
  ok: 0,
  usage: 1,
  api: 2,
  network: 3
} as const;

/** Bad command-line usage or configuration (exit 1). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** The server answered with a non-success HTTP status (exit 2). */
export class MootApiError extends Error {
  /** HTTP status. */
  readonly status: number;
  /** Moot error code (`MootErrorCode`), or `http_<status>` / `redirect` / `invalid_response` for non-Moot answers. */
  readonly code: string;
  /** Seconds, from the error body or the Retry-After header. */
  readonly retryAfter?: number;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, opts: { retryAfter?: number; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = 'MootApiError';
    this.status = status;
    this.code = code;
    if (opts.retryAfter !== undefined) this.retryAfter = opts.retryAfter;
    if (opts.details !== undefined) this.details = opts.details;
  }
}

/** The server could not be reached, or the connection failed or timed out (exit 3). */
export class MootNetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MootNetworkError';
  }
}
