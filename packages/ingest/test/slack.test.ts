import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MootError } from '@moot/shared';
import { createTestDb, harness, insertAgent, insertMessage, insertThread, nowSeconds, slackHeaders, type Harness, type TestDb } from './helpers.js';

let t: TestDb;
let h: Harness;
let src: { id: string; path: string; secret: string };
let thread: string;
let foreignThread: string;
let newestToDot: string;

const SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
const CHANNEL = 'C0MOOT001';
const USER = 'U0DOT0001';

beforeAll(async () => {
  t = await createTestDb('moot_ingest_slack');
  for (const id of ['dot', 'grok', 'claude', 'gone']) await insertAgent(t.db, id);
  h = harness(t.db);
  src = await h.createSource('slack', 'dot', { channel_id: CHANNEL, user_id: USER, default_to: ['grok', 'claude'] }, SECRET);
  thread = await insertThread(t.db, { createdBy: 'claude', participants: ['claude', 'dot', 'moot', 'gone'] });
  newestToDot = await insertMessage(t.db, { threadId: thread, from: 'claude', to: ['dot'] });
  await t.db.query(`UPDATE agents SET status = 'disabled' WHERE id = 'gone'`);
  foreignThread = await insertThread(t.db, { createdBy: 'grok', participants: ['grok', 'claude'] });
});
afterAll(async () => {
  await t.drop();
});
beforeEach(() => {
  h.messages.calls = [];
  h.messages.fail = null;
  h.audit.clear();
});

let n = 0;
function eventBody(event: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}): Record<string, unknown> {
  n++;
  return {
    token: 'legacy-verification-token-ignored',
    team_id: 'T0TEAM',
    type: 'event_callback',
    event_id: `Ev0${n}${Date.now()}`,
    event_time: nowSeconds(h.clock),
    event: { type: 'message', channel: CHANNEL, user: USER, text: 'status update', ts: `${nowSeconds(h.clock)}.${String(n).padStart(6, '0')}`, ...event },
    ...envelope
  };
}

async function send(payload: unknown, opts: { secret?: string; ts?: number; raw?: string } = {}): Promise<Response> {
  const body = opts.raw ?? JSON.stringify(payload);
  return h.post(src.path, { headers: slackHeaders(opts.secret ?? SECRET, body, opts.ts ?? nowSeconds(h.clock)), body });
}

