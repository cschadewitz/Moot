import { Hono } from 'hono';
import { registerAdmin } from './admin.js';
import { errorLogFields, jsonResponse } from './http.js';
import { AuthFailureLimiter } from './limiter.js';
import { handleMcp, mcpMethodNotAllowed } from './mcp/server.js';
import { registerRest } from './rest.js';
import type { ApiDeps, ApiModule, ApiRuntime } from './types.js';

/**
 * Builds the API routes: POST /mcp (GET/DELETE answer 405), /v1/* (REST mirror), /admin/v1/* (admin API).
 * Routes use absolute paths so the module can be mounted at "/".
 */
export function createApi(deps: ApiDeps): ApiModule {
  const rt: ApiRuntime = { ...deps, limiter: new AuthFailureLimiter() };
  const routes = new Hono();

  routes.post('/mcp', (c) => handleMcp(c, rt));
  routes.all('/mcp', () => mcpMethodNotAllowed());

  // Public on purpose: anyone who is given a proof can check it. Short caching, so a revoked key goes away soon.
  routes.get('/.well-known/moot-keys.json', async () => jsonResponse(200, await rt.signing.jwks(), { 'cache-control': 'public, max-age=300' }));

  registerRest(routes, rt);
  registerAdmin(routes, rt);

  // Safety net: handlers map their own errors, so this only runs on a bug.
  routes.onError((err, c) => {
    rt.logger.error('unhandled api error', { path: c.req.path, ...errorLogFields(err) });
    return jsonResponse(500, { error: { code: 'internal', message: 'Internal error' } });
  });

  return { routes };
}
