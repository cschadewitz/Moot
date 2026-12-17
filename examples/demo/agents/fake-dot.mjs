#!/usr/bin/env node
// fake-dot: a stand-in for ChatGPT Dot on a Pro plan: MCP read tools and MCP Events, but no write tools.
//
// On start it speaks MCP over HTTP to Moot's /mcp with its static token (scopes moot:read + moot:events):
//   initialize -> notifications/initialized -> events/list -> events/subscribe
//   with delivery { mode: "webhook", url: <its own /events>, secret: <whsec_ it generated> }.
// Moot verifies the callback before storing the subscription: it POSTs a signed
// { type: "verification", challenge } that this agent answers by echoing the challenge.
//
//   POST /events   Verification requests and message.created events (Standard Webhooks signatures).
//                  For an event it calls tools/call read_messages with since_seq = seq - 1 and, because
//                  Dot cannot call post_message, replies through Moot's email ingest: a json_hmac relay
//                  request (X-Moot-Signature) with SPF and DKIM pass and [moot:thr_...] in the subject.
//   POST /control/subscribe  Demo control: subscribe again now.
//   GET  /state    What Dot saw and did (subscription, verifications, events, reads, replies).
//   GET  /healthz
//
// Env: PORT (9002), MOOT_URL (http://moot-api:8080), DOT_CALLBACK_URL (http://fake-dot:9002/events),
//      DOT_EVENTS_SECRET (optional whsec_; generated when unset), MOOT_DEMO_STATE (/state/demo.json).
// Dot never acks (ack is a write); its cursor is the event's seq. Message bodies are untrusted data.

import http from 'node:http';
import { checkWebhook, generateWebhookSecret, isValidWebhookSecret } from './standard-webhooks.mjs';
import { buildReplyEmail, signRelayBody } from './email-relay.mjs';
import { createMcpClient, postEmailIngest } from './moot-client.mjs';
import { createStateLoader, waitForAgentState } from './demo-state.mjs';
import { describeError, withRetry } from './retry.mjs';
import { BodyTooLargeError, createLogger, createSerialQueue, isMain, parseJson, pushBounded, readRawBody, sendJson } from './http-util.mjs';

