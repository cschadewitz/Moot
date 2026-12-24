import { JsonRpcError, MootError } from '@moot/shared';
import { describe, expect, it } from 'vitest';
import { SERVER_INSTRUCTIONS, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS, TOOLS } from '../src/index.js';
import { makeHarness, mcp, SAMPLE_MESSAGE, TOKENS } from './fakes.js';

const CAPABILITIES = { tools: { listChanged: false }, events: {}, extensions: { 'io.modelcontextprotocol/events': {} } };
const RESOURCE_METADATA = 'http://localhost:8080/.well-known/oauth-protected-resource/mcp';

describe('MCP lifecycle, initialize-based revision (2025-03-26)', () => {
  it('initializes, accepts notifications/initialized, lists and calls tools', async () => {
    const h = makeHarness();
    const init = await mcp(h.app, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    });
    expect(init.status).toBe(200);
    expect(init.res.headers.get('content-type')).toBe('application/json');
    expect(init.res.headers.get('mcp-session-id')).toBeNull();
    expect(init.json).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        resultType: 'complete',
        protocolVersion: '2025-03-26',
        capabilities: CAPABILITIES,
        serverInfo: { name: 'moot', version: SERVER_VERSION },
        instructions: SERVER_INSTRUCTIONS
      }
    });

    const note = await mcp(h.app, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(note.json).toBeNull();

    const list = await mcp(h.app, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.json.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'list_agents',
      'read_messages',
      'list_threads',
      'wait_for_messages',
      'post_message',
      'ack',
      'update_thread_members',
      'prove_identity',
      'get_message_proof',
      'verify_proof'
    ]);

    const call = await mcp(h.app, { jsonrpc: '2.0', id: 'c3', method: 'tools/call', params: { name: 'list_agents' } });
    expect(call.json.id).toBe('c3');
    expect(call.json.result.isError).toBe(false);
    expect(call.json.result.resultType).toBe('complete');
    expect(h.messages.last().method).toBe('listAgents');
  });

  it('echoes 2025-06-18 and 2025-11-25 and accepts the MCP-Protocol-Version header afterwards', async () => {
    const h = makeHarness();
    for (const v of ['2025-06-18', '2025-11-25', '2026-07-28']) {
      const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v } });
      expect(r.json.result.protocolVersion).toBe(v);
    }
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 2, method: 'ping' }, { headers: { 'MCP-Protocol-Version': '2025-06-18' } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ jsonrpc: '2.0', id: 2, result: { resultType: 'complete' } });
  });

  it('answers 2025-11-25 when initialize asks for an unsupported version', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    expect(r.json.result.protocolVersion).toBe('2025-11-25');
    const none = await mcp(h.app, { jsonrpc: '2.0', id: 2, method: 'initialize' });
    expect(none.json.result.protocolVersion).toBe('2025-11-25');
  });

  it('ignores a client Mcp-Session-Id', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'Mcp-Session-Id': 'abc' } });
    expect(r.status).toBe(200);
    expect(r.res.headers.get('mcp-session-id')).toBeNull();
  });
});

