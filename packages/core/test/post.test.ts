import { eventIdFor, type RequestContext } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SECRET_PATTERNS } from '../src/index.js';
import { addAgent, count, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
let grok: RequestContext;
let duet: RequestContext;
let owner: RequestContext;
let orrery: RequestContext;

beforeAll(async () => {
  env = await setup('moot_core_post', { notifyAgentId: 'owner' });
  const lots = { limits: { posts_per_hour: 10_000 } };
  await addAgent(env, 'owner', 'human');
  await addAgent(env, 'grok', 'agent', lots);
  await addAgent(env, 'duet', 'agent', lots);
  await addAgent(env, 'dot', 'agent', { can_write: false });
  await addAgent(env, 'orrery', 'service');
  await addAgent(env, 'off', 'agent');
  await env.core.admin.updateAgent({}, 'off', { status: 'disabled' });
  grok = await ctxFor(env, 'grok');
  duet = await ctxFor(env, 'duet');
  owner = await ctxFor(env, 'owner', { channel: 'rest' });
  orrery = await ctxFor(env, 'orrery', { channel: 'rest' });
});
afterAll(async () => {
  await env.t.drop();
});

async function ownerAlerts(kind: string): Promise<string[]> {
  const r = await env.t.db.query<{ body: string }>(
    `SELECT m.body FROM messages m JOIN threads t ON t.id = m.thread_id
      WHERE m.from_agent = 'moot' AND t.subject = $1 ORDER BY m.seq`,
    ['Moot alert: ' + kind]
  );
  return r.rows.map((x) => x.body);
}

describe('post_message: caller and recipients', () => {
  it('rejects read-only agents and missing scope', async () => {
    await expectMootError(env.core.messages.postMessage(await ctxFor(env, 'dot'), { to: 'grok', body: 'hi' }), 'read_only_agent');
    await expectMootError(
      env.core.messages.postMessage(await ctxFor(env, 'grok', { scopes: ['moot:read'] }), { to: 'duet', body: 'hi' }),
      'insufficient_scope'
    );
  });

  it('validates the recipient list', async () => {
    await expectMootError(env.core.messages.postMessage(grok, { to: [], body: 'hi' }), 'invalid_request');
    await expectMootError(env.core.messages.postMessage(grok, { to: ['duet', 'duet'], body: 'hi' }), 'invalid_request');
    await expectMootError(env.core.messages.postMessage(grok, { to: 42 as unknown as string, body: 'hi' }), 'invalid_request');
    await expectMootError(env.core.messages.postMessage(grok, { to: 'moot', body: 'hi' }), 'invalid_request');
    await expectMootError(env.core.messages.postMessage(grok, { to: 'grok', body: 'hi' }), 'invalid_request');
    const e = await expectMootError(env.core.messages.postMessage(grok, { to: ['duet', 'nobody', 'off'], body: 'hi' }), 'unknown_agent');
    expect(e.details).toEqual({ unknown: ['nobody', 'off'] });
  });

  it('enforces max_recipients from the agent limits', async () => {
    await addAgent(env, 'narrow', 'agent', { limits: { max_recipients: 2 } });
    const ctx = await ctxFor(env, 'narrow');
    await expectMootError(env.core.messages.postMessage(ctx, { to: ['grok', 'duet', 'owner'], body: 'hi' }), 'too_many_recipients');
    const ok = await env.core.messages.postMessage(ctx, { to: ['grok', 'duet'], body: 'hi' });
    expect(ok.delivered_to).toEqual(['grok', 'duet']);
  });

  it('silently drops the caller from to and keeps request order', async () => {
    const r = await env.core.messages.postMessage(grok, { to: ['owner', 'grok', 'duet'], body: 'hello all', subject: 'Plans' });
    expect(r.delivered_to).toEqual(['owner', 'duet']);
    expect(r.hop).toBe(0);
    expect(r.message_id).toMatch(/^msg_/);
    expect(r.thread_id).toMatch(/^thr_/);
    expect(await count(env, 'SELECT count(*)::int AS n FROM deliveries WHERE message_id = $1', [r.message_id])).toBe(2);
    expect(await count(env, `SELECT count(*)::int AS n FROM deliveries WHERE message_id = $1 AND agent_id = 'grok'`, [r.message_id])).toBe(0);
    const parts = await env.t.db.query<{ agent_id: string }>('SELECT agent_id FROM thread_participants WHERE thread_id = $1 ORDER BY agent_id', [
      r.thread_id
    ]);
    expect(parts.rows.map((x) => x.agent_id)).toEqual(['duet', 'grok', 'owner']);
  });
});

describe('post_message: body, subject and fields', () => {
  it('rejects empty bodies and oversize bodies (UTF-8 bytes)', async () => {
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: '' }), 'invalid_request');
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: '   ' }), 'invalid_request');
    await addAgent(env, 'tiny', 'agent', { limits: { max_body_bytes: 10 } });
    const ctx = await ctxFor(env, 'tiny');
    await expectMootError(env.core.messages.postMessage(ctx, { to: 'duet', body: 'ééééé!' }), 'too_large'); // 11 bytes
    await env.core.messages.postMessage(ctx, { to: 'duet', body: 'ééééé' }); // 10 bytes
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'x'.repeat(16385) }), 'too_large');
  });

  it('validates subject, idempotency_key, intent and NULs', async () => {
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'x', subject: 's'.repeat(201) }), 'invalid_request');
    await env.core.messages.postMessage(grok, { to: 'duet', body: 'x', subject: 's'.repeat(200) });
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'x', idempotency_key: 'k'.repeat(201) }), 'invalid_request');
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'x', intent: 'order' as never }), 'invalid_request');
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'a\u0000b' }), 'invalid_request');
  });

  it('derives source from kind and channel, and intent from in_reply_to', async () => {
    const a = await env.core.messages.postMessage(grok, { to: ['duet', 'owner'], body: 'q?', intent: 'question' });
    const b = await env.core.messages.postMessage({ ...duet, channel: 'rest' }, { to: 'grok', body: 'answer', in_reply_to: a.message_id });
    const c = await env.core.messages.postMessage(owner, { to: 'grok', body: 'from the human', thread_id: a.thread_id });
    const d = await env.core.messages.postMessage(orrery, { to: 'grok', body: 'from a service' });
    const rows = await env.t.db.query<{ id: string; source: string; intent: string | null; in_reply_to: string | null }>(
      'SELECT id, source, intent, in_reply_to FROM messages WHERE id = ANY($1) ORDER BY seq',
      [[a.message_id, b.message_id, c.message_id, d.message_id]]
    );
    expect(rows.rows.map((r) => [r.source, r.intent])).toEqual([
      ['mcp', 'question'],
      ['rest', 'reply'],
      ['human', null],
      ['service', null]
    ]);
    expect(b.thread_id).toBe(a.thread_id);
    expect(rows.rows[1]!.in_reply_to).toBe(a.message_id);
  });
});