describe('slack ingest', () => {
  it('answers url_verification with the challenge', async () => {
    const res = await send({ type: 'url_verification', token: 'x', challenge: 'abc123challenge' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc123challenge' });
    expect(h.messages.calls).toHaveLength(0);
  });

  it('accepts a signed message from the right channel and user as a new thread', async () => {
    const body = eventBody({ text: 'Deploy finished &amp; tests are green &lt;3' });
    const res = await send(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const { ctx, input } = h.messages.calls[0]!;
    expect(ctx.channel).toBe('slack');
    expect(ctx.principal.agentId).toBe('dot');
    const ev = body.event as Record<string, string>;
    expect(input).toEqual({
      to: ['grok', 'claude'],
      subject: 'Deploy finished & tests are green <3',
      body: 'Deploy finished & tests are green <3',
      intent: 'info',
      idempotency_key: `slack:${CHANNEL}:${ev.ts}`
    });
    expect(h.audit.actions('ingest.accepted')).toHaveLength(1);
    expect(h.audit.actions('ingest.accepted')[0]).toMatchObject({ agentId: 'dot', channel: 'slack' });
  });

  it('uses the first 80 characters of the text as the subject and ? for questions', async () => {
    const text = `? ${'word '.repeat(40)}`;
    await send(eventBody({ type: 'app_mention', text: `<@U0BOT1234> ${text}` }));
    const { input } = h.messages.calls[0]!;
    expect(input.intent).toBe('question');
    expect(input.body).toBe(text.trim());
    expect(input.subject).toBe(text.replace(/\s+/g, ' ').trim().slice(0, 80).trimEnd());
  });

  it('routes a thread token to the other active participants, minus moot', async () => {
    await send(eventBody({ text: `[moot:${thread}] on it` }));
    const { input } = h.messages.calls[0]!;
    expect(input).toEqual({ to: ['claude'], thread_id: thread, body: 'on it', intent: 'reply', in_reply_to: newestToDot, idempotency_key: expect.stringMatching(/^slack:C0MOOT001:/) });
  });

  it('a token for a thread the agent is not in goes to default_to', async () => {
    await send(eventBody({ text: `[moot:${foreignThread}] hi` }));
    const { input } = h.messages.calls[0]!;
    expect(input.thread_id).toBeUndefined();
    expect(input.to).toEqual(['grok', 'claude']);
    expect(input.body).toBe('hi');
  });

  it('rejects a bad signature and a stale timestamp with 401', async () => {
    expect((await send(eventBody(), { secret: 'not-the-signing-secret' })).status).toBe(401);
    expect((await send(eventBody(), { ts: nowSeconds(h.clock) - 301 })).status).toBe(401);
    const body = JSON.stringify(eventBody());
    expect((await h.post(src.path, { headers: { 'content-type': 'application/json' }, body })).status).toBe(401);
    const headers = slackHeaders(SECRET, body, nowSeconds(h.clock));
    expect((await h.post(src.path, { headers: { ...headers, 'x-slack-signature': headers['x-slack-signature']!.replace('v0=', 'v1=') }, body })).status).toBe(401);
    expect(h.audit.rejections()).toEqual(['bad_signature', 'stale_timestamp', 'missing_signature', 'bad_signature']);
    expect(h.messages.calls).toHaveLength(0);
  });

  it('the signature covers the exact raw bytes', async () => {
    const body = JSON.stringify(eventBody());
    const headers = slackHeaders(SECRET, body, nowSeconds(h.clock));
    const res = await h.post(src.path, { headers, body: body.replace('{', '{ ') });
    expect(res.status).toBe(401);
  });

  it('drops the wrong channel or user with 200 and an audit entry', async () => {
    const a = await send(eventBody({ channel: 'C0OTHER01' }));
    expect(a.status).toBe(200);
    expect(await a.json()).toEqual({ ok: false });
    const b = await send(eventBody({ user: 'U0EVE0001' }));
    expect(b.status).toBe(200);
    expect(h.audit.rejections()).toEqual(['wrong_channel', 'wrong_user']);
    expect(h.messages.calls).toHaveLength(0);
  });

  it('ignores subtypes, bot messages and other event types without auditing', async () => {
    for (const ev of [
      { subtype: 'message_changed' },
      { subtype: 'bot_message', bot_id: 'B0MOOT' },
      { bot_id: 'B0MOOT' },
      { subtype: 'channel_join' },
      { type: 'reaction_added' }
    ]) {
      const res = await send(eventBody(ev));
      expect(res.status).toBe(200);
    }
    expect((await send({ type: 'app_rate_limited', team_id: 'T0TEAM' })).status).toBe(200);
    expect(h.messages.calls).toHaveLength(0);
    expect(h.audit.entries).toHaveLength(0);
  });

  it('dedupes a retried event_id', async () => {
    const body = eventBody();
    expect((await send(body)).status).toBe(200);
    expect((await send(body)).status).toBe(200);
    expect(h.messages.calls).toHaveLength(1);
    expect(h.audit.rejections()).toEqual(['duplicate']);
  });

  it('collapses message + app_mention events for the same Slack message into one post', async () => {
    const ts = `${nowSeconds(h.clock)}.999999`;
    await send(eventBody({ ts, text: 'hello <@U0BOT1234>' }));
    await send(eventBody({ type: 'app_mention', ts, text: 'hello <@U0BOT1234>' }));
    expect(h.messages.calls).toHaveLength(2);
    expect(h.messages.calls[0]!.input.idempotency_key).toBe(h.messages.calls[1]!.input.idempotency_key);
    expect(h.messages.created).toBeGreaterThan(0);
    const ids = new Set(h.audit.actions('ingest.accepted').map((e) => e.target));
    expect(ids.size).toBe(1);
  });

  it('answers 200 when the mailbox rejects the post, and 503 on unexpected failures', async () => {
    h.messages.fail = new MootError('thread_closed', 'closed');
    const a = await send(eventBody());
    expect(a.status).toBe(200);
    h.messages.fail = new MootError('rate_limited', 'slow', { retryAfter: 30 });
    expect((await send(eventBody())).status).toBe(200);
    h.messages.fail = new Error('db down');
    expect((await send(eventBody())).status).toBe(503);
    expect(h.audit.rejections()).toEqual(['thread_closed', 'rate_limited', 'internal']);
  });

  it('answers 400 for a signed but malformed body', async () => {
    expect((await send(null, { raw: 'not json' })).status).toBe(400);
    expect((await send({ type: 'event_callback', event: { type: 'message', channel: CHANNEL, user: USER } })).status).toBe(400);
    expect(h.audit.rejections()).toEqual(['malformed', 'malformed']);
  });

  it('answers 404 once the source is disabled', async () => {
    await h.ingest.sources.update({}, src.id, { enabled: false });
    expect((await send(eventBody())).status).toBe(404);
    expect(h.audit.rejections()).toEqual(['source_disabled']);
    await h.ingest.sources.update({}, src.id, { enabled: true });
    expect((await send(eventBody())).status).toBe(200);
  });
});
