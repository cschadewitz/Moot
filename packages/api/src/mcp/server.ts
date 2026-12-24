/**
 * Hand-written MCP server: JSON-RPC 2.0 over Streamable HTTP, JSON responses only, stateless
 * (contracts/http-api.md "MCP transport"). No Mcp-Session-Id is issued; one sent by a client is ignored.
 */
import { MootError, newRequestId, RPC, type RequestContext, type Scope } from '@moot/shared';
import type { Context } from 'hono';
import { auditInsufficientScope, authenticate, hasScope, insufficientScopeChallenge, readOnlyAgentError } from '../auth.js';
import { asMootError, clientIp, errorLogFields, isPlainObject, jsonResponse, MCP_BODY_LIMIT, readBodyText } from '../http.js';
import { getOperation } from '../operations.js';
import type { ApiRuntime } from '../types.js';
import { parseInput } from '../validation.js';
import {
  FALLBACK_PROTOCOL_VERSION,
  isSupportedVersion,
  LIST_CACHE_SCOPE,
  LIST_TTL_MS,
  META_PROTOCOL_VERSION_KEY,
  META_SERVER_INFO_KEY,
  serverCapabilities,
  serverInfo,
  serverInstructions,
  SUPPORTED_PROTOCOL_VERSIONS
} from './protocol.js';
import { toolsFor } from './tools.js';

type RpcId = string | number | null;

interface RpcErrorResponse {
  jsonrpc: '2.0';
  id: RpcId;
  error: { code: number; message: string; data?: unknown };
}

export function rpcError(id: RpcId, code: number, message: string, data?: unknown): RpcErrorResponse {
  const error: RpcErrorResponse['error'] = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

/** Every result carries resultType "complete" (required by 2026-07-28, harmless before). */
function rpcResult(id: RpcId, result: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result: { ...result, resultType: 'complete' } };
}

const ok = (id: RpcId, result: Record<string, unknown>): Response => jsonResponse(200, rpcResult(id, result));
const err = (status: number, body: RpcErrorResponse, headers?: Record<string, string>): Response => jsonResponse(status, body, headers);

function isValidId(v: unknown): v is string | number {
  return typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
}

function unsupportedVersion(id: RpcId, requested: unknown): RpcErrorResponse {
  return rpcError(id, RPC.UnsupportedProtocolVersion, 'Unsupported protocol version', {
    supported: [...SUPPORTED_PROTOCOL_VERSIONS],
    requested
  });
}

const tooLarge = (): Response => err(413, rpcError(null, RPC.InvalidRequest, `Request body is larger than ${MCP_BODY_LIMIT} bytes`));

/** Method-not-allowed answer for GET and DELETE /mcp (no SSE stream, no sessions). */
export function mcpMethodNotAllowed(): Response {
  return jsonResponse(405, rpcError(null, -32000, 'Method not allowed: this server accepts POST only (stateless, no SSE stream)'), {
    allow: 'POST'
  });
}

const AGENT_MISMATCH_MESSAGE =
  'Forbidden: this address belongs to one agent and the credential belongs to another. Reconnect and choose the agent named in the address.';