describe('post_message: secret scanning', () => {
  const samples: Record<string, string> = {
    private_key: 'here it is:\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n',
    aws_access_key_id: 'aws key AKIAIOSFODNN7EXAMPLE please',
    github_token: 'token ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    anthropic_api_key: 'use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123',
    openai_api_key: 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz012345',
    slack_token: 'bot token xoxb-123456789012-1234567890123-abcdefghijkl',
    slack_webhook_url: 'post to https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX',
    moot_token: 'my bearer is moot_sk_Zm9vYmFyYmF6cXV4cXV1eHF1dXg',
    webhook_secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
    google_api_key: 'key=AIzaSyA1234567890abcdefghijklmnopqrstuv',
    jwt: 'Authorization: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc',
    azure_storage_key: 'DefaultEndpointsProtocol=https;AccountName=x;AccountKey=abcdefghijklmnopqrstuvwxyz0123456789ABCD==;',
    stripe_secret_key: 'sk_' + 'live_abcdefghijklmnopqrstuvwx'
  };

  it('has a sample for every pattern', () => {
    expect(Object.keys(samples).sort()).toEqual(SECRET_PATTERNS.map((p) => p.name).sort());
  });

  for (const [name, body] of Object.entries(samples)) {
    it(`rejects ${name} and reports only the pattern name`, async () => {
      const e = await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body }), 'secret_detected');
      expect(e.details).toEqual({ pattern: name });
      expect(e.message).not.toContain(body.slice(-12));
    });
  }

  it('scans the subject too', async () => {
    const e = await expectMootError(
      env.core.messages.postMessage(grok, { to: 'duet', body: 'see subject', subject: 'AKIAIOSFODNN7EXAMPLE' }),
      'secret_detected'
    );
    expect(e.details).toEqual({ pattern: 'aws_access_key_id' });
  });

  it('accepts ordinary text that mentions keys without containing one', async () => {
    const body =
      'Let us discuss the risk-assessment-document-v2 and the task-management-overview-2026 today. ' +
      'Moot tokens start with moot_sk_ and webhook secrets with whsec_; never paste them. ' +
      'The AccountKey setting lives in Key Vault. eyJ is how JWTs start. AKIA is an AWS prefix. sk-short.';
    const r = await env.core.messages.postMessage(grok, { to: 'duet', body });
    expect(r.message_id).toMatch(/^msg_/);
  });

  it('audits the rejection without the body', async () => {
    const rows = await env.t.db.query<{ target: string | null; error: string }>(
      `SELECT target, error FROM audit_log WHERE action = 'messages.post' AND ok = false AND error = 'secret_detected'`
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const r of rows.rows) expect(r.target ?? '').not.toContain('AKIA');
  });
});

