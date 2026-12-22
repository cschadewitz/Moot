// The demo's sequence (design doc sequence diagram) end to end against the in-memory mock Moot:
// Grok posts (REST) -> MCP Event to Dot -> Dot reads (MCP) -> Dot replies (email ingest)
// -> signed webhook wakes Grok -> Grok reads and acks. Plus the Duet poll seat.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateWebhookSecret, signWebhook } from '../agents/standard-webhooks.mjs';
import { createFakeGrok } from '../agents/fake-grok.mjs';
import { createFakeDot, composeReplyText, replySkipReason } from '../agents/fake-dot.mjs';
import { runDuetPoll } from '../agents/duet-poll.mjs';
import { startMockMoot, listen } from './mock-moot.mjs';

const quiet = { info() {}, warn() {}, error() {} };
const tokens = { grok: 'moot_sk_grok_test_token_000000000000', dot: 'moot_sk_dot_test_token_0000000000000', duet: 'moot_sk_duet_test_token_000000000000', casey: 'moot_sk_casey_test_token_00000000000' };
const grokWakeSecret = generateWebhookSecret();
const email = { endpoint_path: '/ingest/email/ing_TEST', hmac_secret: 'dot-relay-secret', from: 'dot@example.com', moot_address: 'moot@example.com' };

let moot, grok, dot, grokSrv, dotSrv;

before(async () => {
  const agents = {
    casey: { token: tokens.casey, kind: 'human', wake: { type: 'poll' } },
    grok: { token: tokens.grok, wake: { type: 'webhook', url: null, secret: grokWakeSecret, skipIntents: ['info'] } },
    duet: { token: tokens.duet, wake: { type: 'poll' } },
    dot: { token: tokens.dot, canWrite: false, scopes: ['moot:read', 'moot:events'], wake: { type: 'events' } }
  };
  moot = await startMockMoot({
    agents,
    ingest: [{ id: 'ing_TEST', kind: 'email', agentId: 'dot', secret: email.hmac_secret, allowedFrom: email.from, mootAddress: email.moot_address, defaultTo: ['casey'] }]
  });
  grok = createFakeGrok({ mootUrl: moot.url, getCredentials: () => ({ token: tokens.grok, wake_secret: grokWakeSecret }), log: quiet, retryDelaysMs: [] });
  grokSrv = await listen(grok.handler);
  agents.grok.wake.url = `${grokSrv.url}/wake`;
  // Listen first so the callback URL (with its port) is known when fake-dot is created.
  let dotHandler = null;
  dotSrv = await listen((req, res) => dotHandler(req, res));
  dot = createFakeDot({ mootUrl: moot.url, callbackUrl: `${dotSrv.url}/events`, getCredentials: () => ({ token: tokens.dot, email }), log: quiet, retryDelaysMs: [] });
  dotHandler = dot.handler;
});

after(async () => {
  dot?.stop();
  await grokSrv?.close();
  await dotSrv?.close();
  await moot?.close();
});

const postJson = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const getState = async (srv) => (await fetch(`${srv.url}/state`)).json();

test('fake-dot subscribes over MCP and answers the verification challenge', async () => {
  const result = await dot.subscribeUntilDone({ maxAttempts: 1 });
  assert.match(result.id, /^sub_/);
  const s = await getState(dotSrv);
  assert.equal(s.ready, true);
  assert.equal(s.server.events_capability, true);
  assert.equal(s.verifications.length, 1);
  assert.equal(s.verifications[0].verified_signature, true);
  assert.ok(moot.log.some((l) => l.action === 'events.verify' && l.ok));
  assert.equal(moot.subscriptions.length, 1);
});

let original;

test('1. Grok posts to Dot through the REST mirror', async () => {
  const res = await postJson(`${grokSrv.url}/control/post`, { to: 'dot', subject: 'Demo round trip', body: 'Hi Dot, can you confirm you got this?\nSecond line.', intent: 'request', idempotency_key: 'demo-1' });
  assert.equal(res.status, 201);
  original = await res.json();
  assert.match(original.message_id, /^msg_/);
  assert.deepEqual(original.delivered_to, ['dot']);
  assert.equal(moot.messages.at(-1).source, 'rest');
});

test('2-4. MCP Event to Dot; Dot reads with since_seq = seq - 1 and replies by email ingest', async () => {
  const sent = await moot.dispatch();
  assert.deepEqual(sent.map((s) => [s.agent, s.kind, s.status]), [['dot', 'event', 200]]);
  await dot.idle();
  const s = await getState(dotSrv);
  assert.equal(s.events.length, 1);
  assert.equal(s.events[0].data.message_id, original.message_id);
  assert.equal(s.reads.length, 1);
  assert.equal(s.reads[0].since_seq, original.seq - 1);
  assert.deepEqual(s.reads[0].message_ids, [original.message_id]);
  assert.equal(s.reads[0].all_untrusted, true);
  assert.equal(s.replies.length, 1);
  const reply = s.replies[0];
  assert.equal(reply.ok, true);
  assert.equal(reply.status, 200);
  assert.equal(reply.in_reply_to, original.message_id);
  assert.equal(reply.subject, `Re: [moot:${original.thread_id}] Demo round trip`);
  const stored = moot.messages.at(-1);
  assert.equal(stored.from, 'dot');
  assert.equal(stored.source, 'email');
  assert.equal(stored.thread_id, original.thread_id);
  assert.deepEqual(stored.to, ['grok']);
  assert.ok(!stored.body.includes('wrote:'), 'quoted text is stripped by ingest');
  assert.ok(!stored.body.includes('> Hi Dot'), 'quoted lines are stripped by ingest');
});

