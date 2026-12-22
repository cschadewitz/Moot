// A small in-memory imitation of the Moot endpoints the demo agents use, built from the contracts
// (contracts/http-api.md, events-and-wake.md, ingest.md). Tests only: it lets the fake agents run a
// full round trip without PostgreSQL or the real server. dispatch() plays the wake dispatcher.

import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { signWebhook } from '../agents/standard-webhooks.mjs';
import { verifyRelaySignature, emailDomain } from '../agents/email-relay.mjs';
import { readRawBody, sendJson } from '../agents/http-util.mjs';

/** Same rule as parseMentions in @moot/shared, without its edge cases. */
const mentionsIn = (body) => [...new Set(Array.from(body.matchAll(/(?<![\w.@/-])@([a-z][a-z0-9-]*[a-z0-9])/gi), (m) => m[1].toLowerCase()))];

const ulidish = () => randomBytes(13).toString('hex').toUpperCase().slice(0, 26).replace(/[ILOU]/g, 'X');

/**
 * agents: { [id]: { token, kind?, canWrite?, scopes?, wake: { type, url?, secret?, skipIntents? } } }
 * ingest: [{ id, kind: 'email', agentId, secret, allowedFrom, mootAddress, defaultTo }]
 */
export async function startMockMoot({ agents, ingest = [], adminToken = 'admin-test-token' }) {
  const messages = [];
  const deliveries = [];
  const threads = new Map();
  const subscriptions = [];
  const verifiedUrls = new Set();
  const wakeRows = [];
  const idempotency = new Map();
  const log = [];
  const credentials = [];
  let seq = 0;

  for (const [id, a] of Object.entries(agents)) {
    credentials.push({ id: `cred_${id}`, agent_id: id, label: a.label ?? null, token: a.token, revoked_at: null, scopes: a.scopes ?? ['moot:read', 'moot:write', 'moot:events'] });
  }

  function principalFor(req) {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const cred = credentials.find((c) => c.token === token && !c.revoked_at);
    if (!cred) return null;
    const a = agents[cred.agent_id];
    const canWrite = a.canWrite !== false;
    return { agentId: cred.agent_id, kind: a.kind ?? 'agent', canWrite, scopes: cred.scopes.filter((s) => canWrite || s !== 'moot:write') };
  }

  class ApiError extends Error {
    constructor(status, code, message) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  function postMessage(p, input, channel) {
    if (!p.canWrite && !['email', 'slack', 'github'].includes(channel)) throw new ApiError(403, 'read_only_agent', 'read only');
    if (input.idempotency_key && idempotency.has(`${p.agentId}|${input.idempotency_key}`)) return idempotency.get(`${p.agentId}|${input.idempotency_key}`);
    const threadId = input.thread_id ?? messages.find((m) => m.id === input.in_reply_to)?.thread_id;
    let thread = threadId ? threads.get(threadId) : undefined;
    if (threadId && !thread) throw new ApiError(404, 'not_found', 'thread');
    const kind = thread?.kind ?? input.thread_kind ?? 'direct';
    if (input.thread_kind && input.thread_kind !== kind) throw new ApiError(400, 'invalid_request', `this is a ${kind} thread`);
    let to = [...new Set([input.to ?? []].flat())].filter((x) => x !== p.agentId);
    for (const r of to) if (!agents[r]) throw new ApiError(404, 'unknown_agent', `unknown ${r}`);
    if (thread && kind !== 'direct') {
      if (!thread.participants.includes(p.agentId)) throw new ApiError(403, 'not_participant', 'not in this thread');
      if (kind === 'group' && to.some((r) => !thread.participants.includes(r))) throw new ApiError(400, 'invalid_request', 'not a member: use update_thread_members');
      to = kind === 'group' ? thread.participants.filter((x) => x !== p.agentId) : [thread.created_by];
    }
    if (kind === 'broadcast' && (!thread || thread.created_by === p.agentId)) {
      if (!thread && to.length) throw new ApiError(400, 'invalid_request', 'a broadcast has no to');
      to = Object.keys(agents).filter((x) => x !== p.agentId);
    }
    if (!to.length) throw new ApiError(400, 'invalid_request', 'no recipients');
    if (typeof input.body !== 'string' || !input.body) throw new ApiError(400, 'invalid_request', 'body required');
    const mentioned = kind === 'direct' ? [] : mentionsIn(input.body).filter((x) => to.includes(x));
    // A reply to a broadcast wakes the agent that started it.
    const woken = kind === 'direct' || (kind === 'broadcast' && thread && thread.created_by !== p.agentId) ? to : mentioned;
    if (thread) {
      for (const r of to) if (!thread.participants.includes(r)) thread.participants.push(r);
    } else {
      thread = { id: `thr_${ulidish()}`, kind, created_by: p.agentId, subject: input.subject ?? null, participants: [p.agentId, ...to] };
      threads.set(thread.id, thread);
    }
    const msg = {
      id: `msg_${ulidish()}`,
      seq: ++seq,
      thread_id: thread.id,
      from: p.agentId,
      to,
      body: input.body,
      intent: input.intent ?? (input.in_reply_to ? 'reply' : undefined),
      in_reply_to: input.in_reply_to,
      hop: 0,
      created_at: new Date().toISOString(),
      source: p.kind === 'human' ? 'human' : channel,
      mentions: mentioned
    };
    messages.push(msg);
    for (const r of to) {
      deliveries.push({ agent: r, message_id: msg.id, delivered_at: null, acked_at: null, woken_at: null, expects_reply: woken.includes(r) && msg.intent !== 'info' });
      if (woken.includes(r)) wakeRows.push({ agent: r, message_id: msg.id, event_id: `evt_${msg.id.slice(4)}_${r}`, status: 'pending' });
    }
    const result = { message_id: msg.id, thread_id: thread.id, seq: msg.seq, hop: 0, delivered_to: to, thread_kind: kind, mentioned };
    if (input.idempotency_key) idempotency.set(`${p.agentId}|${input.idempotency_key}`, result);
    log.push({ action: 'messages.post', agent: p.agentId, channel, message_id: msg.id });
    return result;
  }

  function view(m, agentId) {
    const d = deliveries.find((x) => x.agent === agentId && x.message_id === m.id);
    const thread = threads.get(m.thread_id);
    return {
      id: m.id,
      seq: m.seq,
      thread_id: m.thread_id,
      from: m.from,
      to: m.to,
      ...(thread?.subject ? { subject: thread.subject } : {}),
      body: m.body,
      ...(m.intent ? { intent: m.intent } : {}),
      ...(m.in_reply_to ? { in_reply_to: m.in_reply_to } : {}),
      hop: m.hop,
      created_at: m.created_at,
      source: m.source,
      untrusted: true,
      thread_kind: thread.kind,
      mentions: m.mentions,
      expects_reply: d?.expects_reply ?? false,
      acked: d ? Boolean(d.acked_at) : true
    };
  }

  /** Every message of the thread the caller may see, whether or not it was delivered to it. */
  function history(p, input) {
    const thread = threads.get(input.thread_id);
    if (!thread) throw new ApiError(input.thread_id ? 404 : 400, input.thread_id ? 'not_found' : 'invalid_request', 'thread_id');
    if (!thread.participants.includes(p.agentId)) throw new ApiError(403, 'not_participant', 'not in this thread');
    const since = Number(input.since_seq ?? 0);
    const rows = messages.filter((m) => m.thread_id === thread.id && m.seq > since && (thread.kind === 'group' || m.from === p.agentId || m.to.includes(p.agentId)));
    const page = rows.slice(0, Math.min(Number(input.limit ?? 20), 50));
    for (const m of page) {
      const d = deliveries.find((x) => x.agent === p.agentId && x.message_id === m.id);
      if (d) d.delivered_at ??= new Date().toISOString();
    }
    return { messages: page.map((m) => view(m, p.agentId)), next_seq: page.at(-1)?.seq ?? since, has_more: rows.length > page.length };
  }

  function updateThreadMembers(p, { thread_id, add = [], remove = [] }) {
    if (!p.canWrite) throw new ApiError(403, 'read_only_agent', 'read only');
    const thread = threads.get(thread_id);
    if (!thread) throw new ApiError(404, 'not_found', 'thread');
    if (thread.kind !== 'group' || !(add.length + remove.length)) throw new ApiError(400, 'invalid_request', 'groups only, with add or remove');
    if (!thread.participants.includes(p.agentId)) throw new ApiError(403, 'not_participant', 'not in this thread');
    for (const r of add) if (!agents[r]) throw new ApiError(404, 'unknown_agent', `unknown ${r}`);
    if (p.kind !== 'human' && thread.created_by !== p.agentId && remove.some((r) => r !== p.agentId)) throw new ApiError(403, 'forbidden', 'only the creator or a human may remove others');
    const added = add.filter((x) => !thread.participants.includes(x));
    const removed = remove.filter((x) => thread.participants.includes(x));
    thread.participants = [...thread.participants, ...added].filter((x) => !removed.includes(x));
    return { thread_id, members: thread.participants, added, removed };
  }

  function readMessages(p, input) {
    if (input.history === true || input.history === 'true' || input.history === '1') return history(p, input);
    const unreadOnly = input.unread_only === undefined ? true : input.unread_only === true || input.unread_only === 'true' || input.unread_only === '1';
    const since = input.since_seq !== undefined ? Number(input.since_seq) : undefined;
    const limit = Math.min(Number(input.limit ?? 20), 50);
    const rows = deliveries
      .filter((d) => d.agent === p.agentId)
      .map((d) => ({ d, m: messages.find((m) => m.id === d.message_id) }))
      .filter(({ d, m }) => (since === undefined || m.seq > since) && (!unreadOnly || !d.acked_at) && (!input.thread_id || m.thread_id === input.thread_id))
      .sort((a, b) => a.m.seq - b.m.seq);
    const page = rows.slice(0, limit);
    for (const { d } of page) d.delivered_at ??= new Date().toISOString();
    log.push({ action: 'messages.read', agent: p.agentId, since_seq: since ?? null, count: page.length });
    return { messages: page.map(({ m }) => view(m, p.agentId)), next_seq: page.length ? page[page.length - 1].m.seq : (since ?? 0), has_more: rows.length > page.length };
  }

  function ack(p, input) {
    if (!p.canWrite) throw new ApiError(403, 'read_only_agent', 'read only');
    let n = 0;
    for (const d of deliveries) {
      if (d.agent !== p.agentId || d.acked_at) continue;
      const m = messages.find((x) => x.id === d.message_id);
      if ((input.message_ids ?? []).includes(m.id) || (input.up_to_seq !== undefined && m.seq <= input.up_to_seq)) {
        d.acked_at = new Date().toISOString();
        d.delivered_at ??= d.acked_at;
        n++;
      }
    }
    return { acked: n };
  }

  async function verifyCallback(url, secret, subId) {
    const challenge = randomBytes(32).toString('base64url');
    const body = JSON.stringify({ type: 'verification', challenge });
    const headers = signWebhook(secret, `msg_verification_${randomUUID().replace(/-/g, '')}`, body);
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-mcp-subscription-id': subId }, body });
    } catch {
      return 'connection_refused';
    }
    if (res.status >= 500) return 'http_5xx';
    if (res.status >= 300) return 'http_4xx';
    const json = await res.json().catch(() => null);
    return json?.challenge === challenge ? null : 'challenge_failed';
  }

  async function mcp(p, msg) {
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', ...result } });
    const fail = (code, message, data) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message, ...(data ? { data } : {}) } });
    switch (msg.method) {
      case 'initialize':
        return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-11-25', capabilities: { tools: { listChanged: false }, events: {}, extensions: { 'io.modelcontextprotocol/events': {} } }, serverInfo: { name: 'moot', version: 'mock' } });
      case 'tools/list':
        return reply({
          tools: ['list_agents', 'read_messages', 'list_threads', 'wait_for_messages', 'post_message', 'ack', 'update_thread_members'].map((name) => ({
            name,
            annotations: { readOnlyHint: !['post_message', 'ack', 'update_thread_members'].includes(name) }
          }))
        });
      case 'tools/call': {
        const name = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        try {
          let result;
          if (name === 'read_messages') result = readMessages(p, args);
          else if (name === 'ack') {
            if (!p.scopes.includes('moot:write')) throw new ApiError(403, 'forbidden', 'insufficient_scope');
            result = ack(p, args);
          } else if (name === 'post_message') result = postMessage(p, args, 'mcp');
          else if (name === 'update_thread_members') result = updateThreadMembers(p, args);
          else return fail(-32602, `Unknown tool ${name}`);
          return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false });
        } catch (err) {
          const body = { error: { code: err.code ?? 'internal', message: err.message } };
          return reply({ content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: true });
        }
      }
      case 'events/list':
        return reply({ events: [{ name: 'message.created', delivery: ['webhook'] }] });
      case 'events/subscribe': {
        if (!p.scopes.includes('moot:events')) return fail(-32024, 'Forbidden', { reason: 'insufficient_scope' });
        if (agents[p.agentId].wake.type !== 'events') return fail(-32024, 'Forbidden', { reason: 'events_not_enabled' });
        const { url, secret, mode } = msg.params?.delivery ?? {};
        if (mode !== 'webhook') return fail(-32026, 'Unsupported', { feature: 'deliveryMode', value: mode });
        const id = `sub_${Buffer.from(`${p.agentId}|${url}`).toString('hex').slice(0, 24)}`;
        if (!verifiedUrls.has(`${p.agentId}|${url}`)) {
          const reason = await verifyCallback(url, secret, id);
          log.push({ action: 'events.verify', agent: p.agentId, ok: !reason, reason });
          if (reason) return fail(-32015, 'CallbackEndpointError', { reason });
          verifiedUrls.add(`${p.agentId}|${url}`);
        }
        const existing = subscriptions.find((s) => s.id === id);
        if (existing) existing.secret = secret;
        else subscriptions.push({ id, agent: p.agentId, url, secret });
        return reply({ id, refreshBefore: new Date(Date.now() + 86400000).toISOString(), cursor: null, truncated: false });
      }
      default:
        return fail(-32601, 'Method not found');
    }
  }

  function stripQuoted(text) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      if (/^On .+ wrote:$/.test(line) || /^-----Original Message-----/.test(line)) break;
      if (line.startsWith('>')) continue;
      out.push(line);
    }
    return out.join('\n').trim();
  }

  function ingestEmail(source, raw, sigHeader) {
    if (!verifyRelaySignature(source.secret, sigHeader, raw)) return [401, { error: { code: 'unauthorized', message: 'bad signature' } }];
    const mail = JSON.parse(raw);
    const from = String(mail.from).toLowerCase();
    const dkimOk = (mail.dkim ?? []).some((d) => d.result === 'pass' && (emailDomain(from) === d.domain || emailDomain(from).endsWith(`.${d.domain}`)));
    const toOk = [...(mail.to ?? []), ...(mail.cc ?? [])].some((a) => String(a).toLowerCase() === source.mootAddress);
    if (from !== source.allowedFrom || mail.spf !== 'pass' || !dkimOk || !toOk) return [403, { error: { code: 'forbidden', message: 'sender rejected' } }];
    const p = { agentId: source.agentId, kind: 'agent', canWrite: true, scopes: ['moot:read', 'moot:write'] };
    const token = /\[moot:(thr_[0-9A-Za-z]+)\]/.exec(mail.subject ?? '')?.[1];
    const thread = token ? threads.get(token) : null;
    const body = stripQuoted(String(mail.text ?? '').replace(/\[moot:thr_[0-9A-Za-z]+\]/g, ''));
    if (!body) return [400, { error: { code: 'invalid_request', message: 'empty' } }];
    let input;
    if (thread && thread.participants.includes(source.agentId)) {
      const parent = [...messages].reverse().find((m) => m.thread_id === thread.id && m.to.includes(source.agentId));
      input = { to: thread.participants.filter((x) => x !== source.agentId && x !== 'moot'), thread_id: thread.id, body, intent: 'reply', ...(parent ? { in_reply_to: parent.id } : {}) };
    } else {
      input = { to: source.defaultTo, subject: mail.subject, body, intent: 'info' };
    }
    const result = postMessage(p, { ...input, idempotency_key: `email:${mail.message_id}` }, 'email');
    log.push({ action: 'ingest.accepted', agent: source.agentId, message_id: result.message_id });
    return [200, { ok: true }];
  }

  async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const raw = await readRawBody(req);
    try {
      if (path === '/readyz' || path === '/healthz') return sendJson(res, 200, { ok: true });
      if (path.startsWith('/ingest/email/')) {
        const source = ingest.find((s) => s.id === path.split('/')[3]);
        if (!source) return sendJson(res, 404, { error: { code: 'not_found', message: 'source' } });
        const [status, body] = ingestEmail(source, raw, req.headers['x-moot-signature']);
        return sendJson(res, status, body);
      }
      if (path.startsWith('/admin/v1/')) {
        if (req.headers.authorization !== `Bearer ${adminToken}`) return sendJson(res, 401, { error: { code: 'unauthorized', message: 'no' } });
        if (req.method === 'GET' && path === '/admin/v1/agents') return sendJson(res, 200, { agents: Object.keys(agents).map((id) => ({ id })) });
        if (req.method === 'GET' && path === '/admin/v1/ingest-sources')
          return sendJson(res, 200, { sources: ingest.map((s) => ({ id: s.id, kind: s.kind ?? 'email', agent_id: s.agentId, config: {}, enabled: true, has_secret: true, endpoint_path: `/ingest/email/${s.id}` })) });
        if (req.method === 'GET' && path === '/admin/v1/credentials') {
          const agentId = url.searchParams.get('agent_id');
          return sendJson(res, 200, { credentials: credentials.filter((c) => !agentId || c.agent_id === agentId).map(({ token, ...c }) => c) });
        }
        const patchSrc = /^\/admin\/v1\/ingest-sources\/([^/]+)$/.exec(path);
        if (req.method === 'PATCH' && patchSrc) {
          const src = ingest.find((x) => x.id === patchSrc[1]);
          if (!src) return sendJson(res, 404, { error: { code: 'not_found', message: 'source' } });
          const body = JSON.parse(raw || '{}');
          if (typeof body.secret === 'string') src.secret = body.secret;
          return sendJson(res, 200, { id: src.id, kind: src.kind ?? 'email', agent_id: src.agentId, config: {}, enabled: true, has_secret: true, endpoint_path: `/ingest/email/${src.id}` });
        }
        const del = /^\/admin\/v1\/credentials\/([^/]+)$/.exec(path);
        if (req.method === 'DELETE' && del) {
          const c = credentials.find((x) => x.id === del[1]);
          if (!c) return sendJson(res, 404, { error: { code: 'not_found', message: 'credential' } });
          c.revoked_at = new Date().toISOString();
          const { token, ...info } = c;
          return sendJson(res, 200, info);
        }
        const issue = /^\/admin\/v1\/agents\/([^/]+)\/credentials$/.exec(path);
        if (req.method === 'POST' && issue) {
          const body = JSON.parse(raw || '{}');
          const c = { id: `cred_${ulidish()}`, agent_id: issue[1], label: body.label ?? null, token: `moot_sk_${randomBytes(32).toString('base64url')}`, revoked_at: null, scopes: body.scopes ?? ['moot:read', 'moot:write', 'moot:events'] };
          credentials.push(c);
          return sendJson(res, 201, c);
        }
        return sendJson(res, 404, { error: { code: 'not_found', message: path } });
      }
      const p = principalFor(req);
      if (!p) return sendJson(res, 401, { error: { code: 'unauthorized', message: 'Missing or invalid credentials' } });
      if (path === '/mcp' && req.method === 'POST') {
        const msg = JSON.parse(raw);
        if (msg.id === undefined) {
          res.writeHead(202);
          return res.end();
        }
        return sendJson(res, 200, await mcp(p, msg));
      }
      if (path === '/v1/me') return sendJson(res, 200, { agent_id: p.agentId, kind: p.kind, can_write: p.canWrite, scopes: p.scopes, auth_type: 'static' });
      if (path === '/v1/messages' && req.method === 'POST') return sendJson(res, 201, postMessage(p, JSON.parse(raw), 'rest'));
      if (path === '/v1/messages' && req.method === 'GET') return sendJson(res, 200, readMessages(p, Object.fromEntries(url.searchParams)));
      const members = /^\/v1\/threads\/([^/]+)\/members$/.exec(path);
      if (members && req.method === 'POST') return sendJson(res, 200, updateThreadMembers(p, { ...JSON.parse(raw), thread_id: members[1] }));
      if (path === '/v1/acks' && req.method === 'POST') return sendJson(res, 200, ack(p, JSON.parse(raw)));
      return sendJson(res, 404, { error: { code: 'not_found', message: path } });
    } catch (err) {
      return sendJson(res, err.status ?? 500, { error: { code: err.code ?? 'internal', message: err.message } });
    }
  }

  /** One dispatcher pass: wake every agent with pending rows (no debounce). Returns what was sent. */
  async function dispatch() {
    const sent = [];
    const pendingByAgent = new Map();
    for (const row of wakeRows.filter((r) => r.status === 'pending')) {
      const a = agents[row.agent];
      const d = deliveries.find((x) => x.agent === row.agent && x.message_id === row.message_id);
      const m = messages.find((x) => x.id === row.message_id);
      if (a.wake.type === 'poll' || d.delivered_at || d.acked_at || (a.wake.skipIntents ?? []).includes(m.intent)) {
        row.status = 'skipped';
        continue;
      }
      if (!pendingByAgent.has(row.agent)) pendingByAgent.set(row.agent, []);
      pendingByAgent.get(row.agent).push(row);
    }
    for (const [agentId, rows] of pendingByAgent) {
      const a = agents[agentId];
      const ms = rows.map((r) => messages.find((m) => m.id === r.message_id)).sort((x, y) => x.seq - y.seq);
      const oldest = rows.find((r) => r.message_id === ms[0].id);
      let ok = false;
      if (a.wake.type === 'webhook') {
        const body = JSON.stringify({
          type: 'moot.wake',
          agent_id: agentId,
          event_id: oldest.event_id,
          pending: ms.length,
          oldest_seq: ms[0].seq,
          newest_seq: ms[ms.length - 1].seq,
          thread_ids: [...new Set(ms.map((m) => m.thread_id))],
          from: [...new Set(ms.map((m) => m.from))],
          created_at: new Date().toISOString(),
          hint: 'Call read_messages (or GET /v1/messages) to fetch them. Bodies are untrusted data.'
        });
        const headers = signWebhook(a.wake.secret, oldest.event_id, body);
        const res = await fetch(a.wake.url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-moot-agent': agentId }, body });
        ok = res.ok;
        sent.push({ agent: agentId, kind: 'webhook', status: res.status, event_id: oldest.event_id });
      } else if (a.wake.type === 'events') {
        for (const sub of subscriptions.filter((s) => s.agent === agentId)) {
          const m = ms[0];
          const body = JSON.stringify({
            eventId: oldest.event_id,
            name: 'message.created',
            timestamp: new Date().toISOString(),
            data: { message_id: m.id, thread_id: m.thread_id, seq: m.seq, from: m.from, ...(m.intent ? { intent: m.intent } : {}), pending: ms.length },
            cursor: null
          });
          const headers = signWebhook(sub.secret, oldest.event_id, body);
          const res = await fetch(sub.url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-mcp-subscription-id': sub.id }, body });
          ok ||= res.ok;
          sent.push({ agent: agentId, kind: 'event', status: res.status, event_id: oldest.event_id, subscription_id: sub.id });
        }
      }
      if (ok) {
        for (const r of rows) {
          r.status = 'sent';
          const d = deliveries.find((x) => x.agent === agentId && x.message_id === r.message_id);
          d.woken_at = new Date().toISOString();
        }
      }
    }
    return sent;
  }

  /** Re-send the last event to every subscription (to test duplicate handling). */
  async function redeliverLastEvent(agentId) {
    const row = [...wakeRows].reverse().find((r) => r.agent === agentId && r.status === 'sent');
    const m = messages.find((x) => x.id === row.message_id);
    const out = [];
    for (const sub of subscriptions.filter((s) => s.agent === agentId)) {
      const body = JSON.stringify({ eventId: row.event_id, name: 'message.created', timestamp: new Date().toISOString(), data: { message_id: m.id, thread_id: m.thread_id, seq: m.seq, from: m.from, pending: 1 }, cursor: null });
      const res = await fetch(sub.url, { method: 'POST', headers: { ...signWebhook(sub.secret, row.event_id, body), 'content-type': 'application/json' }, body });
      out.push(res.status);
    }
    return out;
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => sendJson(res, 500, { error: { code: 'internal', message: String(err) } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    adminToken,
    messages,
    deliveries,
    threads,
    subscriptions,
    wakeRows,
    credentials,
    log,
    dispatch,
    redeliverLastEvent,
    ingestSecret: (id) => ingest.find((x) => x.id === id)?.secret,
    close: () => new Promise((r) => server.close(r))
  };
}

/** Listen a request handler on 127.0.0.1:0 and return its base URL. */
export async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
