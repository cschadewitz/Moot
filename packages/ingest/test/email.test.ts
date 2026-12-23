import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MootError } from '@moot/shared';
import {
  basicAuth,
  createTestDb,
  harness,
  insertAgent,
  insertMessage,
  insertThread,
  mootSignatureHeaders,
  nowSeconds,
  type Harness,
  type TestDb
} from './helpers.js';

let t: TestDb;
let h: Harness;
let src: { id: string; path: string; secret: string };
let sg: { id: string; path: string; secret: string };
let thread: string;
let foreignThread: string;
let newestToDot: string;

const SECRET = 'json-hmac-relay-secret-0123456789';
const baseConfig = { allowed_from: 'Dot-XYZ@chatgpt.com', moot_address: 'moot@example.com', default_to: ['grok'] };

beforeAll(async () => {
  t = await createTestDb('moot_ingest_email');
  for (const id of ['dot', 'grok', 'claude']) await insertAgent(t.db, id);
  await insertAgent(t.db, 'tiny', { maxBodyBytes: 64 });
  h = harness(t.db);
  src = await h.createSource('email', 'dot', { ...baseConfig, format: 'json_hmac' }, SECRET);
  sg = await h.createSource('email', 'dot', { ...baseConfig, format: 'sendgrid' });

  thread = await insertThread(t.db, { createdBy: 'grok', participants: ['grok', 'dot', 'claude', 'moot'], subject: 'status' });
  await insertMessage(t.db, { threadId: thread, from: 'grok', to: ['dot'] });
  newestToDot = await insertMessage(t.db, { threadId: thread, from: 'claude', to: ['dot', 'grok'] });
  await insertMessage(t.db, { threadId: thread, from: 'dot', to: ['grok'] });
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
function email(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  n++;
  return {
    message_id: `<msg-${n}-${Date.now()}@mail.chatgpt.com>`,
    from: 'Dot <dot-xyz@chatgpt.com>',
    to: ['Moot <moot@example.com>'],
    cc: [],
    subject: 'hello',
    text: 'Plain text body',
    spf: 'pass',
    dkim: [{ domain: 'chatgpt.com', result: 'pass' }],
    ...overrides
  };
}

async function sendJson(payload: Record<string, unknown>, opts: { secret?: string; t?: number; path?: string } = {}): Promise<Response> {
  const body = JSON.stringify(payload);
  const headers = mootSignatureHeaders(opts.secret ?? SECRET, body, opts.t ?? nowSeconds(h.clock));
  return h.post(opts.path ?? src.path, { headers, body });
}

describe('email json_hmac', () => {
  it('accepts a signed email and starts a new thread to default_to', async () => {
    const payload = email({ subject: 'Weekly status', text: 'All good here.' });
    const res = await sendJson(payload);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.messages.calls).toHaveLength(1);
    const { ctx, input } = h.messages.calls[0]!;
    expect(ctx.channel).toBe('email');
    expect(ctx.principal).toMatchObject({ agentId: 'dot', authType: 'static', credentialId: null, scopes: ['moot:read', 'moot:write', 'moot:events'] });
    const mid = (payload.message_id as string).slice(1, -1);
    expect(input).toEqual({ to: ['grok'], subject: 'Weekly status', body: 'All good here.', intent: 'info', idempotency_key: `email:${mid}` });
    const accepted = h.audit.actions('ingest.accepted');
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ agentId: 'dot', ok: true, channel: 'email' });
    expect(accepted[0]!.target).toMatch(/^msg_/);
  });

  it('routes a [moot:thr_...] subject token into the thread, replying to the newest message to the agent', async () => {
    const res = await sendJson(
      email({
        subject: `Re: [moot:${thread}] status`,
        text: `Done, see results.\n\nOn Mon, Dec 14, 2026 at 9:00 AM Grok <grok@example.com> wrote:\n> what is the status?\n> thanks`
      })
    );
    expect(res.status).toBe(200);
    const { input } = h.messages.calls[0]!;
    expect(input.thread_id).toBe(thread);
    expect(input.to).toEqual(['grok', 'claude']);
    expect(input.in_reply_to).toBe(newestToDot);
    expect(input.intent).toBe('reply');
    expect(input.body).toBe('Done, see results.');
    expect(input.subject).toBeUndefined();
  });

  it('routes by plus-address recipient', async () => {
    const res = await sendJson(email({ subject: 'Re: status', to: [`moot+${thread.toLowerCase()}@example.com`], text: 'via plus address' }));
    expect(res.status).toBe(200);
    expect(h.messages.calls[0]!.input.thread_id).toBe(thread);
    expect(h.messages.calls[0]!.input.to).toEqual(['grok', 'claude']);
  });

  it('falls back to a token in the unquoted body, never one in quoted text', async () => {
    await sendJson(email({ subject: 'no token here', text: `[moot:${thread}] body token` }));
    expect(h.messages.calls[0]!.input.thread_id).toBe(thread);
    expect(h.messages.calls[0]!.input.body).toBe('body token');
    await sendJson(email({ subject: 'no token here', text: `fresh topic\n> [moot:${thread}] quoted` }));
    expect(h.messages.calls[1]!.input.thread_id).toBeUndefined();
    expect(h.messages.calls[1]!.input.subject).toBe('no token here');
  });

  it('a token for a thread the agent is not in starts a new thread to default_to', async () => {
    const res = await sendJson(email({ subject: `[moot:${foreignThread}] sneaky`, text: `? can I join [moot:${foreignThread}]` }));
    expect(res.status).toBe(200);
    const { input } = h.messages.calls[0]!;
    expect(input.thread_id).toBeUndefined();
    expect(input.to).toEqual(['grok']);
    expect(input.subject).toBe('sneaky');
    expect(input.body).toBe('? can I join');
    expect(input.intent).toBe('question');
  });

  it('a token for an unknown thread starts a new thread', async () => {
    const res = await sendJson(email({ subject: '[moot:thr_01JZZZZZZZZZZZZZZZZZZZZZZZ] hi' }));
    expect(res.status).toBe(200);
    expect(h.messages.calls[0]!.input.thread_id).toBeUndefined();
    expect(h.messages.calls[0]!.input.to).toEqual(['grok']);
  });

  it('strips quoted lines and Original Message blocks', async () => {
    await sendJson(email({ text: 'Top line\r\n> quoted\r\nSecond line\r\n-----Original Message-----\r\nFrom: someone' }));
    expect(h.messages.calls[0]!.input.body).toBe('Top line\nSecond line');
  });

  it('rejects a bad signature with 401', async () => {
    const res = await sendJson(email(), { secret: 'wrong-secret-wrong-secret' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: 'Unauthorized' } });
    expect(h.messages.calls).toHaveLength(0);
    expect(h.audit.rejections()).toEqual(['bad_signature']);
    expect(h.audit.actions('ingest.rejected')[0]).toMatchObject({ agentId: 'dot', target: src.id, ok: false, channel: 'email' });
  });

  it('rejects a missing signature, a tampered body and a stale timestamp', async () => {
    const body = JSON.stringify(email());
    expect((await h.post(src.path, { headers: { 'content-type': 'application/json' }, body })).status).toBe(401);
    const headers = mootSignatureHeaders(SECRET, body, nowSeconds(h.clock));
    expect((await h.post(src.path, { headers, body: body.replace('Plain', 'Plane') })).status).toBe(401);
    expect((await sendJson(email(), { t: nowSeconds(h.clock) - 301 })).status).toBe(401);
    expect((await sendJson(email(), { t: nowSeconds(h.clock) + 400 })).status).toBe(401);
    expect(h.audit.rejections()).toEqual(['missing_signature', 'bad_signature', 'stale_timestamp', 'stale_timestamp']);
    expect(h.messages.calls).toHaveLength(0);
  });

  it('accepts any of several v1 signatures (rotation)', async () => {
    const body = JSON.stringify(email());
    const ts = nowSeconds(h.clock);
    const good = mootSignatureHeaders(SECRET, body, ts)['x-moot-signature']!.split(',')[1]!;
    const res = await h.post(src.path, { headers: { 'x-moot-signature': `t=${ts},v1=${'0'.repeat(64)},${good}` }, body });
    expect(res.status).toBe(200);
  });

  it('rejects the wrong sender, SPF fail and misaligned DKIM with 403', async () => {
    expect((await sendJson(email({ from: 'Eve <eve@chatgpt.com>' }))).status).toBe(403);
    expect((await sendJson(email({ from: 'dot-xyz@chatgpt.com, eve@evil.example' }))).status).toBe(403);
    expect((await sendJson(email({ spf: 'softfail' }))).status).toBe(403);
    expect((await sendJson(email({ spf: undefined }))).status).toBe(403);
    expect((await sendJson(email({ dkim: [{ domain: 'evil.example', result: 'pass' }] }))).status).toBe(403);
    expect((await sendJson(email({ dkim: [{ domain: 'chatgpt.com', result: 'fail' }] }))).status).toBe(403);
    expect((await sendJson(email({ dkim: [{ domain: 'com', result: 'pass' }] }))).status).toBe(403);
    expect((await sendJson(email({ dkim: [{ domain: 'mail.chatgpt.com', result: 'pass' }] }))).status).toBe(403);
    expect((await sendJson(email({ dkim: [] }))).status).toBe(403);
    expect(h.audit.rejections()).toEqual([
      'wrong_sender',
      'wrong_sender',
      'spf_fail',
      'spf_fail',
      'dkim_fail',
      'dkim_fail',
      'dkim_fail',
      'dkim_fail',
      'dkim_fail'
    ]);
    expect(h.messages.calls).toHaveLength(0);
  });

  it('accepts a DKIM pass from a parent domain of the From domain', async () => {
    const res = await sendJson(email({ from: 'dot-xyz@chatgpt.com', dkim: [{ domain: 'evil.example', result: 'pass' }, { domain: 'CHATGPT.com', result: 'pass' }] }));
    expect(res.status).toBe(200);
  });

  it('rejects mail not addressed to the Moot address with 403', async () => {
    expect((await sendJson(email({ to: ['someone@example.com'] }))).status).toBe(403);
    expect((await sendJson(email({ to: ['moot@example.org'] }))).status).toBe(403);
    expect(h.audit.rejections()).toEqual(['wrong_recipient', 'wrong_recipient']);
    // Cc is enough.
    expect((await sendJson(email({ to: ['owner@example.com'], cc: ['MOOT@example.com'] }))).status).toBe(200);
  });

  it('answers 400 for malformed JSON', async () => {
    const body = '{"from": 1}';
    const res = await h.post(src.path, { headers: mootSignatureHeaders(SECRET, body, nowSeconds(h.clock)), body });
    expect(res.status).toBe(400);
    expect(h.audit.rejections()).toEqual(['malformed']);
  });

  it('dedupes a repeated Message-ID', async () => {
    const payload = email();
    expect((await sendJson(payload)).status).toBe(200);
    const seen = await t.db.query(`SELECT 1 FROM ingest_seen WHERE source_id = $1 AND delivery_id = $2`, [
      src.id,
      `email:${(payload.message_id as string).slice(1, -1)}`
    ]);
    expect(seen.rowCount).toBe(1);
    const again = await sendJson(payload);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
    expect(h.messages.calls).toHaveLength(1);
    expect(h.audit.rejections()).toEqual(['duplicate']);
  });

  it('rejects a body that is empty after stripping', async () => {
    const res = await sendJson(email({ subject: `Re: [moot:${thread}]`, text: `[moot:${thread}]\n> only quoted` }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false });
    expect(h.messages.calls).toHaveLength(0);
    expect(h.audit.rejections()).toEqual(['empty']);
  });

  it('audits a MootError from the mailbox as a rejection, without the body', async () => {
    h.messages.fail = new MootError('secret_detected', 'looks like a key', { details: { pattern: 'aws_access_key_id' } });
    const res = await sendJson(email({ text: 'AKIAABCDEFGHIJKLMNOP is my key', subject: 'creds' }));
    expect(JSON.stringify(h.audit.entries)).not.toMatch(/AKIA|creds/);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false });
    expect(h.audit.rejections()).toEqual(['secret_detected']);
    expect(h.audit.actions('ingest.accepted')).toHaveLength(0);
  });

  it('answers 429 with Retry-After when the agent is rate limited, and accepts the retry later', async () => {
    const payload = email();
    h.messages.fail = new MootError('rate_limited', 'slow down', { retryAfter: 120 });
    const res = await sendJson(payload);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('120');
    expect(h.audit.rejections()).toEqual(['rate_limited']);
    h.messages.fail = null;
    expect((await sendJson(payload)).status).toBe(200);
    expect(h.audit.actions('ingest.accepted')).toHaveLength(1);
  });

  it('answers 503 while the agent is paused, and accepts the same message after it is resumed', async () => {
    const payload = email();
    h.messages.fail = new MootError('agent_paused', 'paused');
    expect((await sendJson(payload)).status).toBe(503);
    expect((await sendJson(payload)).status).toBe(503);
    expect(h.audit.rejections()).toEqual(['agent_paused', 'agent_paused']);
    h.messages.fail = null;
    expect((await sendJson(payload)).status).toBe(200);
    expect(h.audit.actions('ingest.accepted')).toHaveLength(1);
  });

  it('answers 404 for unknown sources, a source of another kind, and disabled sources', async () => {
    expect((await sendJson(email(), { path: '/ingest/email/ing_01JZZZZZZZZZZZZZZZZZZZZZZZ' })).status).toBe(404);
    expect((await sendJson(email(), { path: '/ingest/email/not-an-id' })).status).toBe(404);
    expect((await sendJson(email(), { path: src.path.replace('/email/', '/slack/') })).status).toBe(404);
    await h.ingest.sources.update({}, src.id, { enabled: false });
    const res = await sendJson(email());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
    expect(h.audit.rejections()).toEqual(['source_disabled']);
    await h.ingest.sources.update({}, src.id, { enabled: true });
    expect((await sendJson(email())).status).toBe(200);
  });

  it('truncates bodies over the agent max_body_bytes at a UTF-8 boundary', async () => {
    const tiny = await h.createSource('email', 'tiny', { ...baseConfig, format: 'json_hmac' }, SECRET);
    const text = 'é'.repeat(100);
    const res = await sendJson(email({ text }), { path: tiny.path });
    expect(res.status).toBe(200);
    const body = h.messages.calls[0]!.input.body;
    expect(body.endsWith('\n[truncated by Moot]')).toBe(true);
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(64);
    expect(body).not.toContain('�');
    expect(body.startsWith('éé')).toBe(true);
  });

  it('prunes de-duplication rows older than 7 days', async () => {
    await t.db.query(`INSERT INTO ingest_seen (source_id, delivery_id, seen_at) VALUES ($1, 'email:old@x', now() - interval '8 days')`, [src.id]);
    const saved = h.clock.now;
    h.clock.now += 2 * 60 * 60 * 1000;
    try {
      expect((await sendJson(email())).status).toBe(200);
      let left = 1;
      for (let i = 0; i < 50 && left > 0; i++) {
        left = (await t.db.query(`SELECT 1 FROM ingest_seen WHERE delivery_id = 'email:old@x'`)).rowCount;
        if (left > 0) await new Promise((r) => setTimeout(r, 20));
      }
      expect(left).toBe(0);
      expect((await t.db.query(`SELECT 1 FROM ingest_seen WHERE source_id = $1`, [src.id])).rowCount).toBeGreaterThan(0);
    } finally {
      h.clock.now = saved;
    }
  });

  it('refuses oversized payloads with 413', async () => {
    const res = await sendJson(email({ text: 'x'.repeat(1024 * 1024 + 10) }));
    expect(res.status).toBe(413);
    expect(h.audit.rejections()).toEqual(['too_large']);
  });
});