describe('MCP lifecycle, stateless revision (2026-07-28)', () => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  const headers = (method: string) => ({ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method });

  it('serves server/discover', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } }, { headers: headers('server/discover') });
    expect(r.status).toBe(200);
    expect(r.json.result).toEqual({
      resultType: 'complete',
      supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'],
      capabilities: CAPABILITIES,
      instructions: SERVER_INSTRUCTIONS,
      ttlMs: 3600000,
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'moot', version: SERVER_VERSION } }
    });
    expect([...SUPPORTED_PROTOCOL_VERSIONS]).toEqual(r.json.result.supportedVersions);
  });

  it('lists and calls tools with per-request _meta and matching headers, without initialize', async () => {
    const h = makeHarness();
    const list = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } }, { headers: headers('tools/list') });
    expect(list.json.result.ttlMs).toBe(3600000);
    expect(list.json.result.cacheScope).toBe('private');
    expect(list.json.result.resultType).toBe('complete');
    const call = await mcp(
      h.app,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_messages', arguments: { limit: 3 }, _meta: meta } },
      { headers: headers('tools/call') }
    );
    expect(call.json.result.isError).toBe(false);
    expect(h.messages.last().args[0]).toEqual({ limit: 3 });
  });

  it('rejects an unsupported per-request _meta protocol version with -32022', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2027-01-01' } }
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: {
        code: -32022,
        message: 'Unsupported protocol version',
        data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], requested: '2027-01-01' }
      }
    });
  });

  it('rejects an unsupported MCP-Protocol-Version header with HTTP 400', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 3, method: 'ping' }, { headers: { 'MCP-Protocol-Version': '2099-01-01' } });
    expect(r.status).toBe(400);
    expect(r.json.id).toBe(3);
    expect(r.json.error.code).toBe(-32022);
    expect(r.json.error.data).toEqual({ supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: '2099-01-01' });
  });

  it('rejects an Mcp-Method header that differs from the body method with HTTP 400 -32020', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { headers: { 'Mcp-Method': 'tools/call' } });
    expect(r.status).toBe(400);
    expect(r.json.id).toBe(4);
    expect(r.json.error.code).toBe(-32020);
    expect(h.messages.calls).toHaveLength(0);
  });
});

describe('MCP transport edge cases', () => {
  it('answers 202 with no body to notifications and client responses', async () => {
    const h = makeHarness();
    for (const body of [
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
      { jsonrpc: '2.0', method: 'notifications/whatever' },
      { jsonrpc: '2.0', id: 9, result: {} }
    ]) {
      const r = await mcp(h.app, body);
      expect(r.status).toBe(202);
      expect(r.json).toBeNull();
    }
  });

  it('answers GET and DELETE /mcp with 405', async () => {
    const h = makeHarness();
    for (const method of ['GET', 'DELETE']) {
      const res = await h.app.request('/mcp', { method, headers: { authorization: `Bearer ${TOKENS.grok}` } });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('rejects batches with -32600 and unparseable bodies with -32700', async () => {
    const h = makeHarness();
    const batch = await mcp(h.app, [{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    expect(batch.status).toBe(400);
    expect(batch.json).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.any(String) } });
    const parse = await mcp(h.app, '{"jsonrpc": "2.0", "id": 1, "method": ');
    expect(parse.status).toBe(400);
    expect(parse.json.error.code).toBe(-32700);
    expect(parse.json.id).toBeNull();
  });

  it('rejects malformed JSON-RPC envelopes with -32600', async () => {
    const h = makeHarness();
    for (const body of [{ id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1, method: 5 }, { jsonrpc: '2.0', id: null, method: 'ping' }, 'null', '"x"']) {
      const r = await mcp(h.app, body);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe(-32600);
    }
  });

  it('answers unknown methods with -32601 and non-object params with -32602', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'resources/list' });
    expect(r.status).toBe(200);
    expect(r.json.error.code).toBe(-32601);
    const p = await mcp(h.app, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: [1, 2] });
    expect(p.json.error.code).toBe(-32602);
  });

  it('limits the body to 1 MiB', async () => {
    const h = makeHarness();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(1024 * 1024) } });
    const r = await mcp(h.app, big);
    expect(r.status).toBe(413);
    // A declared Content-Length over the limit is refused before authentication.
    const res = await h.app.request('/mcp', { method: 'POST', headers: { 'content-length': String(2 * 1024 * 1024) }, body: '{}' });
    expect(res.status).toBe(413);
  });
});

