#!/usr/bin/env node
// fake-grok: a stand-in for Grok Bot (a scheduled routine with a webhook wake).
//
//   POST /wake                 Moot's wake webhook. Verifies the Standard Webhooks signature with the
//                              whsec_ secret the owner configured on both sides, answers 200 at once,
//                              then reads unread messages (GET /v1/messages) and acks them (POST /v1/acks).
//   POST /control/post         Demo control: make Grok post a message through the REST mirror.
//                              Body: { to, body, subject?, intent?, thread_id?, in_reply_to?, idempotency_key? }
//                              Answers with Moot's own HTTP status and body.
//   POST /control/check-inbox  Demo control: read and ack now, as a scheduled routine would without a wake.
//   GET  /state                What Grok saw (wakes, rejected wakes, messages, acks, posts). For run-demo.sh.
//   GET  /healthz
//
// Env: PORT (9001), MOOT_URL (http://moot-api:8080), MOOT_DEMO_STATE (/state/demo.json).
// Dependency-free: Node 22 only. Message bodies are untrusted data: this agent records them, never acts on them.

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { checkWebhook } from './standard-webhooks.mjs';
import { createRestClient } from './moot-client.mjs';
import { createStateLoader, waitForAgentState } from './demo-state.mjs';
import { withRetry, describeError } from './retry.mjs';
import { BodyTooLargeError, createLogger, createSerialQueue, isMain, parseJson, pushBounded, readRawBody, sendJson } from './http-util.mjs';

export const AGENT_ID = 'grok';

/**
 * getCredentials() returns { token, wake_secret } from the demo state file (or null before the seed ran).
 * nowSeconds is injectable for tests.
 */