describe('email sendgrid', () => {
  function form(fields: Record<string, string>): FormData {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    return f;
  }
  let m = 0;
  function fields(overrides: Record<string, string> = {}): Record<string, string> {
    m++;
    return {
      headers: `Received: by mx.sendgrid.net\r\nMessage-ID:\r\n <sg-${m}-${Date.now()}@mail.chatgpt.com>\r\nSubject: x\r\n`,
      from: 'Dot <dot-xyz@chatgpt.com>',
      to: '"Moot, Relay" <moot@example.com>, other@example.com',
      subject: 'From SendGrid',
      text: 'Hello from SendGrid',
      SPF: 'pass',
      dkim: '{@chatgpt.com : pass}',
      ...overrides
    };
  }

  it('accepts a multipart post with the right basic auth', async () => {
    const f = fields();
    const res = await h.post(sg.path, { headers: { authorization: basicAuth('moot', sg.secret) }, body: form(f) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const { input, ctx } = h.messages.calls[0]!;
    expect(ctx.channel).toBe('email');
    const mid = /<(sg-[^>]+)>/.exec(f.headers!)![1];
    expect(input).toEqual({ to: ['grok'], subject: 'From SendGrid', body: 'Hello from SendGrid', intent: 'info', idempotency_key: `email:${mid}` });
  });

  it('rejects missing or wrong basic auth with 401', async () => {
    expect((await h.post(sg.path, { body: form(fields()) })).status).toBe(401);
    expect((await h.post(sg.path, { headers: { authorization: basicAuth('moot', 'nope-nope-nope-nope') }, body: form(fields()) })).status).toBe(401);
    expect((await h.post(sg.path, { headers: { authorization: basicAuth('admin', sg.secret) }, body: form(fields()) })).status).toBe(401);
    expect(h.audit.rejections()).toEqual(['bad_auth', 'bad_auth', 'bad_auth']);
  });

  it('enforces SPF and DKIM alignment from the SendGrid fields', async () => {
    const auth = { authorization: basicAuth('moot', sg.secret) };
    expect((await h.post(sg.path, { headers: auth, body: form(fields({ SPF: 'fail' })) })).status).toBe(403);
    expect((await h.post(sg.path, { headers: auth, body: form(fields({ dkim: '{@evil.example : pass}' })) })).status).toBe(403);
    expect((await h.post(sg.path, { headers: auth, body: form(fields({ dkim: '{@evil.example : pass, @chatgpt.com : pass}' })) })).status).toBe(200);
    expect(h.audit.rejections()).toEqual(['spf_fail', 'dkim_fail']);
  });

  it('answers 400 for a non-multipart body', async () => {
    const res = await h.post(sg.path, { headers: { authorization: basicAuth('moot', sg.secret), 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(400);
    expect(h.audit.rejections()).toEqual(['malformed']);
  });

  it('dedupes SendGrid retries by Message-ID', async () => {
    const f = fields();
    const auth = { authorization: basicAuth('moot', sg.secret) };
    expect((await h.post(sg.path, { headers: auth, body: form(f) })).status).toBe(200);
    expect((await h.post(sg.path, { headers: auth, body: form(f) })).status).toBe(200);
    expect(h.messages.calls).toHaveLength(1);
    expect(h.audit.rejections()).toEqual(['duplicate']);
  });
});
