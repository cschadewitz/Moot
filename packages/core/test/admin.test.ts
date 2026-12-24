import { isValidWebhookSecret, silentLogger, testConfig } from '@moot/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type AdminAgentViewWithSecret, type Core } from '../src/index.js';
import { addAgent, ctxFor, expectMootError, setup, type Env } from './helpers.js';

let env: Env;
/** Same database, production-like URL rules (no http, exact claude_fire and Slack URLs). */
let strict: Core;
const ctx = { ip: '192.0.2.10' };

beforeAll(async () => {
  env = await setup('moot_core_admin');
  strict = createCore({ db: env.t.db, config: testConfig({ databaseUrl: env.t.url, allowHttpCallbacks: false, allowPrivateCallbacks: false }), logger: silentLogger });
});
afterAll(async () => {
  await env.t.drop();
});

describe('createAgent', () => {
  it('generates an ID that has nothing to do with the name, and keeps it when the agent is renamed', async () => {
    const make = (display_name: string) => env.core.admin.createAgent(ctx, { display_name, provider: 'x', kind: 'agent' });
    const [one, two] = [await make('Generated one'), await make('Generated two')];
    for (const { id } of [one, two]) expect(id).toMatch(/^agent-[2-9a-hjkmnp-tv-z]{8}$/);
    expect(one.id).not.toBe(two.id);
    expect(await env.core.admin.updateAgent(ctx, one.id, { display_name: 'Renamed one' })).toMatchObject({ id: one.id, display_name: 'Renamed one' });
  });

  it('refuses a name another agent has, also when two are created at once', async () => {
    const make = (display_name: string) => env.core.admin.createAgent(ctx, { display_name, provider: 'x', kind: 'agent' });
    const results = await Promise.allSettled([make('Same name'), make('same NAME')]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const other = await make('Other name');
    await expectMootError(env.core.admin.updateAgent(ctx, other.id, { display_name: 'SAME name' }), 'conflict');
    // Its own name, in another case, is free to it.
    expect((await env.core.admin.updateAgent(ctx, other.id, { display_name: 'OTHER name' })).display_name).toBe('OTHER name');
  });

  it('creates an agent with defaults and audits it', async () => {
    const a = await env.core.admin.createAgent(ctx, { id: 'duet', display_name: 'Claude Duet', provider: 'anthropic', kind: 'agent' });
    expect(a).toMatchObject({
      id: 'duet',
      display_name: 'Claude Duet',
      provider: 'anthropic',
      kind: 'agent',
      description: null,
      can_write: true,
      status: 'active',
      wake: { type: 'poll', url: null, has_secret: false, secret_ref: null, debounce_s: 0, daily_cap: null, skip_intents: [] },
      limits: { posts_per_hour: 20, max_body_bytes: 16384, max_recipients: 10 },
      last_seen_at: null
    });
    expect(a).not.toHaveProperty('generated_secret');
    const audit = await env.core.admin.listAudit(ctx, { action: 'admin.agent.create' });
    expect(audit[0]).toMatchObject({ agent_id: null, action: 'admin.agent.create', target: 'duet', ok: true, channel: 'admin' });
  });

  it('rejects duplicates (including moot) with conflict', async () => {
    await expectMootError(env.core.admin.createAgent(ctx, { id: 'duet', display_name: 'x', provider: 'x', kind: 'agent' }), 'conflict');
    await expectMootError(env.core.admin.createAgent(ctx, { id: 'moot', display_name: 'x', provider: 'x', kind: 'service' }), 'conflict');
  });

  it('validates id, kind, names and limits', async () => {
    const base = { display_name: 'X', provider: 'x', kind: 'agent' as const };
    for (const id of ['Grok', 'g', '1abc', 'a_b', 'a'.repeat(33), '']) {
      await expectMootError(env.core.admin.createAgent(ctx, { ...base, id }), 'invalid_request');
    }
    await expectMootError(env.core.admin.createAgent(ctx, { ...base, id: 'k1', kind: 'robot' as never }), 'invalid_request');
    await expectMootError(env.core.admin.createAgent(ctx, { ...base, id: 'k2', display_name: '' }), 'invalid_request');
    await expectMootError(env.core.admin.createAgent(ctx, { ...base, id: 'k3', limits: { max_body_bytes: 0 } }), 'invalid_request');
    await expectMootError(env.core.admin.createAgent(ctx, { ...base, id: 'k4', limits: { posts_per_hour: -1 } }), 'invalid_request');
    await expectMootError(env.core.admin.createAgent(ctx, { ...base, id: 'k5', can_write: 'yes' as never }), 'invalid_request');
    const ok = await env.core.admin.createAgent(ctx, { ...base, id: 'k6', can_write: false, description: 'd', limits: { posts_per_hour: 5, max_recipients: 3 } });
    expect(ok).toMatchObject({ can_write: false, description: 'd', limits: { posts_per_hour: 5, max_body_bytes: 16384, max_recipients: 3 } });
  });
});

describe('wake configuration', () => {
  it('webhook: requires an https url and generates a whsec_ secret once', async () => {
    await expectMootError(strict.admin.createAgent(ctx, { id: 'w0', display_name: 'W', provider: 'x', kind: 'agent', wake: { type: 'webhook' } }), 'invalid_request');
    await expectMootError(
      strict.admin.createAgent(ctx, { id: 'w0', display_name: 'W', provider: 'x', kind: 'agent', wake: { type: 'webhook', url: 'http://example.com/h' } }),
      'invalid_request'
    );
    await expectMootError(
      strict.admin.createAgent(ctx, { id: 'w0', display_name: 'W', provider: 'x', kind: 'agent', wake: { type: 'webhook', url: 'https://u:p@example.com/h' } }),
      'invalid_request'
    );
    // http is allowed when MOOT_ALLOW_HTTP_CALLBACKS is on (test config).
    await env.core.admin.createAgent(ctx, { id: 'w-http', display_name: 'W', provider: 'x', kind: 'agent', wake: { type: 'webhook', url: 'http://127.0.0.1:9/h' } });

    const a = (await strict.admin.createAgent(ctx, {
      id: 'grok',
      display_name: 'Grok',
      provider: 'xai',
      kind: 'agent',
      wake: { type: 'webhook', url: 'https://example.com/hooks/moot', skip_intents: ['info'] }
    })) as AdminAgentViewWithSecret;
    expect(a.wake).toEqual({ type: 'webhook', url: 'https://example.com/hooks/moot', has_secret: true, secret_ref: null, debounce_s: 300, daily_cap: null, skip_intents: ['info'] });
    expect(isValidWebhookSecret(a.generated_secret)).toBe(true);
    expect(await env.core.agents.getWakeSecret('grok')).toBe(a.generated_secret);
    const stored = await env.t.db.query<{ wake_secret_ciphertext: string }>(`SELECT wake_secret_ciphertext FROM agents WHERE id = 'grok'`);
    expect(stored.rows[0]!.wake_secret_ciphertext).toMatch(/^v1:/);
    expect(stored.rows[0]!.wake_secret_ciphertext).not.toContain(a.generated_secret!.slice(6));
    expect(await env.core.admin.getAgent(ctx, 'grok')).not.toHaveProperty('generated_secret');

    // Same type, secret and url omitted: both kept, nothing generated, other fields kept.
    const b = (await strict.admin.setWake(ctx, 'grok', { type: 'webhook', debounce_s: 60 })) as AdminAgentViewWithSecret;
    expect(b.generated_secret).toBeUndefined();
    expect(b.wake).toMatchObject({ url: 'https://example.com/hooks/moot', debounce_s: 60, skip_intents: ['info'], has_secret: true });
    expect(await env.core.agents.getWakeSecret('grok')).toBe(a.generated_secret);

    // secret: null rotates to a new generated secret.
    const c = (await strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret: null })) as AdminAgentViewWithSecret;
    expect(isValidWebhookSecret(c.generated_secret)).toBe(true);
    expect(c.generated_secret).not.toBe(a.generated_secret);
    expect(c.wake.debounce_s).toBe(60);

    // A provided secret must be a valid whsec_.
    await expectMootError(strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret: 'not-a-secret' }), 'invalid_request');
    const mine = 'whsec_' + Buffer.alloc(32, 9).toString('base64');
    const d = (await strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret: mine })) as AdminAgentViewWithSecret;
    expect(d.generated_secret).toBeUndefined();
    expect(await env.core.agents.getWakeSecret('grok')).toBe(mine);
    // Clearing the (unset) env reference keeps the stored secret.
    const e = (await strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret_ref: null })) as AdminAgentViewWithSecret;
    expect(e.generated_secret).toBeUndefined();
    expect(await env.core.agents.getWakeSecret('grok')).toBe(mine);
    await expectMootError(strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret: mine, secret_ref: 'env:X' }), 'invalid_request');
  });

  it('webhook: accepts "Bearer <key>" for a receiver that checks a key, and keeps it hidden', async () => {
    const key = 'k3y-' + 'a'.repeat(40);
    const a = (await strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret: `Bearer ${key}` })) as AdminAgentViewWithSecret;
    expect(a.generated_secret).toBeUndefined();
    expect(a.wake).toMatchObject({ type: 'webhook', has_secret: true });
    expect(JSON.stringify(a)).not.toContain(key);
    expect(await env.core.agents.getWakeSecret('grok')).toBe(`Bearer ${key}`);
    for (const secret of [key, `bearer ${key}`, 'Bearer short', `Bearer ${key} x`, `Bearer ${key}\r\nX-Evil: 1`, `Bearer ${key}\n`]) {
      await expectMootError(strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret }), 'invalid_request');
    }
  });

  it('secret_ref reads the wake secret from the environment', async () => {
    const r = await strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret_ref: 'env:MOOT_TEST_WAKE_SECRET_GROK' });
    expect(r.wake).toMatchObject({ has_secret: true, secret_ref: 'env:MOOT_TEST_WAKE_SECRET_GROK' });
    expect(await env.core.agents.getWakeSecret('grok')).toBeNull();
    process.env.MOOT_TEST_WAKE_SECRET_GROK = 'whsec_fromenv';
    try {
      expect(await env.core.agents.getWakeSecret('grok')).toBe('whsec_fromenv');
    } finally {
      delete process.env.MOOT_TEST_WAKE_SECRET_GROK;
    }
    await expectMootError(strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret_ref: 'env:lower' }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'grok', { type: 'webhook', secret_ref: 'vault:X' }), 'invalid_request');
  });

  it('claude_fire: exact routine URL and a token, with fire defaults', async () => {
    await addAgent(env, 'code', 'agent');
    const url = 'https://api.anthropic.com/v1/claude_code/routines/rtn_123/fire';
    await expectMootError(strict.admin.setWake(ctx, 'code', { type: 'claude_fire', url, }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'code', { type: 'claude_fire', url: 'https://example.com/fire', secret: 't' }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'code', { type: 'claude_fire', secret: 't' }), 'invalid_request');
    const a = (await strict.admin.setWake(ctx, 'code', { type: 'claude_fire', url, secret: 'routine-token' })) as AdminAgentViewWithSecret;
    expect(a.generated_secret).toBeUndefined();
    expect(a.wake).toMatchObject({ type: 'claude_fire', url, has_secret: true, debounce_s: 1800, daily_cap: 6 });
    expect(await env.core.agents.getWakeSecret('code')).toBe('routine-token');
    // Local fakes: any URL when http callbacks are allowed.
    const b = await env.core.admin.setWake(ctx, 'code', { type: 'claude_fire', url: 'http://127.0.0.1:8787/fire', secret: 'x', daily_cap: null, debounce_s: 0 });
    expect(b.wake).toMatchObject({ url: 'http://127.0.0.1:8787/fire', daily_cap: null, debounce_s: 0 });
  });

  it('slack_nudge: secret is the Slack incoming-webhook URL, no url', async () => {
    await addAgent(env, 'nudge', 'agent');
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'slack_nudge', secret: 'https://example.com/x' }), 'invalid_request');
    await expectMootError(
      strict.admin.setWake(ctx, 'nudge', { type: 'slack_nudge', url: 'https://example.com', secret: 'https://hooks.slack.com/services/T/B/C' }),
      'invalid_request'
    );
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'slack_nudge' }), 'invalid_request');
    const a = await strict.admin.setWake(ctx, 'nudge', { type: 'slack_nudge', secret: 'https://hooks.slack.com/services/T/B/C' });
    expect(a.wake).toMatchObject({ type: 'slack_nudge', url: null, has_secret: true, debounce_s: 1800, daily_cap: 12 });
    expect(await env.core.agents.getWakeSecret('nudge')).toBe('https://hooks.slack.com/services/T/B/C');
  });

  it('events and poll take no url or secret and clear stored ones', async () => {
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'events', url: 'https://example.com' }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'poll', secret: 'x' }), 'invalid_request');
    const a = await strict.admin.setWake(ctx, 'nudge', { type: 'events' });
    expect(a.wake).toEqual({ type: 'events', url: null, has_secret: false, secret_ref: null, debounce_s: 300, daily_cap: null, skip_intents: [] });
    expect(await env.core.agents.getWakeSecret('nudge')).toBeNull();
    const b = await strict.admin.setWake(ctx, 'nudge', { type: 'poll', url: null, secret: null });
    expect(b.wake).toMatchObject({ type: 'poll', debounce_s: 0, daily_cap: null });
  });

  it('validates type, debounce, cap and skip_intents', async () => {
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'pigeon' as never }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'poll', debounce_s: -1 }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'poll', daily_cap: -1 }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'nudge', { type: 'poll', skip_intents: ['chatter'] as never }), 'invalid_request');
    await expectMootError(strict.admin.setWake(ctx, 'nobody', { type: 'poll' }), 'not_found');
    await expectMootError(strict.admin.setWake(ctx, 'moot', { type: 'poll' }), 'forbidden');
    const audit = await env.core.admin.listAudit(ctx, { action: 'admin.agent.set_wake', limit: 1 });
    expect(audit[0]).toMatchObject({ agent_id: null, channel: 'admin', ok: true });
  });
});