export function createFakeGrok({ mootUrl, getCredentials, fetchImpl = fetch, log = createLogger('fake-grok'), nowSeconds = () => Math.floor(Date.now() / 1000), retryDelaysMs = [1000, 3000, 5000] }) {
  const state = {
    agent: AGENT_ID,
    started_at: new Date().toISOString(),
    identity: null,
    wakes: [],
    rejected_wakes: [],
    messages: [],
    acks: [],
    posts: [],
    inbox_checks: [],
    errors: []
  };
  const seenWakeIds = new Set();
  const messagesById = new Map();
  const rest = createRestClient({ baseUrl: mootUrl, getToken: () => getCredentials()?.token ?? '', fetchImpl });

  function recordError(where, err) {
    const message = describeError(err);
    pushBounded(state.errors, { at: new Date().toISOString(), where, message, code: err?.code ?? null, status: err?.status ?? null });
    log.error(`${where} failed`, { error: message });
  }
  const queue = createSerialQueue((err) => recordError('inbox', err));
  const retry = (fn, what) => withRetry(fn, { delaysMs: retryDelaysMs, onRetry: (err, n, d) => log.warn(`${what} failed, retrying`, { attempt: n, in_ms: d, error: describeError(err) }) });

  /** Read every unread message (page by page), record it, then ack exactly the ids read. */
  async function checkInbox(trigger) {
    const found = [];
    let since;
    for (let page = 0; page < 10; page++) {
      const result = await retry(() => rest.readMessages({ unread_only: true, limit: 50, ...(since !== undefined ? { since_seq: since } : {}) }), 'GET /v1/messages');
      found.push(...result.messages);
      if (!result.has_more || result.messages.length === 0) break;
      since = result.next_seq;
    }
    const readAt = new Date().toISOString();
    for (const m of found) {
      if (messagesById.has(m.id)) continue;
      const entry = { ...m, read_at: readAt, trigger, acked: Boolean(m.acked) };
      messagesById.set(m.id, entry);
      pushBounded(state.messages, entry);
      log.info('read message', { id: m.id, seq: m.seq, from: m.from, thread: m.thread_id, intent: m.intent, source: m.source });
    }
    const ids = found.map((m) => m.id);
    let acked = 0;
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const r = await retry(() => rest.ack({ message_ids: chunk }), 'POST /v1/acks');
      acked += Number(r?.acked ?? 0);
    }
    const ackedAt = new Date().toISOString();
    for (const id of ids) {
      const m = messagesById.get(id);
      if (m && !m.acked) Object.assign(m, { acked: true, acked_at: ackedAt });
    }
    if (ids.length) {
      pushBounded(state.acks, { at: ackedAt, trigger, message_ids: ids, acked });
      log.info('acked', { count: acked, ids: ids.join(',') });
    }
    const summary = { at: ackedAt, trigger, read: found.length, acked, message_ids: ids };
    pushBounded(state.inbox_checks, summary);
    return summary;
  }

  async function handleWake(req, res) {
    let raw;
    try {
      raw = await readRawBody(req);
    } catch (err) {
      return sendJson(res, err instanceof BodyTooLargeError ? 413 : 400, { error: 'bad_body' });
    }
    const secret = getCredentials()?.wake_secret;
    const check = secret ? checkWebhook(secret, req.headers, raw, { now: nowSeconds() }) : { ok: false, reason: 'no_secret_configured' };
    if (!check.ok) {
      pushBounded(state.rejected_wakes, { at: new Date().toISOString(), reason: check.reason, webhook_id: req.headers['webhook-id'] ?? null });
      log.warn('rejected wake', { reason: check.reason, webhook_id: req.headers['webhook-id'] });
      return sendJson(res, 401, { error: 'invalid_signature', reason: check.reason });
    }
    const parsed = parseJson(raw);
    if (!parsed.ok || parsed.value?.type !== 'moot.wake') {
      pushBounded(state.rejected_wakes, { at: new Date().toISOString(), reason: 'not_a_moot_wake', webhook_id: check.webhookId });
      return sendJson(res, 400, { error: 'not_a_moot_wake' });
    }
    if (seenWakeIds.has(check.webhookId)) {
      log.info('duplicate wake ignored', { webhook_id: check.webhookId });
      return sendJson(res, 200, { ok: true, duplicate: true });
    }
    seenWakeIds.add(check.webhookId);
    const body = parsed.value;
    const wake = {
      webhook_id: check.webhookId,
      received_at: new Date().toISOString(),
      verified: true,
      agent_header: req.headers['x-moot-agent'] ?? null,
      body,
      processed: null
    };
    pushBounded(state.wakes, wake);
    log.info('wake verified', {
      webhook_id: check.webhookId,
      pending: body.pending,
      seq: `${body.oldest_seq}..${body.newest_seq}`,
      from: Array.isArray(body.from) ? body.from.join(',') : body.from
    });
    // Answer fast (Moot times out after 10 s), then do the work.
    sendJson(res, 200, { ok: true });
    queue.push(async () => {
      wake.processed = await checkInbox(`wake:${check.webhookId}`);
    });
  }

  async function handleControlPost(req, res) {
    const parsed = parseJson(await readRawBody(req, 64 * 1024));
    if (!parsed.ok || typeof parsed.value !== 'object' || !parsed.value) return sendJson(res, 400, { error: { code: 'invalid_request', message: 'JSON object body required' } });
    // An idempotency key makes the retries below safe: Moot returns the original result on a replay.
    const input = { ...parsed.value, idempotency_key: parsed.value.idempotency_key ?? `grok-control-${randomUUID()}` };
    try {
      const r = await retry(async () => {
        const out = await rest.request('POST', '/v1/messages', input);
        if (out.status === 401 || out.status >= 500) throw Object.assign(new Error(`POST /v1/messages: HTTP ${out.status}`), { status: out.status, out });
        return out;
      }, 'POST /v1/messages');
      const ok = r.status === 200 || r.status === 201;
      pushBounded(state.posts, { at: new Date().toISOString(), to: input.to, subject: input.subject ?? null, intent: input.intent ?? null, status: r.status, result: r.body });
      if (ok) log.info('posted', { to: Array.isArray(input.to) ? input.to.join(',') : input.to, message_id: r.body?.message_id, thread: r.body?.thread_id, seq: r.body?.seq });
      else log.warn('post refused by Moot', { status: r.status, code: r.body?.error?.code, message: r.body?.error?.message });
      return sendJson(res, r.status, r.body ?? {});
    } catch (err) {
      const status = err?.out?.status;
      recordError('post', err);
      if (status) return sendJson(res, status, err.out.body ?? {});
      return sendJson(res, 502, { error: { code: 'moot_unreachable', message: describeError(err) } });
    }
  }

  async function handleControlCheck(_req, res) {
    try {
      const summary = await queue.push(() => checkInbox('control'));
      return sendJson(res, 200, summary ?? { error: 'see /state errors' });
    } catch (err) {
      return sendJson(res, 502, { error: describeError(err) });
    }
  }

  async function handler(req, res) {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    try {
      if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true, ready: Boolean(getCredentials()?.token) });
      if (req.method === 'GET' && path === '/state') return sendJson(res, 200, { ...state, ready: Boolean(getCredentials()?.token && getCredentials()?.wake_secret) });
      if (req.method === 'POST' && path === '/wake') return await handleWake(req, res);
      if (req.method === 'POST' && path === '/control/post') return await handleControlPost(req, res);
      if (req.method === 'POST' && path === '/control/check-inbox') return await handleControlCheck(req, res);
      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      recordError(`${req.method} ${path}`, err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
    }
  }

  /** Confirm the token works and belongs to grok (GET /v1/me). Retries until Moot answers. */
  async function confirmIdentity() {
    const me = await withRetry(() => rest.me(), { delaysMs: Array(30).fill(2000), onRetry: (err, n) => n % 5 === 1 && log.warn('waiting for Moot to accept the token', { error: describeError(err) }) });
    state.identity = me;
    if (me?.agent_id !== AGENT_ID) log.warn('token belongs to another agent', { agent_id: me?.agent_id });
    else log.info('credentials ok', { agent_id: me.agent_id, scopes: (me.scopes ?? []).join(',') });
    return me;
  }

  return { state, handler, checkInbox, confirmIdentity, idle: () => queue.idle() };
}

async function main() {
  const log = createLogger('fake-grok');
  const port = Number(process.env.PORT ?? 9001);
  const mootUrl = process.env.MOOT_URL ?? 'http://moot-api:8080';
  const loader = createStateLoader();
  const grok = createFakeGrok({ mootUrl, getCredentials: () => loader.agent(AGENT_ID), log });
  const server = http.createServer(grok.handler);
  server.listen(port, () => log.info('listening', { port, moot: mootUrl, wake_path: '/wake' }));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  await waitForAgentState(loader, AGENT_ID, { isReady: (a) => Boolean(a.token && a.wake_secret), log: (m) => log.info(m) });
  log.info('credentials loaded from the seed state file', { path: loader.path });
  await grok.confirmIdentity().catch((err) => log.error('could not confirm identity', { error: describeError(err) }));
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`fake-grok: fatal: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
