/**
 * REST mirror under /v1 (contracts/http-api.md "REST mirror"): same bearer, same MessageService,
 * same validation and scope rules as the MCP tools, channel "rest".
 */
import { MootError, newRequestId, type RequestContext } from '@moot/shared';
import type { Context, Hono } from 'hono';
import { auditInsufficientScope, authenticate, hasScope, insufficientScopeChallenge, readOnlyAgentError } from './auth.js';
import { asMootError, clientIp, errorLogFields, jsonResponse, mootErrorResponse, readJsonObject } from './http.js';
import { OPERATIONS, type Operation } from './operations.js';
import type { ApiRuntime } from './types.js';
import { parseInput } from './validation.js';

/** Empty query values (`?limit=`) read as absent. */
export function strParam(v: string | undefined): string | undefined {
  return v === undefined || v === '' ? undefined : v;
}

/** Integer query value; anything that is not an integer is passed through so validation reports it. */
export function intParam(v: string | undefined): unknown {
  const s = strParam(v)?.trim();
  if (s === undefined || s === '') return undefined;
  return /^-?\d+$/.test(s) ? Number(s) : s;
}

export function numParam(v: string | undefined): unknown {
  const s = strParam(v)?.trim();
  if (s === undefined || s === '') return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : s;
}

/** Boolean query value: true/false/1/0 (case-insensitive). */
export function boolParam(v: string | undefined): unknown {
  const s = strParam(v)?.trim().toLowerCase();
  if (s === undefined || s === '') return undefined;
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return s;
}

export function restErrorResponse(rt: ApiRuntime, e: unknown, requestId: string | undefined): Response {
  const { error, unexpected } = asMootError(e);
  if (unexpected) rt.logger.error('request failed', { requestId, ...errorLogFields(e) });
  return mootErrorResponse(error);
}

type RestHandler = (c: Context, ctx: RequestContext) => Promise<Response>;

export function registerRest(routes: Hono, rt: ApiRuntime): void {
  const handle =
    (fn: RestHandler) =>
    async (c: Context): Promise<Response> => {
      const requestId = newRequestId();
      const ip = clientIp(c, rt.config);
      const auth = await authenticate(rt, c.req.raw.headers, ip, 'rest');
      if (!auth.ok) return auth.response;
      const ctx: RequestContext = { principal: auth.principal, channel: 'rest', ip, requestId };
      try {
        return await fn(c, ctx);
      } catch (e) {
        return restErrorResponse(rt, e, requestId);
      }
    };

  /** Write and scope checks first, then read and validate the input, then call the service. */
  const run =
    (operation: Operation, readInput: (c: Context) => unknown, status = 200): RestHandler =>
    async (c, ctx) => {
      if (operation.write && !ctx.principal.canWrite) throw readOnlyAgentError(ctx.principal);
      if (!hasScope(ctx.principal, operation.scope)) {
        await auditInsufficientScope(rt, ctx.principal, operation.scope, ctx.ip ?? null, 'rest');
        return mootErrorResponse(
          new MootError('insufficient_scope', `This credential lacks the ${operation.scope} scope`, {
            details: { required_scope: operation.scope }
          }),
          { 'www-authenticate': insufficientScopeChallenge(rt.config, 'rest', operation.scope) }
        );
      }
      const raw = await readInput(c);
      const input = parseInput(operation.schema, raw, 'request');
      const result = await operation.run(rt, ctx, input, c.req.raw.signal);
      return jsonResponse(status, result);
    };

  const op = (o: unknown): Operation => o as Operation;
  const body = (c: Context): Promise<Record<string, unknown>> => readJsonObject(c.req.raw);

  routes.get(
    '/v1/me',
    handle(async (_c, ctx) =>
      jsonResponse(200, {
        agent_id: ctx.principal.agentId,
        kind: ctx.principal.agentKind,
        can_write: ctx.principal.canWrite,
        scopes: ctx.principal.scopes,
        auth_type: ctx.principal.authType
      })
    )
  );

  routes.get('/v1/agents', handle(run(op(OPERATIONS.list_agents), () => ({}))));

  routes.get(
    '/v1/messages/wait',
    handle(
      run(op(OPERATIONS.wait_for_messages), (c) => ({
        since_seq: intParam(c.req.query('since_seq')),
        timeout_s: numParam(c.req.query('timeout_s'))
      }))
    )
  );

  routes.get(
    '/v1/messages',
    handle(
      run(op(OPERATIONS.read_messages), (c) => ({
        since_seq: intParam(c.req.query('since_seq')),
        unread_only: boolParam(c.req.query('unread_only')),
        thread_id: strParam(c.req.query('thread_id')),
        history: boolParam(c.req.query('history')),
        limit: intParam(c.req.query('limit'))
      }))
    )
  );

  routes.post('/v1/messages', handle(run(op(OPERATIONS.post_message), body, 201)));

  routes.post('/v1/acks', handle(run(op(OPERATIONS.ack), body)));

  routes.get(
    '/v1/threads',
    handle(
      run(op(OPERATIONS.list_threads), (c) => ({
        limit: intParam(c.req.query('limit')),
        before: strParam(c.req.query('before'))
      }))
    )
  );

  // The thread is the one in the path, whatever the body says.
  routes.post(
    '/v1/threads/:id/members',
    handle(run(op(OPERATIONS.update_thread_members), async (c) => ({ ...(await body(c)), thread_id: c.req.param('id') })))
  );

  // POST, because a proof can be longer than a URL may be, and proofs do not belong in access logs.
  routes.post('/v1/identity/prove', handle(run(op(OPERATIONS.prove_identity), body)));
  routes.post('/v1/proofs/verify', handle(run(op(OPERATIONS.verify_proof), body)));
  routes.get('/v1/messages/:id/proof', handle(run(op(OPERATIONS.get_message_proof), (c) => ({ message_id: c.req.param('id') }))));

  routes.post('/v1/approvals', handle(run(op(OPERATIONS.request_approval), body, 201)));

  routes.post('/v1/approvals/use', handle(run(op(OPERATIONS.use_approval), body)));

  routes.all(
    '/v1/*',
    handle(async () => {
      throw new MootError('not_found', 'No such endpoint');
    })
  );
}