describe('updateAgent', () => {
  it('updates fields, protects moot and validates', async () => {
    const a = await env.core.admin.updateAgent(ctx, 'duet', { display_name: 'Duet', description: 'Claude', limits: { posts_per_hour: 40 }, can_write: false });
    expect(a).toMatchObject({ display_name: 'Duet', description: 'Claude', can_write: false, limits: { posts_per_hour: 40, max_body_bytes: 16384 } });
    expect(new Date(a.updated_at).getTime()).toBeGreaterThanOrEqual(new Date(a.created_at).getTime());
    const b = await env.core.admin.updateAgent(ctx, 'duet', { description: null, can_write: true, status: 'disabled' });
    expect(b).toMatchObject({ description: null, can_write: true, status: 'disabled' });
    await env.core.admin.updateAgent(ctx, 'duet', { status: 'active' });
    await expectMootError(env.core.admin.updateAgent(ctx, 'duet', { status: 'gone' as never }), 'invalid_request');
    await expectMootError(env.core.admin.updateAgent(ctx, 'nobody', { display_name: 'x' }), 'not_found');
    await expectMootError(env.core.admin.updateAgent(ctx, 'moot', { status: 'disabled' }), 'forbidden');
    expect((await env.core.admin.getAgent(ctx, 'moot')).status).toBe('active');
    await expectMootError(env.core.admin.getAgent(ctx, 'nobody'), 'not_found');
    const list = await env.core.admin.listAgents(ctx);
    expect(list.map((x) => x.id)).toContain('moot');
  });
});

