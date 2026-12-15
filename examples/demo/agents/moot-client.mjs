// Minimal Moot clients for the demo agents: REST mirror (/v1/*) and MCP over Streamable HTTP (/mcp).
// Node 22 built-ins only (fetch, AbortSignal.timeout). See contracts/http-api.md.

export const MCP_PROTOCOL_VERSION = '2025-11-25';

/** An HTTP answer that was not what the caller expected. `code` is Moot's error code when the body has one. */
export class MootHttpError extends Error {
  constructor(status, body, what) {
    const code = body?.error?.code;
    const msg = body?.error?.message;
    super(`${what}: HTTP ${status}${code ? ` ${code}` : ''}${msg ? `: ${msg}` : ''}`);
    this.name = 'MootHttpError';
    this.status = status;
    this.body = body;
    this.code = code ?? null;
  }
}

/** A JSON-RPC error from /mcp, or a tool result with isError: true. */
export class McpError extends Error {
  constructor(message, { code = null, data = null, status = null } = {}) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    this.data = data;
    this.status = status;
  }
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

function trimBase(url) {
  return String(url).replace(/\/+$/, '');
}

/**
 * REST mirror client. getToken() is called for every request, so a token that the seed job
 * rewrites is picked up without a restart.
 */
export function createRestClient({ baseUrl, getToken, fetchImpl = fetch, timeoutMs = 15000 }) {
  const base = trimBase(baseUrl);

  async function request(method, path, body) {
    const headers = { authorization: `Bearer ${getToken()}`, accept: 'application/json' };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetchImpl(base + path, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await readJson(res), headers: res.headers };
  }

  async function expect(what, okStatuses, method, path, body) {
    const r = await request(method, path, body);
    if (!okStatuses.includes(r.status)) throw new MootHttpError(r.status, r.body, what);
    return r.body;
  }

  function query(params) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
    const s = q.toString();
    return s ? `?${s}` : '';
  }

  return {
    request,
    me: () => expect('GET /v1/me', [200], 'GET', '/v1/me'),
    listAgents: () => expect('GET /v1/agents', [200], 'GET', '/v1/agents'),
    /** 201 normally; 200 is allowed on an idempotent replay. */
    postMessage: (input) => expect('POST /v1/messages', [200, 201], 'POST', '/v1/messages', input),
    readMessages: (params = {}) => expect('GET /v1/messages', [200], 'GET', `/v1/messages${query(params)}`),
    ack: (input) => expect('POST /v1/acks', [200], 'POST', '/v1/acks', input),
    listThreads: (params = {}) => expect('GET /v1/threads', [200], 'GET', `/v1/threads${query(params)}`)
  };
}

/** Parse a text/event-stream body and return the JSON-RPC message with the given id (or the last one). */
export function parseSseForResponse(text, id) {
  let found = null;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      const msg = JSON.parse(data);
      if (msg && (msg.id === id || found === null)) found = msg;
      if (msg && msg.id === id) return msg;
    } catch {
      // ignore keep-alives and partial frames
    }
  }
  return found;
}

/**
 * MCP client over Streamable HTTP. Moot is stateless (no Mcp-Session-Id) and answers with JSON;
 * a text/event-stream answer is handled too, so this works against other MCP servers.
 */
export function createMcpClient({ baseUrl, getToken, clientInfo = { name: 'moot-demo', version: '0.1.0' }, fetchImpl = fetch, timeoutMs = 30000 }) {
  const url = `${trimBase(baseUrl)}/mcp`;
  let nextId = 1;
  let negotiated = null;
  let sessionId = null;

  async function post(message) {
    const headers = {
      authorization: `Bearer ${getToken()}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    };
    if (negotiated) headers['mcp-protocol-version'] = negotiated;
    if (sessionId) headers['mcp-session-id'] = sessionId;
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(message), signal: AbortSignal.timeout(timeoutMs) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    return res;
  }

  async function notify(method, params) {
    const res = await post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
    await res.text();
    if (res.status >= 400) throw new McpError(`${method}: HTTP ${res.status}`, { status: res.status });
  }

  async function request(method, params = {}) {
    const id = nextId++;
    const res = await post({ jsonrpc: '2.0', id, method, params });
    const type = res.headers.get('content-type') ?? '';
    let msg;
    if (type.includes('text/event-stream')) {
      msg = parseSseForResponse(await res.text(), id);
    } else {
      msg = await readJson(res);
    }
    if (msg?.jsonrpc && msg.error) {
      throw new McpError(`${method}: JSON-RPC ${msg.error.code} ${msg.error.message}`, { code: msg.error.code, data: msg.error.data ?? null, status: res.status });
    }
    if (res.status >= 400 || !msg || !('result' in msg)) {
      // e.g. 401 with Moot's REST-style error body, or 403 insufficient_scope
      throw new McpError(`${method}: HTTP ${res.status}${msg?.error?.code ? ` ${msg.error.code}` : ''}`, { status: res.status, data: msg });
    }
    return msg.result;
  }

  async function initialize() {
    const result = await request('initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo });
    negotiated = result?.protocolVersion ?? MCP_PROTOCOL_VERSION;
    await notify('notifications/initialized');
    return result;
  }

  /** tools/call; returns structuredContent (or the parsed text content). A tool error throws McpError with the Moot error code. */
  async function callTool(name, args = {}) {
    const result = await request('tools/call', { name, arguments: args });
    let value = result?.structuredContent;
    if (value === undefined) {
      const text = result?.content?.find?.((c) => c.type === 'text')?.text;
      try {
        value = text ? JSON.parse(text) : null;
      } catch {
        value = { text };
      }
    }
    if (result?.isError) {
      const code = value?.error?.code ?? 'tool_error';
      throw new McpError(`${name}: ${code}${value?.error?.message ? `: ${value.error.message}` : ''}`, { code, data: value });
    }
    return value;
  }

  return {
    initialize,
    request,
    notify,
    callTool,
    get protocolVersion() {
      return negotiated;
    }
  };
}

/** POST a signed json_hmac relay body to Moot's email ingest endpoint. Returns { status, body }. */
export async function postEmailIngest({ baseUrl, endpointPath, signature, rawBody, fetchImpl = fetch, timeoutMs = 15000 }) {
  const res = await fetchImpl(trimBase(baseUrl) + endpointPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-moot-signature': signature },
    body: rawBody,
    signal: AbortSignal.timeout(timeoutMs)
  });
  return { status: res.status, body: await readJson(res) };
}