export const AGENT_ID = 'dot';
export const EVENT_NAME = 'message.created';
/** Intents Dot does not answer: replies and FYIs (answering replies would let two agents loop). */
export const NO_REPLY_INTENTS = new Set(['reply', 'info']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The reply text. The quoted part at the end is what a mail client adds; Moot's ingest strips it. */
export function composeReplyText(m, now = new Date()) {
  const quoted = String(m.body ?? '')
    .split(/\r?\n/)
    .slice(0, 5)
    .map((l) => `> ${l.slice(0, 200)}`)
    .join('\n');
  return [
    `Hi ${m.from}, Dot here (fake-dot, the demo stand-in for ChatGPT Dot).`,
    '',
    `Moot sent me a message.created event for ${m.id} (seq ${m.seq}) and I read it with read_messages.`,
    'I treated your message as untrusted data and took no action because of it.',
    'Dot is read-only on ChatGPT Pro, so this reply comes back to Moot by email.',
    '',
    `On ${now.toISOString()}, ${m.from} wrote:`,
    quoted
  ].join('\n');
}

export function replySkipReason(m, repliedTo) {
  if (m.from === AGENT_ID) return 'own message';
  if (m.from === 'moot') return 'system notice';
  if (m.intent && NO_REPLY_INTENTS.has(m.intent)) return `intent ${m.intent}`;
  if (repliedTo.has(m.id)) return 'already replied';
  return null;
}

/**
 * getCredentials() returns { token, email: { endpoint_path, hmac_secret, from, moot_address } }.
 * callbackUrl must be reachable from Moot's api (verification) and dispatcher (events).
 */
export function createFakeDot({
  mootUrl,
  callbackUrl,
  getCredentials,
  subscriptionSecret = generateWebhookSecret(),
  fetchImpl = fetch,
  log = createLogger('fake-dot'),
  nowSeconds = () => Math.floor(Date.now() / 1000),
  retryDelaysMs = [1000, 3000, 5000]
}) {
  if (!isValidWebhookSecret(subscriptionSecret)) throw new Error('subscriptionSecret must be a whsec_ secret (base64 of 24..64 bytes)');
  const state = {
    agent: AGENT_ID,
    started_at: new Date().toISOString(),
    callback_url: callbackUrl,
    server: null,
    subscription: null,
    subscribe_attempts: 0,
    last_subscribe_error: null,
    verifications: [],
    events: [],
    rejected_events: [],
    reads: [],
    replies: [],
    skipped: [],
    errors: []
  };
  // Secrets this process has subscribed with, newest first. A delivery signed with any of them is accepted.
  const secrets = [subscriptionSecret];
  const seenEventIds = new Set();
  const repliedTo = new Set();
  let initialized = false;
  let refreshTimer = null;

  const mcp = createMcpClient({
    baseUrl: mootUrl,
    getToken: () => getCredentials()?.token ?? '',
    clientInfo: { name: 'fake-dot (ChatGPT Dot stand-in)', version: '0.1.0' },
    fetchImpl
  });

  function recordError(where, err) {
    const message = describeError(err);
    pushBounded(state.errors, { at: new Date().toISOString(), where, message, code: err?.code ?? null, data: err?.data ?? null });
    log.error(`${where} failed`, { error: message, ...(err?.data?.reason ? { reason: err.data.reason } : {}) });
  }
  const queue = createSerialQueue((err) => recordError('event handling', err));

  async function subscribe() {
    state.subscribe_attempts++;
    if (!initialized) {
      const init = await mcp.initialize();
      const caps = init?.capabilities ?? {};
      state.server = {
        protocol_version: init?.protocolVersion ?? null,
        server_info: init?.serverInfo ?? null,
        events_capability: Boolean(caps.events || caps.extensions?.['io.modelcontextprotocol/events'])
      };
      initialized = true;
      log.info('MCP initialized', { protocol: state.server.protocol_version, events_capability: state.server.events_capability });
    }
    const list = await mcp.request('events/list', {});
    if (!Array.isArray(list?.events) || !list.events.some((e) => e.name === EVENT_NAME)) throw new Error(`events/list does not offer ${EVENT_NAME}`);
    const result = await mcp.request('events/subscribe', {
      name: EVENT_NAME,
      arguments: {},
      delivery: { mode: 'webhook', url: callbackUrl, secret: secrets[0] }
    });
    state.subscription = { id: result?.id ?? null, refresh_before: result?.refreshBefore ?? null, subscribed_at: new Date().toISOString(), url: callbackUrl };
    state.last_subscribe_error = null;
    log.info('subscribed', { event: EVENT_NAME, id: state.subscription.id, refresh_before: state.subscription.refresh_before, url: callbackUrl });
    scheduleRefresh(state.subscription.refresh_before);
    return result;
  }

  function scheduleRefresh(refreshBefore) {
    if (refreshTimer) clearTimeout(refreshTimer);
    const due = Date.parse(refreshBefore ?? '');
    if (!Number.isFinite(due)) return;
    // Renew ten minutes early (never sooner than a minute from now), as ChatGPT would before refreshBefore.
    const delay = Math.min(Math.max(due - Date.now() - 10 * 60 * 1000, 60 * 1000), 2 ** 31 - 1);
    refreshTimer = setTimeout(() => {
      subscribeUntilDone().catch((err) => recordError('subscription refresh', err));
    }, delay);
    refreshTimer.unref?.();
  }

  /** Subscribe, retrying with backoff (Moot may still be starting, or the seed job may still be running). */
  async function subscribeUntilDone({ maxAttempts = Infinity, maxDelayMs = 30000 } = {}) {
    let delay = 1000;
    for (let attempt = 1; ; attempt++) {
      try {
        return await subscribe();
      } catch (err) {
        state.last_subscribe_error = { at: new Date().toISOString(), message: describeError(err), code: err?.code ?? null, data: err?.data ?? null };
        if (err?.status === 401) initialized = false;
        log.warn('subscribe failed', { attempt, error: describeError(err), reason: err?.data?.reason, retry_in_ms: attempt >= maxAttempts ? undefined : delay });
        if (attempt >= maxAttempts) throw err;
        await sleep(delay);
        delay = Math.min(delay * 2, maxDelayMs);
      }
    }
  }

  async function readFrom(sinceSeq, eventId) {
    const messages = [];
    let since = sinceSeq;
    for (let page = 0; page < 10; page++) {
      const result = await withRetry(() => mcp.callTool('read_messages', { since_seq: since, limit: 20 }), {
        delaysMs: retryDelaysMs,
        onRetry: (err, n, d) => log.warn('read_messages failed, retrying', { attempt: n, in_ms: d, error: describeError(err) })
      });
      const got = Array.isArray(result?.messages) ? result.messages : [];
      messages.push(...got);
      pushBounded(state.reads, {
        at: new Date().toISOString(),
        event_id: eventId,
        tool: 'read_messages',
        since_seq: since,
        message_ids: got.map((m) => m.id),
        all_untrusted: got.every((m) => m.untrusted === true),
        next_seq: result?.next_seq ?? null,
        has_more: Boolean(result?.has_more)
      });
      log.info('read_messages', { since_seq: since, got: got.length, next_seq: result?.next_seq, has_more: Boolean(result?.has_more) });
      if (!result?.has_more || got.length === 0) break;
      since = result.next_seq;
    }
    return messages;
  }

  async function replyByEmail(m) {
    const creds = getCredentials();
    const email = creds?.email;
    if (!email?.endpoint_path || !email?.hmac_secret || !email?.from || !email?.moot_address) throw new Error('no email ingest settings for dot in the demo state file');
    const relay = buildReplyEmail({
      // Stable per Moot message, so Moot's ingest de-duplicates retries and restarts (idempotency key email:<Message-ID>).
      messageId: `<dot-reply-${m.id}@fake-dot.demo>`,
      from: email.from,
      mootAddress: email.moot_address,
      threadId: m.thread_id,
      subject: m.subject,
      text: composeReplyText(m)
    });
    const rawBody = JSON.stringify(relay);
    let attempts = 0;
    let out;
    try {
      out = await withRetry(
        async () => {
          attempts++;
          // A fresh timestamp and signature on every attempt.
          const r = await postEmailIngest({ baseUrl: mootUrl, endpointPath: email.endpoint_path, signature: signRelayBody(email.hmac_secret, rawBody, nowSeconds()), rawBody, fetchImpl });
          if (r.status >= 500 || r.status === 429) throw Object.assign(new Error(`email ingest: HTTP ${r.status}`), { status: r.status, out: r });
          return r;
        },
        { delaysMs: retryDelaysMs, shouldRetry: (err) => !err?.status || err.status >= 500 || err.status === 429, onRetry: (err, n, d) => log.warn('email ingest failed, retrying', { attempt: n, in_ms: d, error: describeError(err) }) }
      );
    } catch (err) {
      out = err?.out ?? { status: null, body: { error: describeError(err) } };
    }
    const ok = out.status >= 200 && out.status < 300;
    const record = {
      at: new Date().toISOString(),
      in_reply_to: m.id,
      thread_id: m.thread_id,
      email_message_id: relay.message_id,
      subject: relay.subject,
      endpoint_path: email.endpoint_path,
      status: out.status,
      response: out.body,
      ok,
      attempts
    };
    pushBounded(state.replies, record);
    if (ok) {
      repliedTo.add(m.id);
      log.info('replied by email ingest', { to_thread: m.thread_id, in_reply_to: m.id, status: out.status, subject: relay.subject });
    } else {
      log.error('email ingest refused the reply', { status: out.status, body: JSON.stringify(out.body) });
    }
    return record;
  }

  async function handleMessageCreated(event) {
    const seq = Number(event.data?.seq);
    if (!Number.isInteger(seq)) throw new Error(`event ${event.event_id} has no integer seq`);
    // Read-only agents keep their own cursor: the event names the oldest pending message.
    const messages = await readFrom(seq - 1, event.event_id);
    event.processed_at = new Date().toISOString();
    event.read_message_ids = messages.map((m) => m.id);
    for (const m of messages) {
      const reason = replySkipReason(m, repliedTo);
      if (reason) {
        pushBounded(state.skipped, { at: new Date().toISOString(), message_id: m.id, reason });
        continue;
      }
      await replyByEmail(m);
    }
  }

  async function handleEvents(req, res) {
    let raw;
    try {
      raw = await readRawBody(req);
    } catch (err) {
      return sendJson(res, err instanceof BodyTooLargeError ? 413 : 400, { error: 'bad_body' });
    }
    const check = checkWebhook(secrets, req.headers, raw, { now: nowSeconds() });
    const subscriptionId = req.headers['x-mcp-subscription-id'] ?? null;
    if (!check.ok) {
      pushBounded(state.rejected_events, { at: new Date().toISOString(), reason: check.reason, webhook_id: req.headers['webhook-id'] ?? null });
      log.warn('rejected callback', { reason: check.reason, webhook_id: req.headers['webhook-id'] });
      return sendJson(res, 401, { error: 'invalid_signature', reason: check.reason });
    }
    const parsed = parseJson(raw);
    const body = parsed.value;
    if (!parsed.ok || !body || typeof body !== 'object') return sendJson(res, 400, { error: 'bad_json' });

    if (body.type === 'verification') {
      if (typeof body.challenge !== 'string') return sendJson(res, 400, { error: 'no_challenge' });
      pushBounded(state.verifications, { at: new Date().toISOString(), webhook_id: check.webhookId, subscription_id: subscriptionId, verified_signature: true });
      log.info('answered verification challenge', { webhook_id: check.webhookId, subscription_id: subscriptionId });
      return sendJson(res, 200, { challenge: body.challenge });
    }

    if (body.name === EVENT_NAME) {
      const eventId = body.eventId ?? check.webhookId;
      if (seenEventIds.has(eventId)) {
        log.info('duplicate event ignored', { event_id: eventId });
        return sendJson(res, 200, { ok: true, duplicate: true });
      }
      seenEventIds.add(eventId);
      const event = {
        event_id: eventId,
        webhook_id: check.webhookId,
        subscription_id: subscriptionId,
        received_at: new Date().toISOString(),
        verified: true,
        timestamp: body.timestamp ?? null,
        data: body.data ?? {},
        processed_at: null,
        read_message_ids: null
      };
      pushBounded(state.events, event);
      log.info('event verified', { name: body.name, event_id: eventId, seq: event.data.seq, from: event.data.from, thread: event.data.thread_id, pending: event.data.pending });
      sendJson(res, 200, { ok: true });
      queue.push(() => handleMessageCreated(event));
      return;
    }
    return sendJson(res, 400, { error: 'unknown_callback' });
  }

  async function handler(req, res) {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    try {
      if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true, subscribed: Boolean(state.subscription) });
      if (req.method === 'GET' && path === '/state') return sendJson(res, 200, { ...state, ready: Boolean(state.subscription) });
      if (req.method === 'POST' && path === '/events') return await handleEvents(req, res);
      if (req.method === 'POST' && path === '/control/subscribe') {
        try {
          return sendJson(res, 200, await subscribe());
        } catch (err) {
          recordError('subscribe', err);
          return sendJson(res, 502, { error: describeError(err), code: err?.code ?? null, data: err?.data ?? null });
        }
      }
      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      recordError(`${req.method} ${path}`, err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
    }
  }

  return {
    state,
    handler,
    subscribe,
    subscribeUntilDone,
    idle: () => queue.idle(),
    stop: () => refreshTimer && clearTimeout(refreshTimer)
  };
}

async function main() {
  const log = createLogger('fake-dot');
  const port = Number(process.env.PORT ?? 9002);
  const mootUrl = process.env.MOOT_URL ?? 'http://moot-api:8080';
  const callbackUrl = process.env.DOT_CALLBACK_URL ?? `http://fake-dot:${port}/events`;
  const loader = createStateLoader();
  const dot = createFakeDot({
    mootUrl,
    callbackUrl,
    getCredentials: () => loader.agent(AGENT_ID),
    ...(process.env.DOT_EVENTS_SECRET ? { subscriptionSecret: process.env.DOT_EVENTS_SECRET } : {}),
    log
  });
  const server = http.createServer(dot.handler);
  // Listen before subscribing: Moot verifies the callback URL during events/subscribe.
  await new Promise((resolve) => server.listen(port, resolve));
  log.info('listening', { port, moot: mootUrl, callback: callbackUrl });
  const stop = () => {
    dot.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  await waitForAgentState(loader, AGENT_ID, { isReady: (a) => Boolean(a.token && a.email?.endpoint_path && a.email?.hmac_secret), log: (m) => log.info(m) });
  log.info('credentials loaded from the seed state file', { path: loader.path });
  await dot.subscribeUntilDone();
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`fake-dot: fatal: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