describe('credentials', () => {
  it('issues, lists and revokes credentials', async () => {
    await expectMootError(env.core.admin.issueCredential(ctx, 'moot', {}), 'forbidden');
    await expectMootError(env.core.admin.issueCredential(ctx, 'nobody', {}), 'not_found');
    await expectMootError(env.core.admin.issueCredential(ctx, 'duet', { scopes: ['moot:admin' as never] }), 'invalid_request');
    await expectMootError(env.core.admin.issueCredential(ctx, 'k6', { scopes: ['moot:write'] }), 'invalid_request');
    const c = await env.core.admin.issueCredential(ctx, 'duet', { scopes: ['moot:read', 'moot:read'], label: 'connector' });
    expect(c).toMatchObject({ agent_id: 'duet', label: 'connector', scopes: ['moot:read'], revoked_at: null, last_used_at: null });
    expect(c.id).toMatch(/^cred_/);
    const list = await env.core.admin.listCredentials(ctx, 'duet');
    expect(list.map((x) => x.id)).toContain(c.id);
    expect(list.every((x) => !('token' in x))).toBe(true);
    expect(await env.core.admin.listCredentials(ctx, 'nobody')).toEqual([]);
    const r1 = await env.core.admin.revokeCredential(ctx, c.id);
    const r2 = await env.core.admin.revokeCredential(ctx, c.id);
    expect(r1.revoked_at).not.toBeNull();
    expect(r2.revoked_at).toBe(r1.revoked_at);
    await expectMootError(env.core.admin.revokeCredential(ctx, 'cred_nope'), 'not_found');
    const audit = await env.core.admin.listAudit(ctx, { action: 'admin.credential.revoke' });
    expect(audit[0]).toMatchObject({ target: c.id, channel: 'admin', agent_id: null });
  });
});

