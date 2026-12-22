/**
 * Application error model. Services throw MootError; the API layer maps it to
 * REST (status + JSON body) or to an MCP tool result with isError=true.
 * See contracts/http-api.md "Errors".
 */

export type MootErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'forbidden'
  | 'insufficient_scope'
  | 'read_only_agent'
  | 'agent_paused'
  | 'unknown_agent'
  | 'not_found'
  | 'not_participant'
  | 'too_large'
  | 'too_many_recipients'
  | 'rate_limited'
  | 'hop_limit_reached'
  | 'thread_limit_reached'
  | 'thread_closed'
  | 'secret_detected'
  | 'conflict'
  | 'unavailable'
  | 'internal';

export const ERROR_HTTP_STATUS: Record<MootErrorCode, number> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  insufficient_scope: 403,
  read_only_agent: 403,
  agent_paused: 403,
  unknown_agent: 404,
  not_found: 404,
  not_participant: 403,
  too_large: 413,
  too_many_recipients: 400,
  rate_limited: 429,
  hop_limit_reached: 409,
  thread_limit_reached: 409,
  thread_closed: 409,
  secret_detected: 422,
  conflict: 409,
  unavailable: 503,
  internal: 500
};

export interface MootErrorBody {
  error: {
    code: MootErrorCode;
    message: string;
    /** Seconds; present for rate_limited. */
    retry_after?: number;
    details?: Record<string, unknown>;
  };
}

export class MootError extends Error {
  readonly code: MootErrorCode;
  readonly retryAfter?: number;
  readonly details?: Record<string, unknown>;

  constructor(code: MootErrorCode, message: string, opts: { retryAfter?: number; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = 'MootError';
    this.code = code;
    if (opts.retryAfter !== undefined) this.retryAfter = opts.retryAfter;
    if (opts.details !== undefined) this.details = opts.details;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  toBody(): MootErrorBody {
    const body: MootErrorBody = { error: { code: this.code, message: this.message } };
    if (this.retryAfter !== undefined) body.error.retry_after = this.retryAfter;
    if (this.details !== undefined) body.error.details = this.details;
    return body;
  }
}

export function isMootError(e: unknown): e is MootError {
  return e instanceof MootError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'MootError');
}

/**
 * JSON-RPC protocol error (MCP layer). Used for protocol methods such as events/*.
 * Tool-level failures are NOT JSON-RPC errors; they are tool results with isError=true.
 */
export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  /** Optional HTTP status the transport should use (default 200). e.g. 403 for insufficient_scope. */
  readonly httpStatus?: number;
  constructor(code: number, message: string, data?: unknown, httpStatus?: number) {
    super(message);
    this.name = 'JsonRpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

/** JSON-RPC / MCP error codes used by Moot. See contracts/events-and-wake.md. */
export const RPC = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** OpenAI's MCP Events guide uses -32015 for CallbackEndpointError (SEP-3415 lists -32027). Moot follows OpenAI. */
  CallbackEndpointError: -32015,
  HeaderMismatch: -32020,
  UnsupportedProtocolVersion: -32022,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026
} as const;