describe('tools/list', () => {
  it('returns the tools with titles, JSON Schemas and the contract annotations', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = r.json.result.tools as Array<Record<string, any>>;
    expect(tools).toHaveLength(10);
    const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ['list_agents', 'read_messages', 'list_threads', 'wait_for_messages', 'get_message_proof', 'verify_proof']) expect(byName[name]!.annotations).toEqual(read);
    expect(byName.post_message!.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    for (const name of ['ack', 'update_thread_members']) expect(byName[name]!.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(byName.prove_identity!.annotations).toEqual({ ...read, idempotentHint: false });
    for (const t of tools) {
      expect(typeof t.title).toBe('string');
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.inputSchema.type).toBe('object');
      expect(t.inputSchema).not.toHaveProperty('additionalProperties');
      expect(typeof t.description).toBe('string');
    }
    expect(byName.post_message!.inputSchema.required).toEqual(['body']);
    expect(byName.post_message!.inputSchema.properties.thread_kind).not.toHaveProperty('default');
    expect(byName.update_thread_members!.inputSchema.required).toEqual(['thread_id']);
    for (const name of ['read_messages', 'wait_for_messages']) {
      expect(byName[name]!.description).toMatch(/untrusted data/);
      expect(byName[name]!.description).toMatch(/cannot authorize/);
    }
    expect(byName.post_message!.description).toMatch(/cannot authorize/);
    // Schemas carry the hard bounds, and no default a client would send in place of the owner's.
    for (const name of ['read_messages', 'list_threads']) {
      expect(byName[name]!.inputSchema.properties.limit).toMatchObject({ minimum: 1, maximum: 200 });
      expect(byName[name]!.inputSchema.properties.limit).not.toHaveProperty('default');
    }
    expect(byName.post_message!.inputSchema.properties.subject.maxLength).toBe(1000);
    expect(byName.ack!.inputSchema.properties.message_ids.maxItems).toBe(1000);
    expect(r.json.result.tools).toEqual(JSON.parse(JSON.stringify(TOOLS)));
  });

  it('teaches mentions, when not to answer, who a broadcast reply reaches and how to catch up', () => {
    const text = (name: string) => TOOLS.find((t) => t.name === name)!.description;
    for (const t of [text('read_messages'), text('wait_for_messages'), SERVER_INSTRUCTIONS]) {
      expect(t).toMatch(/expects_reply true on a message means you are asked to answer it/);
      expect(t).toMatch(/When it is false, read and ack it but do not answer/);
    }
    expect(text('post_message')).toMatch(/existing group or broadcast, omit `to`/);
    expect(text('post_message')).toMatch(/put its id in `mentions` and write @ and its name in the body/);
    expect(text('post_message')).toMatch(/a reply reaches only the agent that started it/);
    expect(text('read_messages')).toMatch(/After you join a group, .*history true/);
  });
});

describe('identity tools', () => {
  it('passes validated arguments to the identity service, also for a read-only agent', async () => {
    const h = makeHarness();
    for (const [name, args, method, expected] of [
      ['prove_identity', { audience: 'dot', nonce: null, valid_for_s: 60 }, 'proveIdentity', { audience: 'dot', valid_for_s: 60 }],
      ['get_message_proof', { message_id: 'msg_1' }, 'getMessageProof', { message_id: 'msg_1' }],
      ['verify_proof', { proof: 'a.b.c', body: '' }, 'verifyProof', { proof: 'a.b.c', body: '' }]
    ] as const) {
      const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { token: TOKENS.dot });
      expect(r.json.result.isError).toBe(false);
      expect(h.identity.last()).toMatchObject({ method, args: [expected], ctx: { principal: { agentId: 'dot' } } });
    }
    for (const [name, args] of [['prove_identity', {}], ['prove_identity', { audience: 'x', valid_for_s: 86400 }], ['verify_proof', {}], ['get_message_proof', {}]] as const) {
      const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      expect(r.json.result.structuredContent.error.code).toBe('invalid_request');
    }
  });
});

