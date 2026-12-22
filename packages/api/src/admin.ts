/**
 * Admin API under /admin/v1 (contracts/http-api.md "Admin API"). Bearer MOOT_ADMIN_TOKEN; every route
 * answers 404 when the token is not configured. Semantic validation lives in core / oauth / ingest.
 */
import { MootError, newRequestId, type AdminContext } from '@moot/shared';
import { z } from 'zod';
import type { Context, Hono } from 'hono';
import { authenticateAdmin } from './auth.js';
import { clientIp, emptyResponse, jsonResponse, readJsonObject } from './http.js';
import { intParam, restErrorResponse, strParam } from './rest.js';
import type { ApiRuntime } from './types.js';
import {
  BindClientSchema,
  CloseThreadSchema,
  CreateAgentSchema,
  CreateIngestSourceSchema,
  IssueCredentialSchema,
  parseInput,
  UpdateAgentSchema,
  UpdateIngestSourceSchema,
  WakeConfigSchema
} from './validation.js';

const positiveInt = z.int({ error: 'must be a positive integer' }).min(1, { error: 'must be a positive integer' });
const queryString = z.string().min(1).max(200, { error: 'must be at most 200 characters' });

const AuditQuerySchema = z.object({
  limit: positiveInt.optional(),
  agent_id: queryString.optional(),
  action: queryString.optional(),
  before_id: positiveInt.optional()
});

const WakesQuerySchema = z.object({
  limit: positiveInt.optional(),
  agent_id: queryString.optional(),
  status: queryString.optional()
});

type AdminHandler = (c: Context, actx: AdminContext) => Promise<Response>;

function param(c: Context, name: string): string {
  const v = c.req.param(name);
  if (!v) throw new MootError('invalid_request', `Missing path parameter ${name}`);
  return v;
}

export function registerAdmin(routes: Hono, rt: ApiRuntime): void {
  const { core, oauth, ingest } = rt.admin;

  const handle =
    (fn: AdminHandler) =>
    async (c: Context): Promise<Response> => {
      const ip = clientIp(c, rt.config);
      const auth = await authenticateAdmin(rt, c.req.raw.headers, ip);
      if (!auth.ok) return auth.response;
      try {
        return await fn(c, { ip });
      } catch (e) {
        return restErrorResponse(rt, e, newRequestId());
      }
    };

  const body = (c: Context, allowEmpty = false): Promise<Record<string, unknown>> => readJsonObject(c.req.raw, { allowEmpty });

  // Agents
  routes.get('/admin/v1/agents', handle(async (_c, a) => jsonResponse(200, { agents: await core.listAgents(a) })));
  routes.post(
    '/admin/v1/agents',
    handle(async (c, a) => jsonResponse(201, await core.createAgent(a, parseInput(CreateAgentSchema, await body(c), 'agent'))))
  );
  routes.get('/admin/v1/agents/:id', handle(async (c, a) => jsonResponse(200, await core.getAgent(a, param(c, 'id')))));
  routes.patch(
    '/admin/v1/agents/:id',
    handle(async (c, a) => {
      const id = param(c, 'id');
      return jsonResponse(200, await core.updateAgent(a, id, parseInput(UpdateAgentSchema, await body(c), 'agent update')));
    })
  );
  routes.put(
    '/admin/v1/agents/:id/wake',
    handle(async (c, a) => {
      const id = param(c, 'id');
      return jsonResponse(200, await core.setWake(a, id, parseInput(WakeConfigSchema, await body(c), 'wake config')));
    })
  );
  routes.post(
    '/admin/v1/agents/:id/credentials',
    handle(async (c, a) => {
      const id = param(c, 'id');
      const input = parseInput(IssueCredentialSchema, await body(c, true), 'credential request');
      return jsonResponse(201, await core.issueCredential(a, id, input));
    })
  );

  // Credentials
  routes.get(
    '/admin/v1/credentials',
    handle(async (c, a) => {
      const agentId = strParam(c.req.query('agent_id'));
      return jsonResponse(200, { credentials: await core.listCredentials(a, agentId) });
    })
  );
  routes.delete('/admin/v1/credentials/:id', handle(async (c, a) => jsonResponse(200, await core.revokeCredential(a, param(c, 'id')))));

  // Audit and wakes
  routes.get(
    '/admin/v1/audit',
    handle(async (c, a) => {
      const q = parseInput(
        AuditQuerySchema,
        {
          limit: intParam(c.req.query('limit')),
          agent_id: strParam(c.req.query('agent_id')),
          action: strParam(c.req.query('action')),
          before_id: intParam(c.req.query('before_id'))
        },
        'query'
      );
      return jsonResponse(200, { entries: await core.listAudit(a, q) });
    })
  );
  routes.get(
    '/admin/v1/wakes',
    handle(async (c, a) => {
      const q = parseInput(
        WakesQuerySchema,
        {
          limit: intParam(c.req.query('limit')),
          agent_id: strParam(c.req.query('agent_id')),
          status: strParam(c.req.query('status'))
        },
        'query'
      );
      return jsonResponse(200, { wakes: await core.listWakes(a, q) });
    })
  );

  // Threads
  routes.get('/admin/v1/threads/:id', handle(async (c, a) => jsonResponse(200, await core.getThread(a, param(c, 'id')))));
  routes.post(
    '/admin/v1/threads/:id/close',
    handle(async (c, a) => {
      const id = param(c, 'id');
      const { reason } = parseInput(CloseThreadSchema, await body(c, true), 'request');
      return jsonResponse(200, await core.setThreadStatus(a, id, 'closed', reason));
    })
  );
  routes.post(
    '/admin/v1/threads/:id/reopen',
    handle(async (c, a) => {
      const id = param(c, 'id');
      await body(c, true);
      return jsonResponse(200, await core.setThreadStatus(a, id, 'open'));
    })
  );

  // Maintenance
  routes.post('/admin/v1/purge', handle(async (_c, a) => jsonResponse(200, await core.purge(a))));

  // OAuth clients
  routes.get('/admin/v1/oauth/clients', handle(async (_c, a) => jsonResponse(200, { clients: await oauth.listClients(a) })));
  routes.put(
    '/admin/v1/oauth/clients/:id/agent',
    handle(async (c, a) => {
      const id = param(c, 'id');
      const { agent_id } = parseInput(BindClientSchema, await body(c), 'binding');
      return jsonResponse(200, await oauth.bindClient(a, id, agent_id));
    })
  );
  routes.delete(
    '/admin/v1/oauth/clients/:id',
    handle(async (c, a) => {
      await oauth.deleteClient(a, param(c, 'id'));
      return emptyResponse(204);
    })
  );

  // Ingest sources
  routes.get('/admin/v1/ingest-sources', handle(async (_c, a) => jsonResponse(200, { sources: await ingest.list(a) })));
  routes.post(
    '/admin/v1/ingest-sources',
    handle(async (c, a) => jsonResponse(201, await ingest.create(a, parseInput(CreateIngestSourceSchema, await body(c), 'ingest source'))))
  );
  routes.patch(
    '/admin/v1/ingest-sources/:id',
    handle(async (c, a) => {
      const id = param(c, 'id');
      return jsonResponse(200, await ingest.update(a, id, parseInput(UpdateIngestSourceSchema, await body(c), 'ingest source update')));
    })
  );
  routes.delete(
    '/admin/v1/ingest-sources/:id',
    handle(async (c, a) => {
      await ingest.delete(a, param(c, 'id'));
      return emptyResponse(204);
    })
  );

  routes.all(
    '/admin/v1/*',
    handle(async () => {
      throw new MootError('not_found', 'No such endpoint');
    })
  );
}