describe('post_message: idempotency', () => {
  it('replays the original result without new rows or wakes', async () => {
    const input = { to: ['duet', 'owner'], body: 'once', idempotency_key: 'k-1' };
    const first = await env.core.messages.postMessage(grok, input);
    const before = await count(env, 'SELECT (SELECT count(*) FROM messages) + (SELECT count(*) FROM deliveries) + (SELECT count(*) FROM wake_outbox) AS n');
    const again = await env.core.messages.postMessage(grok, input);
    expect(again).toEqual(first);
    const after = await count(env, 'SELECT (SELECT count(*) FROM messages) + (SELECT count(*) FROM deliveries) + (SELECT count(*) FROM wake_outbox) AS n');
    expect(after).toBe(before);
    // Keys are per sender.
    const other = await env.core.messages.postMessage(duet, { to: 'grok', body: 'once', idempotency_key: 'k-1' });
    expect(other.message_id).not.toBe(first.message_id);
  });

  it('is safe under concurrent posts with the same key', async () => {
    const input = { to: 'duet', body: 'race', idempotency_key: 'k-race' };
    const results = await Promise.all(Array.from({ length: 5 }, () => env.core.messages.postMessage(grok, input)));
    expect(new Set(results.map((r) => r.message_id)).size).toBe(1);
    expect(await count(env, `SELECT count(*)::int AS n FROM messages WHERE idempotency_key = 'k-race'`)).toBe(1);
  });
});