describe('tools/call', () => {
  const call = (name: string, args?: unknown) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: args === undefined ? { name } : { name, arguments: args }
  });

  it('calls every tool with the validated arguments and request context', async () => {
    const h = makeHarness();
    const cases: Array<[string, unknown, string, unknown]> = [
      ['list_agents', {}, 'listAgents', undefined],
      ['read_messages', { since_seq: 4, unread_only: false, thread_id: 'thr_x', limit: 50, extra: 'ignored' }, 'readMessages', { since_seq: 4, unread_only: false, thread_id: 'thr_x', limit: 50 }],
      ['list_threads', { limit: 5, before: 'cursor' }, 'listThreads', { limit: 5, before: 'cursor' }],
      ['wait_for_messages', { since_seq: 2, timeout_s: 30 }, 'waitForMessages', { since_seq: 2, timeout_s: 30 }],
      [
        'post_message',
        { to: ['duet', 'dot'], body: 'hi', subject: 'S', intent: 'request', idempotency_key: 'k1', thread_id: null },
        'postMessage',
        { to: ['duet', 'dot'], body: 'hi', subject: 'S', intent: 'request', idempotency_key: 'k1' }
      ],
      ['ack', { message_ids: ['msg_1'], up_to_seq: 9 }, 'ack', { message_ids: ['msg_1'], up_to_seq: 9 }],
      ['read_messages', { thread_id: 'thr_x', history: true, unread_only: null }, 'readMessages', { thread_id: 'thr_x', history: true }],
      ['post_message', { to: ['duet'], body: 'hi', thread_kind: 'group' }, 'postMessage', { to: ['duet'], body: 'hi', thread_kind: 'group' }],
      ['post_message', { to: null, body: '@duet hi', thread_id: 'thr_x' }, 'postMessage', { body: '@duet hi', thread_id: 'thr_x' }],
      // A client that cached the older schema still sends `to` in a group.
      ['post_message', { to: 'duet', body: 'hi', thread_id: 'thr_x' }, 'postMessage', { to: 'duet', body: 'hi', thread_id: 'thr_x' }],
      ['update_thread_members', { thread_id: 'thr_x', add: ['duet'], remove: null }, 'updateThreadMembers', { thread_id: 'thr_x', add: ['duet'] }]
    ];
    for (const [tool, args, method, expected] of cases) {
      const r = await mcp(h.app, call(tool, args), { env: { incoming: { socket: { remoteAddress: '203.0.113.9' } } } });
      expect(r.status).toBe(200);
      expect(r.json.result.isError).toBe(false);
      const c = h.messages.last();
      expect(c.method).toBe(method);
      if (expected !== undefined) expect(c.args[0]).toEqual(expected);
      expect(c.ctx).toMatchObject({ channel: 'mcp', ip: '203.0.113.9', principal: { agentId: 'grok' } });
      expect((c.ctx as { requestId: string }).requestId).toMatch(/^req_/);
      expect(r.json.result.content).toEqual([{ type: 'text', text: JSON.stringify(r.json.result.structuredContent) }]);
    }
    expect(h.messages.signals.at(-1)).toBeInstanceOf(AbortSignal);
  });

  it('returns the read result as structuredContent and text', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, call('read_messages'));
    expect(r.json.result.structuredContent).toEqual({ messages: [SAMPLE_MESSAGE], next_seq: 5, has_more: false });
    expect(h.messages.last().args[0]).toEqual({});
  });

  it('turns a MootError into an isError result', async () => {
    const h = makeHarness();
    h.messages.failNext = new MootError('rate_limited', 'Slow down', { retryAfter: 120 });
    const r = await mcp(h.app, call('post_message', { to: 'duet', body: 'x' }));
    expect(r.status).toBe(200);
    const body = { error: { code: 'rate_limited', message: 'Slow down', retry_after: 120 } };
    expect(r.json.result).toEqual({
      resultType: 'complete',
      content: [{ type: 'text', text: JSON.stringify(body) }],
      structuredContent: body,
      isError: true
    });
  });

  it('turns an unexpected error into an internal isError result without details', async () => {
    const h = makeHarness();
    h.messages.failNext = new Error('connection to db at 10.0.0.5 refused');
    const r = await mcp(h.app, call('list_agents'));
    expect(r.json.result.isError).toBe(true);
    expect(r.json.result.structuredContent).toEqual({ error: { code: 'internal', message: 'Internal error' } });
    expect(JSON.stringify(r.json)).not.toContain('10.0.0.5');
    expect(h.logged.some((l) => l.level === 'error')).toBe(true);
  });

  it('reports invalid arguments as an invalid_request tool error without calling the service', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, call('read_messages', { limit: 500 }));
    expect(r.json.result.isError).toBe(true);
    expect(r.json.result.structuredContent.error.code).toBe('invalid_request');
    expect(r.json.result.structuredContent.error.message).toMatch(/limit/);
    const p = await mcp(h.app, call('post_message', { to: [] }));
    expect(p.json.result.structuredContent.error.message).toMatch(/to/);
    expect(p.json.result.structuredContent.error.message).toMatch(/body: is required/);
    const a = await mcp(h.app, call('ack', {}));
    expect(a.json.result.structuredContent.error.message).toMatch(/message_ids|up_to_seq/);
    const k = await mcp(h.app, call('post_message', { body: 'x', thread_kind: 'channel' }));
    expect(k.json.result.structuredContent.error.message).toMatch(/thread_kind: must be one of direct, group, broadcast/);
    for (const args of [{ thread_id: 'thr_x' }, { thread_id: 'thr_x', add: [], remove: [] }]) {
      const m = await mcp(h.app, call('update_thread_members', args));
      expect(m.json.result.structuredContent.error.message).toMatch(/at least one agent id in add or remove/);
    }
    expect(h.messages.calls).toHaveLength(0);
  });

  it('answers -32602 for unknown tools, a missing name and non-object arguments', async () => {
    const h = makeHarness();
    expect((await mcp(h.app, call('delete_everything'))).json.error.code).toBe(-32602);
    expect((await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })).json.error.code).toBe(-32602);
    expect((await mcp(h.app, call('list_agents', 'x'))).json.error.code).toBe(-32602);
    expect((await mcp(h.app, call('list_agents', null))).json.result.isError).toBe(false);
  });

  it('answers 403 with a scope challenge and -32024 when a write tool lacks moot:write', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { ...call('post_message', { to: 'grok', body: 'x' }), id: 'w1' }, { token: TOKENS.readScope });
    expect(r.status).toBe(403);
    expect(r.res.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="moot:write", resource_metadata="${RESOURCE_METADATA}"`
    );
    expect(r.json).toEqual({
      jsonrpc: '2.0',
      id: 'w1',
      error: { code: -32024, message: 'Forbidden', data: { reason: 'insufficient_scope', required_scope: 'moot:write' } }
    });
    expect(h.messages.calls).toHaveLength(0);
    expect(h.audit.entries).toContainEqual(
      expect.objectContaining({ agentId: 'duet', action: 'auth.insufficient_scope', target: 'moot:write', ok: false, channel: 'mcp' })
    );
    // Read tools only need moot:read.
    expect((await mcp(h.app, call('read_messages'), { token: TOKENS.readScope })).json.result.isError).toBe(false);
  });

  it('answers read_only_agent (not a scope challenge) when a read-only agent calls a write tool', async () => {
    const h = makeHarness();
    for (const [tool, args] of [
      ['post_message', { to: 'grok', body: 'x' }],
      ['ack', { up_to_seq: 3 }],
      ['update_thread_members', { thread_id: 'thr_x', add: ['duet'] }]
    ] as const) {
      const r = await mcp(h.app, call(tool, args), { token: TOKENS.dot });
      expect(r.status).toBe(200);
      expect(r.json.result.isError).toBe(true);
      expect(r.json.result.structuredContent.error.code).toBe('read_only_agent');
    }
    expect(h.messages.calls).toHaveLength(0);
  });
});

describe('events/*', () => {
  it('routes events/list, subscribe and unsubscribe to EventsService', async () => {
    const h = makeHarness();
    const list = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'events/list' }, { token: TOKENS.dot });
    expect(list.json.result).toEqual({ events: [{ name: 'message.created' }], resultType: 'complete' });
    expect(h.events.last()).toMatchObject({ method: 'list', ctx: { channel: 'mcp', principal: { agentId: 'dot' } }, args: [{}] });

    const params = { name: 'message.created', arguments: {}, delivery: { mode: 'webhook', url: 'https://example.com/hook', secret: 'whsec_x' } };
    const sub = await mcp(h.app, { jsonrpc: '2.0', id: 2, method: 'events/subscribe', params }, { token: TOKENS.dot });
    expect(sub.json.result).toEqual({ id: 'sub_abc', refreshBefore: '2026-12-16T00:00:00.000Z', cursor: null, truncated: false, resultType: 'complete' });
    expect(h.events.last()).toMatchObject({ method: 'subscribe', args: [params] });

    const unsub = await mcp(h.app, { jsonrpc: '2.0', id: 3, method: 'events/unsubscribe', params }, { token: TOKENS.dot });
    expect(unsub.json.result).toEqual({ resultType: 'complete' });
    expect(h.events.last().method).toBe('unsubscribe');
  });

  it('requires moot:events: 403 with WWW-Authenticate and -32024', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 5, method: 'events/subscribe', params: {} }, { token: TOKENS.noEvents });
    expect(r.status).toBe(403);
    expect(r.res.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="moot:events", resource_metadata="${RESOURCE_METADATA}"`
    );
    expect(r.json.error).toEqual({ code: -32024, message: 'Forbidden', data: { reason: 'insufficient_scope', required_scope: 'moot:events' } });
    expect(h.events.calls).toHaveLength(0);
    expect(h.audit.entries.at(-1)).toMatchObject({ action: 'auth.insufficient_scope', target: 'moot:events' });
  });

  it('returns a JsonRpcError from EventsService as the JSON-RPC error, honouring httpStatus', async () => {
    const h = makeHarness();
    h.events.failNext = new JsonRpcError(-32015, 'CallbackEndpointError', { reason: 'timeout' });
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 6, method: 'events/subscribe', params: {} }, { token: TOKENS.dot });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ jsonrpc: '2.0', id: 6, error: { code: -32015, message: 'CallbackEndpointError', data: { reason: 'timeout' } } });

    h.events.failNext = new JsonRpcError(-32024, 'Forbidden', { reason: 'events_not_enabled' }, 403);
    const f = await mcp(h.app, { jsonrpc: '2.0', id: 7, method: 'events/list' }, { token: TOKENS.dot });
    expect(f.status).toBe(403);
    expect(f.json.error).toEqual({ code: -32024, message: 'Forbidden', data: { reason: 'events_not_enabled' } });
  });

  it('maps unexpected events errors to -32603', async () => {
    const h = makeHarness();
    h.events.failNext = new Error('boom');
    const r = await mcp(h.app, { jsonrpc: '2.0', id: 8, method: 'events/list' }, { token: TOKENS.dot });
    expect(r.json.error).toEqual({ code: -32603, message: 'Internal error' });
  });
});