describe('audit, wakes and threads', () => {
  it('lists audit rows newest first with filters and before_id paging', async () => {
    const all = await env.core.admin.listAudit(ctx, { limit: 3 });
    expect(all).toHaveLength(3);
    expect(all[0]!.id).toBeGreaterThan(all[1]!.id);
    const next = await env.core.admin.listAudit(ctx, { limit: 3, before_id: all[2]!.id });
    expect(next[0]!.id).toBeLessThan(all[2]!.id);
    expect(all[0]).not.toHaveProperty('ip_hash');
  });

  it('shows thread detail, closes and reopens threads, and lists wakes', async () => {
    await addAgent(env, 'owner', 'human');
    const grok = await ctxFor(env, 'grok');
    const p = await env.core.messages.postMessage(grok, { to: ['duet', 'owner'], body: 'hello', subject: 'S' });
    const r = await env.core.messages.postMessage(await ctxFor(env, 'duet'), { to: 'grok', body: 'hi', in_reply_to: p.message_id });
    await env.core.messages.readMessages(await ctxFor(env, 'owner'), {});

    const detail = await env.core.admin.getThread(ctx, p.thread_id);
    expect(detail.thread).toMatchObject({ id: p.thread_id, subject: 'S', message_count: 2, unread_count: 3, status: 'open' });
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[0]).toMatchObject({ id: p.message_id, from: 'grok', to: ['duet', 'owner'], body: 'hello', subject: 'S', untrusted: true });
    expect(detail.messages[0]!.recipients.find((x) => x.agent_id === 'owner')!.delivered_at).not.toBeNull();
    expect(detail.messages[0]!.recipients.find((x) => x.agent_id === 'duet')).toEqual({ agent_id: 'duet', delivered_at: null, acked_at: null, woken_at: null, expects_reply: true });
    expect(detail.messages[1]).toMatchObject({ id: r.message_id, in_reply_to: p.message_id, intent: 'reply' });
    await expectMootError(env.core.admin.getThread(ctx, 'thr_nope'), 'not_found');

    const closed = await env.core.admin.setThreadStatus(ctx, p.thread_id, 'closed', 'paused by owner');
    expect(closed.status).toBe('closed');
    const row = await env.t.db.query<{ closed_reason: string }>('SELECT closed_reason FROM threads WHERE id = $1', [p.thread_id]);
    expect(row.rows[0]!.closed_reason).toBe('paused by owner');
    await expectMootError(env.core.messages.postMessage(grok, { to: 'duet', body: 'x', thread_id: p.thread_id }), 'thread_closed');
    const reopened = await env.core.admin.setThreadStatus(ctx, p.thread_id, 'open');
    expect(reopened.status).toBe('open');
    await env.core.messages.postMessage(grok, { to: 'duet', body: 'x', thread_id: p.thread_id });
    await expectMootError(env.core.admin.setThreadStatus(ctx, 'thr_nope', 'closed'), 'not_found');
    await expectMootError(env.core.admin.setThreadStatus(ctx, p.thread_id, 'paused' as never), 'invalid_request');
    expect((await env.core.admin.listAudit(ctx, { action: 'admin.thread.close' }))[0]).toMatchObject({ target: p.thread_id });

    const wakes = await env.core.admin.listWakes(ctx, { agent_id: 'duet' });
    expect(wakes.length).toBeGreaterThanOrEqual(2);
    expect(wakes[0]).toMatchObject({ agent_id: 'duet', status: 'pending', attempt: 0, sent_at: null, last_error: null });
    expect(wakes[0]!.event_id).toMatch(/^evt_.+_duet$/);
    expect(await env.core.admin.listWakes(ctx, { status: 'dead' })).toEqual([]);
  });

  it('purge runs on demand and is audited', async () => {
    const r = await env.core.admin.purge(ctx);
    expect(r).toEqual({ bodies_purged: 0, audit_rows_deleted: 0, outbox_rows_deleted: 0 });
    expect((await env.core.admin.listAudit(ctx, { action: 'admin.purge' }))[0]).toMatchObject({ agent_id: null, channel: 'admin', ok: true });
  });
});

describe('agent directory', () => {
  it('gets and lists agents (disabled only on request)', async () => {
    const g = await env.core.agents.get('grok');
    expect(g).toMatchObject({ id: 'grok', kind: 'agent', status: 'active', wake: { type: 'webhook', hasSecret: true }, limits: { postsPerHour: 20 } });
    expect(await env.core.agents.get('nobody')).toBeNull();
    await addAgent(env, 'gone', 'agent');
    await env.core.admin.updateAgent(ctx, 'gone', { status: 'disabled' });
    expect((await env.core.agents.list()).map((a) => a.id)).not.toContain('gone');
    expect((await env.core.agents.list({ includeDisabled: true })).map((a) => a.id)).toContain('gone');
    expect(await env.core.agents.getWakeSecret('nobody')).toBeNull();
    expect(await env.core.agents.getWakeSecret('gone')).toBeNull();
  });
});