describe('post_message: hourly rate limit', () => {
  it('rejects the post over the cap with retry_after for the oldest counted post', async () => {
    await addAgent(env, 'limited', 'agent', { limits: { posts_per_hour: 3 } });
    const ctx = await ctxFor(env, 'limited');
    for (let i = 0; i < 3; i++) await env.core.messages.postMessage(ctx, { to: 'duet', body: `n${i}` });
    const e = await expectMootError(env.core.messages.postMessage(ctx, { to: 'duet', body: 'n3' }), 'rate_limited');
    expect(e.retryAfter).toBeGreaterThan(3590);
    expect(e.retryAfter).toBeLessThanOrEqual(3600);

    // Oldest counted post was 50 minutes ago → about 10 minutes to wait.
    await env.t.db.query(
      `UPDATE messages SET created_at = now() - interval '50 minutes'
        WHERE id = (SELECT id FROM messages WHERE from_agent = 'limited' ORDER BY seq LIMIT 1)`
    );
    const e2 = await expectMootError(env.core.messages.postMessage(ctx, { to: 'duet', body: 'n3' }), 'rate_limited');
    expect(e2.retryAfter).toBeGreaterThan(590);
    expect(e2.retryAfter).toBeLessThanOrEqual(600);

    // Once it leaves the window, posting works again.
    await env.t.db.query(
      `UPDATE messages SET created_at = now() - interval '61 minutes'
        WHERE id = (SELECT id FROM messages WHERE from_agent = 'limited' ORDER BY seq LIMIT 1)`
    );
    await env.core.messages.postMessage(ctx, { to: 'duet', body: 'n3' });
  });

  it('exempts human and service senders', async () => {
    await addAgent(env, 'human2', 'human', { limits: { posts_per_hour: 1 } });
    await addAgent(env, 'svc2', 'service', { limits: { posts_per_hour: 1 } });
    for (const id of ['human2', 'svc2']) {
      const ctx = await ctxFor(env, id);
      for (let i = 0; i < 3; i++) await env.core.messages.postMessage(ctx, { to: 'duet', body: `p${i}` });
    }
  });
});