describe('authentication on /mcp', () => {
  it('answers 401 with the uniform body and the resource_metadata challenge', async () => {
    const h = makeHarness();
    for (const token of [null, 'moot_sk_wrong', 'moot_at_expired', 'something-else']) {
      const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'initialize' }, { token });
      expect(r.status).toBe(401);
      expect(r.res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`);
      expect(r.json).toEqual({ error: { code: 'unauthorized', message: 'Missing or invalid credentials' } });
    }
    expect(h.audit.entries.map((e) => e.target)).toEqual(['none', 'moot_sk_', 'moot_at_', 'other']);
    for (const e of h.audit.entries) expect(e).toMatchObject({ agentId: null, action: 'auth.failed', ok: false, channel: 'mcp' });
    const audited = JSON.stringify(h.audit.entries);
    expect(audited).not.toContain('wrong');
    expect(audited).not.toContain('expired');
    expect(audited).not.toContain('something-else');
  });
});

describe("an agent's own address (/mcp?agent=<id>)", () => {
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } };

  it('reports its own server name and says which agent the connection is', async () => {
    const h = makeHarness();
    const r = await mcp(h.app, init, { path: '/mcp?agent=grok' });
    expect(r.status).toBe(200);
    expect(r.json.result.serverInfo).toEqual({ name: 'moot-grok', version: SERVER_VERSION });
    expect(r.json.result.instructions).toContain('This connection is the Moot agent "grok"');
    expect(r.json.result.instructions).toContain(SERVER_INSTRUCTIONS);

    const d = await mcp(h.app, { jsonrpc: '2.0', id: 2, method: 'server/discover' }, { path: '/mcp?agent=grok' });
    expect(d.json.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('moot-grok');
    expect(d.json.result.instructions).toBe(r.json.result.instructions);

    const call = await mcp(h.app, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_agents' } }, { path: '/mcp?agent=grok' });
    expect(call.json.result.isError).toBe(false);
  });

  it("refuses another agent's credential before running anything", async () => {
    const h = makeHarness();
    for (const path of ['/mcp?agent=duet', '/mcp?agent=', '/mcp?agent=GROK', '/mcp?agent=duet&agent=grok']) {
      const r = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents' } }, { path });
      expect(r.status, path).toBe(403);
      expect(r.json.error, path).toMatchObject({ code: -32024, data: { reason: 'agent_mismatch' } });
    }
    expect(h.messages.calls).toHaveLength(0);
  });

  it('still asks for a credential first', async () => {
    const r = await mcp(makeHarness().app, init, { path: '/mcp?agent=grok', token: null });
    expect(r.status).toBe(401);
    expect(r.res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}?agent=grok"`);
    const odd = await mcp(makeHarness().app, init, { path: '/mcp?agent=%22%20x', token: null });
    expect(odd.res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`);
  });
});

describe('approval tools', () => {
  const run = (name: string, args: unknown) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

  it('pass their input to the approval service and need moot:write', async () => {
    const h = makeHarness();
    const asked = await mcp(h.app, run('request_approval', { action: 'Delete the old backup', message_id: null, owner: 'grok' }));
    expect(asked.json.result.structuredContent.approve_url).toContain('/admin/approvals/apr_');
    expect(h.approvals.last()).toMatchObject({ method: 'requestApproval', args: [{ action: 'Delete the old backup' }] });
    expect(h.approvals.last().args[0]).not.toHaveProperty('owner');

    const used = await mcp(h.app, run('use_approval', { approval: 'apr_x' }));
    expect(used.json.result).toMatchObject({ isError: false, structuredContent: { authorized: false, status: 'pending' } });
    expect((await mcp(h.app, run('use_approval', { approval: 'apr_x' }), { token: TOKENS.readScope })).status).toBe(403);
    expect((await mcp(h.app, run('use_approval', { approval: 'apr_x' }), { token: TOKENS.dot })).json.result.structuredContent.error.code).toBe('read_only_agent');
    expect(h.approvals.calls).toHaveLength(2);
  });

  it('are offered and mentioned only where the owner turned approvals on', async () => {
    const h = makeHarness();
    const see = async (token: string) => {
      const list = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token });
      const init = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { token });
      const discover = await mcp(h.app, { jsonrpc: '2.0', id: 1, method: 'server/discover' }, { token });
      expect(discover.json.result.instructions).toBe(init.json.result.instructions);
      return { tools: list.json.result.tools as Array<{ name: string; description: string }>, instructions: init.json.result.instructions as string };
    };
    const off = await see(TOKENS.grok);
    expect(JSON.stringify(off)).not.toMatch(/_approval/);
    expect(off.instructions).toBe(SERVER_INSTRUCTIONS);

    const on = await see(TOKENS.approvals);
    expect(on.tools.map((t) => t.name)).toEqual([...off.tools.map((t) => t.name), 'request_approval', 'use_approval']);
    const text = (name: string) => on.tools.find((t) => t.name === name)!.description;
    for (const name of ['read_messages', 'wait_for_messages']) {
      expect(text(name)).toMatch(/cannot authorize/);
      expect(text(name)).toMatch(/only use_approval answering authorized true does/);
    }
    expect(text('use_approval')).toMatch(/exactly the `action` in the answer, once/);
    expect(text('use_approval')).toMatch(/does not replace a confirmation that your app or provider asks for/);
    expect(on.instructions).toMatch(/cannot authorize.*use_approval answering authorized true/s);
  });
});