function shorten(s: string, max = 100): string {
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

export async function handleMcp(c: Context, rt: ApiRuntime): Promise<Response> {
  const req = c.req.raw;
  const requestId = newRequestId();
  const ip = clientIp(c, rt.config);

  const declared = req.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MCP_BODY_LIMIT) return tooLarge();

  // An agent's own address, /mcp?agent=<id>, accepts only that agent's credentials.
  const addressedAgent = new URL(req.url).searchParams.get('agent') ?? undefined;
  const auth = await authenticate(rt, req.headers, ip, 'mcp', addressedAgent);
  if (!auth.ok) return auth.response;
  const principal = auth.principal;
  if (addressedAgent !== undefined && addressedAgent !== principal.agentId) {
    rt.logger.warn('mcp agent address mismatch', { requestId, agent: principal.agentId });
    return err(403, rpcError(null, RPC.Forbidden, AGENT_MISMATCH_MESSAGE, { reason: 'agent_mismatch' }));
  }

  const body = await readBodyText(req, MCP_BODY_LIMIT);
  if (!body.ok) return body.reason === 'too_large' ? tooLarge() : err(400, rpcError(null, RPC.ParseError, 'Parse error'));

  let msg: unknown;
  try {
    msg = JSON.parse(body.text);
  } catch {
    return err(400, rpcError(null, RPC.ParseError, 'Parse error'));
  }
  if (Array.isArray(msg)) return err(400, rpcError(null, RPC.InvalidRequest, 'Invalid Request: batches are not supported'));
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0') {
    const id = isPlainObject(msg) && isValidId(msg.id) ? msg.id : null;
    return err(400, rpcError(id, RPC.InvalidRequest, 'Invalid Request: expected a JSON-RPC 2.0 message'));
  }

  const hasId = Object.hasOwn(msg, 'id');
  const method = msg.method;
  if (method === undefined) {
    // A JSON-RPC response from the client. Moot never sends requests to clients, so accept and ignore it.
    if (hasId && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) return new Response(null, { status: 202 });
    return err(400, rpcError(isValidId(msg.id) ? msg.id : null, RPC.InvalidRequest, 'Invalid Request: method is required'));
  }
  if (typeof method !== 'string' || method === '') {
    return err(400, rpcError(isValidId(msg.id) ? msg.id : null, RPC.InvalidRequest, 'Invalid Request: method must be a string'));
  }
  if (hasId && !isValidId(msg.id)) {
    return err(400, rpcError(null, RPC.InvalidRequest, 'Invalid Request: id must be a string or a number'));
  }
  const id: RpcId = hasId ? (msg.id as string | number) : null;

  // Transport headers (2025-06-18+ and 2026-07-28).
  const headerVersion = req.headers.get('mcp-protocol-version');
  if (headerVersion !== null && !isSupportedVersion(headerVersion)) return err(400, unsupportedVersion(id, headerVersion));
  const headerMethod = req.headers.get('mcp-method');
  if (headerMethod !== null && headerMethod !== method) {
    return err(
      400,
      rpcError(id, RPC.HeaderMismatch, 'Header mismatch: the Mcp-Method header does not match the request method', {
        header: 'Mcp-Method'
      })
    );
  }

  // Notifications (no id): accepted, nothing to answer. Covers notifications/initialized.
  if (!hasId) return new Response(null, { status: 202 });

  const rawParams = msg.params;
  if (rawParams !== undefined && rawParams !== null && !isPlainObject(rawParams)) {
    return err(200, rpcError(id, RPC.InvalidParams, 'Invalid params: params must be an object'));
  }
  const params: Record<string, unknown> = isPlainObject(rawParams) ? rawParams : {};

  // Per-request protocol version (2026-07-28 stateless revision).
  const meta = params._meta;
  if (isPlainObject(meta) && Object.hasOwn(meta, META_PROTOCOL_VERSION_KEY)) {
    const requested = meta[META_PROTOCOL_VERSION_KEY];
    if (!isSupportedVersion(requested)) return err(200, unsupportedVersion(id, requested));
  }

  const ctx: RequestContext = { principal, channel: 'mcp', ip, requestId };
  rt.logger.debug('mcp request', { requestId, method: shorten(method), agent: principal.agentId });

  try {
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        return ok(id, {
          protocolVersion: isSupportedVersion(requested) ? requested : FALLBACK_PROTOCOL_VERSION,
          capabilities: serverCapabilities(),
          serverInfo: serverInfo(addressedAgent),
          instructions: serverInstructions(addressedAgent, principal.canUseApprovals)
        });
      }
      case 'ping':
        return ok(id, {});
      case 'server/discover':
        return ok(id, {
          supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
          capabilities: serverCapabilities(),
          instructions: serverInstructions(addressedAgent, principal.canUseApprovals),
          ttlMs: LIST_TTL_MS,
          cacheScope: LIST_CACHE_SCOPE,
          _meta: { [META_SERVER_INFO_KEY]: serverInfo(addressedAgent) }
        });
      case 'tools/list':
        return ok(id, { tools: toolsFor(principal.canUseApprovals), ttlMs: LIST_TTL_MS, cacheScope: LIST_CACHE_SCOPE });
      case 'tools/call':
        return await callTool(rt, ctx, id, params, req.signal, addressedAgent);
      case 'events/list':
      case 'events/subscribe':
      case 'events/unsubscribe':
        return await callEvents(rt, ctx, id, method, params, addressedAgent);
      default:
        return err(200, rpcError(id, RPC.MethodNotFound, 'Method not found'));
    }
  } catch (e) {
    rt.logger.error('mcp request failed', { requestId, method: shorten(method), ...errorLogFields(e) });
    return err(200, rpcError(id, RPC.InternalError, 'Internal error'));
  }
}