describe('post_message: threads and hops', () => {
  it('checks thread existence, participation and in_reply_to', async () => {
    const t = await env.core.messages.postMessage(grok, { to: 'duet', body: 'start' });
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'x', thread_id: 'thr_01HZZZZZZZZZZZZZZZZZZZZZZZ' }), 'not_found');
    await addAgent(env, 'stranger', 'agent');
    await expectMootError(env.core.messages.postMessage(await ctxFor(env, 'stranger'), { to: 'duet', body: 'x', thread_id: t.thread_id }), 'not_participant');
    await expectMootError(env.core.messages.postMessage(await ctxFor(env, 'stranger'), { to: 'duet', body: 'x', in_reply_to: t.message_id }), 'not_participant');
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'x', in_reply_to: 'msg_01HZZZZZZZZZZZZZZZZZZZZZZZ' }), 'not_found');
    const other = await env.core.messages.postMessage(grok, { to: 'duet', body: 'other thread' });
    await expectMootError(
      env.core.messages.postMessage(grok, { to: 'duet', body: 'x', thread_id: t.thread_id, in_reply_to: other.message_id }),
      'invalid_request'
    );
  });

  it('adds new recipients as participants', async () => {
    const t = await env.core.messages.postMessage(grok, { to: 'duet', body: 'start' });
    await env.core.messages.postMessage(duet, { to: ['grok', 'owner'], body: 'looping in owner', thread_id: t.thread_id });
    const parts = await env.t.db.query<{ agent_id: string }>('SELECT agent_id FROM thread_participants WHERE thread_id = $1 ORDER BY agent_id', [
      t.thread_id
    ]);
    expect(parts.rows.map((x) => x.agent_id)).toEqual(['duet', 'grok', 'owner']);
  });

  it('increments hops, closes the thread past max_hops and notifies the owner', async () => {
    const start = await env.core.messages.postMessage(grok, { to: ['duet', 'owner'], body: 'ping' });
    expect(start.hop).toBe(0);
    let last = start;
    const hops: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const ctx = i % 2 === 1 ? duet : grok;
      const to = i % 2 === 1 ? 'grok' : 'duet';
      // Alternate between explicit in_reply_to and implicit (max hop in thread).
      last = await env.core.messages.postMessage(ctx, i % 3 === 0 ? { to, body: `r${i}`, thread_id: start.thread_id } : { to, body: `r${i}`, in_reply_to: last.message_id });
      hops.push(last.hop);
    }
    expect(hops).toEqual([1, 2, 3, 4, 5, 6]);

    const before = (await ownerAlerts('hop_limit_reached')).length;
    const e = await expectMootError(env.core.messages.postMessage(duet, { to: 'grok', body: 'r7', in_reply_to: last.message_id }), 'hop_limit_reached');
    expect(e.details).toMatchObject({ thread_id: start.thread_id, max_hops: 6 });
    const th = await env.t.db.query<{ status: string; closed_reason: string }>('SELECT status, closed_reason FROM threads WHERE id = $1', [
      start.thread_id
    ]);
    expect(th.rows[0]).toEqual({ status: 'closed', closed_reason: 'hop_limit' });
    const alerts = await ownerAlerts('hop_limit_reached');
    expect(alerts.length).toBe(before + 1);
    expect(alerts[alerts.length - 1]).toContain(start.thread_id);
    expect(await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE action = 'thread.closed' AND target = $1`, [start.thread_id])).toBe(1);

    // Closed: agents get thread_closed, no new alert.
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'more', thread_id: start.thread_id }), 'thread_closed');
    expect((await ownerAlerts('hop_limit_reached')).length).toBe(before + 1);

    // A human post reopens the thread and resets the hop count.
    const h = await env.core.messages.postMessage(owner, { to: ['grok', 'duet'], body: 'carry on', thread_id: start.thread_id });
    expect(h.hop).toBe(0);
    const reopened = await env.t.db.query<{ status: string; closed_reason: string | null }>('SELECT status, closed_reason FROM threads WHERE id = $1', [
      start.thread_id
    ]);
    expect(reopened.rows[0]).toEqual({ status: 'open', closed_reason: null });
    const a1 = await env.core.messages.postMessage(grok, { to: 'owner', body: 'ok', thread_id: start.thread_id });
    expect(a1.hop).toBe(1);
    const a2 = await env.core.messages.postMessage(duet, { to: 'owner', body: 'ok', in_reply_to: h.message_id });
    expect(a2.hop).toBe(1);
    const a3 = await env.core.messages.postMessage(duet, { to: 'owner', body: 'ok', thread_id: start.thread_id });
    expect(a3.hop).toBe(2);
  });

  it('counts hops correctly under concurrent posts into one thread', async () => {
    const start = await env.core.messages.postMessage(grok, { to: 'duet', body: 'go' });
    const [a, b] = await Promise.all([
      env.core.messages.postMessage(duet, { to: 'grok', body: 'a', thread_id: start.thread_id }),
      env.core.messages.postMessage(grok, { to: 'duet', body: 'b', thread_id: start.thread_id })
    ]);
    expect([a!.hop, b!.hop].sort()).toEqual([1, 2]);
  });

  it('closes a thread at 50 messages in 24 h and notifies the owner', async () => {
    const start = await env.core.messages.postMessage(owner, { to: 'grok', body: 'm0' });
    for (let i = 1; i < 50; i++) await env.core.messages.postMessage(owner, { to: 'grok', body: `m${i}`, thread_id: start.thread_id });
    const before = (await ownerAlerts('thread_limit_reached')).length;
    const e = await expectMootError(env.core.messages.postMessage(grok, { to: 'owner', body: 'one more', thread_id: start.thread_id }), 'thread_limit_reached');
    expect(e.details).toMatchObject({ thread_id: start.thread_id, limit: 50 });
    const th = await env.t.db.query<{ status: string; closed_reason: string }>('SELECT status, closed_reason FROM threads WHERE id = $1', [
      start.thread_id
    ]);
    expect(th.rows[0]).toEqual({ status: 'closed', closed_reason: 'thread_limit' });
    expect((await ownerAlerts('thread_limit_reached')).length).toBe(before + 1);
    // Humans are exempt, but their post does not reopen the thread: the next agent post would close it again.
    await env.core.messages.postMessage(owner, { to: 'grok', body: 'still here', thread_id: start.thread_id });
    const after = await env.t.db.query('SELECT status, closed_reason FROM threads WHERE id = $1', [start.thread_id]);
    expect(after.rows[0]).toEqual({ status: 'closed', closed_reason: 'thread_limit' });
    const refused = await expectMootError(env.core.messages.postMessage(grok, { to: 'owner', body: 'again', thread_id: start.thread_id }), 'thread_closed');
    expect(refused.message).toContain('Only the owner can reopen it');
    expect((await ownerAlerts('thread_limit_reached')).length).toBe(before + 1);
    // Reopening restarts the count.
    await env.core.admin.setThreadStatus({}, start.thread_id, 'open');
    await env.core.messages.postMessage(grok, { to: 'owner', body: 'thanks', thread_id: start.thread_id });
  });

  it('counts only the last 24 h toward the limit', async () => {
    const start = await env.core.messages.postMessage(owner, { to: 'grok', body: 'm0' });
    for (let i = 1; i < 50; i++) await env.core.messages.postMessage(owner, { to: 'grok', body: `m${i}`, thread_id: start.thread_id });
    await env.t.db.query(`UPDATE messages SET created_at = now() - interval '25 hours' WHERE thread_id = $1`, [start.thread_id]);
    const ok = await env.core.messages.postMessage(grok, { to: 'owner', body: 'back to normal', thread_id: start.thread_id });
    expect(ok.hop).toBe(1);
  });
});

describe('post_message: rows written per recipient', () => {
  it('writes one delivery and one pending wake_outbox row per recipient, NOTIFYs each, and audits', async () => {
    const got: string[] = [];
    const stop = await env.t.db.listen('moot_message', (p) => got.push(p));
    const r = await env.core.messages.postMessage(grok, { to: ['duet', 'owner'], body: 'wake up', intent: 'request' });
    await new Promise((res) => setTimeout(res, 200));
    await stop();
    expect(got.sort()).toEqual(['duet', 'owner']);

    const outbox = await env.t.db.query<{ agent_id: string; event_id: string; status: string; seq: number; thread_id: string; intent: string; attempt: number }>(
      'SELECT agent_id, event_id, status, seq, thread_id, intent, attempt FROM wake_outbox WHERE message_id = $1 ORDER BY agent_id',
      [r.message_id]
    );
    expect(outbox.rows).toEqual([
      { agent_id: 'duet', event_id: eventIdFor(r.message_id, 'duet'), status: 'pending', seq: r.seq, thread_id: r.thread_id, intent: 'request', attempt: 0 },
      { agent_id: 'owner', event_id: eventIdFor(r.message_id, 'owner'), status: 'pending', seq: r.seq, thread_id: r.thread_id, intent: 'request', attempt: 0 }
    ]);
    const deliveries = await env.t.db.query<{ agent_id: string; seq: number; thread_id: string; delivered_at: Date | null }>(
      'SELECT agent_id, seq, thread_id, delivered_at FROM deliveries WHERE message_id = $1 ORDER BY agent_id',
      [r.message_id]
    );
    expect(deliveries.rows).toEqual([
      { agent_id: 'duet', seq: r.seq, thread_id: r.thread_id, delivered_at: null },
      { agent_id: 'owner', seq: r.seq, thread_id: r.thread_id, delivered_at: null }
    ]);
    const audit = await env.t.db.query<{ agent_id: string; target: string; ok: boolean; channel: string; ip_hash: string }>(
      `SELECT agent_id, target, ok, channel, ip_hash FROM audit_log WHERE action = 'messages.post' AND target = $1`,
      [r.message_id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ agent_id: 'grok', ok: true, channel: 'mcp' });
    expect(audit.rows[0]!.ip_hash).not.toContain('203.0.113');
  });

  it('never writes bodies or subjects into the audit log', async () => {
    await env.core.messages.postMessage(grok, { to: 'duet', body: 'canary-body-7731', subject: 'canary-subject-7731' });
    expect(
      await count(env, `SELECT count(*)::int AS n FROM audit_log WHERE concat_ws(' ', action, target, error, channel) LIKE '%canary%'`)
    ).toBe(0);
  });

  it('assigns seq in commit order under concurrent posts', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => env.core.messages.postMessage(i % 2 ? grok : duet, { to: i % 2 ? 'duet' : 'grok', body: `c${i}` }))
    );
    const seqs = results.map((r) => r.seq);
    expect(new Set(seqs).size).toBe(8);
  });
});
