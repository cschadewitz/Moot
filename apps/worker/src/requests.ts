/** Request helpers for the Worker entry (kept free of the app composition so they test without a build). */

/** Largest /mcp body inspected to decide whether it was a post_message call (the endpoint's own limit is 1 MiB). */
const MCP_PEEK_MAX_BYTES = 1024 * 1024;

export const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'content-type': 'application/json' } });
}

/** Admin page forms and admin API calls that post as the owner: /admin/threads/... and /admin/v1/threads... */
const isAdminPost = (path: string): boolean => /^\/admin\/(v1\/)?threads(\/|$)/.test(path);

/**
 * True when the request may create a message (REST post, MCP post_message, ingest), so a dispatcher pass afterwards
 * can deliver its wakes. Reads a clone of small /mcp bodies; the original request is left untouched.
 */
export async function mayPostMessage(request: Request): Promise<boolean> {
  if (request.method !== 'POST') return false;
  const path = new URL(request.url).pathname;
  if (path === '/v1/messages' || path.startsWith('/ingest/') || isAdminPost(path)) return true;
  if (path !== '/mcp') return false;
  const length = Number(request.headers.get('content-length') ?? Number.NaN);
  // Unknown or large body: do not buffer it here; an extra pass is harmless if it was not a post.
  if (!Number.isFinite(length) || length > MCP_PEEK_MAX_BYTES) return true;
  try {
    const msg = JSON.parse(await request.clone().text()) as { method?: unknown; params?: { name?: unknown } } | null;
    return msg?.method === 'tools/call' && msg.params?.name === 'post_message';
  } catch {
    return false;
  }
}