async function scopeDenied(rt: ApiRuntime, ctx: RequestContext, id: RpcId, scope: Scope, addressedAgent?: string): Promise<Response> {
  await auditInsufficientScope(rt, ctx.principal, scope, ctx.ip ?? null, 'mcp');
  return err(403, rpcError(id, RPC.Forbidden, 'Forbidden', { reason: 'insufficient_scope', required_scope: scope }), {
    'www-authenticate': insufficientScopeChallenge(rt.config, 'mcp', scope, addressedAgent)
  });
}

function toolResult(id: RpcId, payload: object, isError: boolean): Response {
  return ok(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError });
}

async function callTool(
  rt: ApiRuntime,
  ctx: RequestContext,
  id: RpcId,
  params: Record<string, unknown>,
  signal: AbortSignal,
  addressedAgent?: string
): Promise<Response> {
  const name = params.name;
  if (typeof name !== 'string' || name === '') return err(200, rpcError(id, RPC.InvalidParams, 'Invalid params: name must be a tool name'));
  const operation = getOperation(name);
  if (!operation) return err(200, rpcError(id, RPC.InvalidParams, `Unknown tool: ${shorten(name)}`));
  const args = params.arguments;
  if (args !== undefined && args !== null && !isPlainObject(args)) {
    return err(200, rpcError(id, RPC.InvalidParams, 'Invalid params: arguments must be an object'));
  }
  // A read-only agent can never gain moot:write, so answer read_only_agent rather than a scope step-up challenge.
  if (operation.write && !ctx.principal.canWrite) return toolResult(id, readOnlyAgentError(ctx.principal).toBody(), true);
  if (!hasScope(ctx.principal, operation.scope)) return scopeDenied(rt, ctx, id, operation.scope, addressedAgent);

  try {
    const input = parseInput(operation.schema, args ?? {}, `arguments for ${name}`);
    const result = await operation.run(rt, ctx, input, signal);
    return toolResult(id, result, false);
  } catch (e) {
    const { error, unexpected } = asMootError(e);
    if (unexpected) rt.logger.error('tool call failed', { requestId: ctx.requestId, tool: name, ...errorLogFields(e) });
    return toolResult(id, error.toBody(), true);
  }
}

/** MootError codes mapped to JSON-RPC errors for events/* (EventsService normally throws JsonRpcError itself). */
function mootToRpc(e: MootError): { code: number; message: string } {
  switch (e.code) {
    case 'invalid_request':
      return { code: RPC.InvalidParams, message: e.message };
    case 'not_found':
    case 'unknown_agent':
      return { code: RPC.NotFound, message: e.message };
    case 'forbidden':
    case 'insufficient_scope':
    case 'read_only_agent':
    case 'not_participant':
      return { code: RPC.Forbidden, message: e.message };
    case 'rate_limited':
      return { code: RPC.ResourceExhausted, message: e.message };
    default:
      return { code: RPC.InternalError, message: 'Internal error' };
  }
}

function isJsonRpcError(e: unknown): e is { code: number; message: string; data?: unknown; httpStatus?: number } {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { name?: unknown }).name === 'JsonRpcError' &&
    typeof (e as { code?: unknown }).code === 'number' &&
    typeof (e as { message?: unknown }).message === 'string'
  );
}

async function callEvents(
  rt: ApiRuntime,
  ctx: RequestContext,
  id: RpcId,
  method: 'events/list' | 'events/subscribe' | 'events/unsubscribe',
  params: Record<string, unknown>,
  addressedAgent?: string
): Promise<Response> {
  if (!hasScope(ctx.principal, 'moot:events')) return scopeDenied(rt, ctx, id, 'moot:events', addressedAgent);
  try {
    const result =
      method === 'events/list'
        ? await rt.events.list(ctx, params)
        : method === 'events/subscribe'
          ? await rt.events.subscribe(ctx, params)
          : await rt.events.unsubscribe(ctx, params);
    return ok(id, isPlainObject(result) ? result : {});
  } catch (e) {
    if (isJsonRpcError(e)) {
      const status = typeof e.httpStatus === 'number' && e.httpStatus >= 200 && e.httpStatus <= 599 ? e.httpStatus : 200;
      return err(status, rpcError(id, e.code, e.message, e.data));
    }
    const { error, unexpected } = asMootError(e);
    if (unexpected) {
      rt.logger.error('events call failed', { requestId: ctx.requestId, method, ...errorLogFields(e) });
      return err(200, rpcError(id, RPC.InternalError, 'Internal error'));
    }
    const mapped = mootToRpc(error);
    return err(200, rpcError(id, mapped.code, mapped.message, error.toBody().error));
  }
}