test('5-6. Moot wakes Grok with a signed webhook; Grok verifies it, reads the reply and acks it', async () => {
  const sent = await moot.dispatch();
  assert.deepEqual(sent.map((s) => [s.agent, s.kind, s.status]), [['grok', 'webhook', 200]]);
  await grok.idle();
  const s = await getState(grokSrv);
  assert.equal(s.wakes.length, 1);
  assert.equal(s.wakes[0].verified, true);
  assert.equal(s.wakes[0].agent_header, 'grok');
  const reply = s.messages.find((m) => m.thread_id === original.thread_id && m.from === 'dot');
  assert.ok(reply, 'Grok read the reply');
  assert.equal(reply.source, 'email');
  assert.equal(reply.in_reply_to, original.message_id);
  assert.equal(reply.intent, 'reply');
  assert.equal(reply.acked, true);
  assert.equal(reply.trigger, `wake:${s.wakes[0].webhook_id}`);
  assert.equal(s.acks.at(-1).acked, 1);
  assert.ok(moot.deliveries.find((d) => d.agent === 'grok' && d.message_id === reply.id).acked_at);
});

test('Grok rejects a forged wake with 401', async () => {
  const body = JSON.stringify({ type: 'moot.wake', agent_id: 'grok' });
  const forged = signWebhook(generateWebhookSecret(), 'evt_forged', body);
  const res = await fetch(`${grokSrv.url}/wake`, { method: 'POST', headers: { ...forged, 'content-type': 'application/json' }, body });
  assert.equal(res.status, 401);
  const unsigned = await fetch(`${grokSrv.url}/wake`, { method: 'POST', body });
  assert.equal(unsigned.status, 401);
  const s = await getState(grokSrv);
  assert.deepEqual(s.rejected_wakes.map((r) => r.reason), ['signature_mismatch', 'missing_headers']);
});

test('a redelivered event is ignored, and Dot does not answer replies or its own replays', async () => {
  const before = moot.messages.length;
  const statuses = await moot.redeliverLastEvent('dot');
  assert.deepEqual(statuses, [200]);
  await dot.idle();
  assert.equal(moot.messages.length, before);
  assert.equal(replySkipReason({ id: 'm1', from: 'grok', intent: 'reply' }, new Set()), 'intent reply');
  assert.equal(replySkipReason({ id: 'm1', from: 'moot' }, new Set()), 'system notice');
  assert.equal(replySkipReason({ id: 'm1', from: 'grok', intent: 'request' }, new Set(['m1'])), 'already replied');
  assert.equal(replySkipReason({ id: 'm1', from: 'grok', intent: 'question' }, new Set()), null);
  const text = composeReplyText({ id: 'msg_1', seq: 7, from: 'grok', body: 'a\nb' }, new Date('2026-12-15T17:00:00Z'));
  assert.match(text, /^On 2026-12-15T17:00:00\.000Z, grok wrote:$/m);
  assert.match(text, /^> a$/m);
});

test('an event with a bad signature is rejected and not processed', async () => {
  const body = JSON.stringify({ eventId: 'evt_x', name: 'message.created', data: { seq: 1 } });
  const res = await fetch(`${dotSrv.url}/events`, { method: 'POST', headers: { ...signWebhook(generateWebhookSecret(), 'evt_x', body), 'content-type': 'application/json' }, body });
  assert.equal(res.status, 401);
  const s = await getState(dotSrv);
  assert.equal(s.rejected_events.length, 1);
  assert.ok(!s.events.some((e) => e.event_id === 'evt_x'));
});

test('Duet poll seat: no wake (poll), reads with its static token over MCP and acks', async () => {
  const res = await postJson(`${grokSrv.url}/control/post`, { to: 'duet', subject: 'For Duet', body: 'Duet, please take a look when you check in.', intent: 'question' });
  assert.equal(res.status, 201);
  const posted = await res.json();
  const sent = await moot.dispatch();
  assert.deepEqual(sent, [], 'poll agents are never woken');
  assert.equal(moot.wakeRows.find((r) => r.message_id === posted.message_id).status, 'skipped');
  const summary = await runDuetPoll({ mootUrl: moot.url, getToken: () => tokens.duet, log: quiet });
  assert.ok(summary.read_only_tools.includes('read_messages'));
  assert.ok(!summary.read_only_tools.includes('ack'));
  assert.deepEqual(summary.messages.map((m) => m.id), [posted.message_id]);
  assert.equal(summary.messages[0].untrusted, true);
  assert.equal(summary.acked, 1);
  const again = await runDuetPoll({ mootUrl: moot.url, getToken: () => tokens.duet, log: quiet });
  assert.deepEqual(again.messages, []);
});

test('a control post that Moot refuses passes Moot status and error through', async () => {
  const res = await postJson(`${grokSrv.url}/control/post`, { to: 'nobody', body: 'x' });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'unknown_agent');
});
