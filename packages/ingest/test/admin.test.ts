import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSecretBox, isMootError, testConfig, type CreateIngestSourceInput } from '@moot/shared';
import { createTestDb, harness, insertAgent, type Harness, type TestDb } from './helpers.js';

let t: TestDb;
let h: Harness;

beforeAll(async () => {
  t = await createTestDb('moot_ingest_admin');
  for (const id of ['dot', 'grok', 'claude']) await insertAgent(t.db, id);
  await insertAgent(t.db, 'sleepy', { status: 'disabled' });
  h = harness(t.db);
});
afterAll(async () => {
  await t.drop();
});
beforeEach(() => h.audit.clear());

const emailConfig = { allowed_from: 'Dot-XYZ@ChatGPT.com', moot_address: 'Moot@Example.com', default_to: ['grok'], format: 'json_hmac' };

async function invalid(p: Promise<unknown>): Promise<{ code: string; message: string; details?: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    if (isMootError(e)) return { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) };
    throw e;
  }
  throw new Error('expected a MootError');
}

describe('IngestSourceAdmin', () => {
  it('creates an email source, normalizes config, generates and encrypts the secret', async () => {
    const created = await h.ingest.sources.create({ ip: '203.0.113.9' }, { kind: 'email', agent_id: 'dot', config: { ...emailConfig, extra: 'dropped' } });
    expect(created.id).toMatch(/^ing_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(created).toMatchObject({
      kind: 'email',
      agent_id: 'dot',
      enabled: true,
      has_secret: true,
      endpoint_path: `/ingest/email/${created.id}`,
      config: { allowed_from: 'dot-xyz@chatgpt.com', moot_address: 'moot@example.com', default_to: ['grok'], format: 'json_hmac' }
    });
    expect(created.config).not.toHaveProperty('extra');
    expect(created.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = await t.db.query<{ secret_ciphertext: string }>(`SELECT secret_ciphertext FROM ingest_sources WHERE id = $1`, [created.id]);
    expect(row.rows[0]!.secret_ciphertext).not.toContain(created.secret!);
    expect(createSecretBox(testConfig().encryptionKey).decrypt(row.rows[0]!.secret_ciphertext)).toBe(created.secret);
    expect(h.audit.actions('admin.ingest_source.create')[0]).toMatchObject({ target: created.id, ok: true, channel: 'admin', ip: '203.0.113.9' });
    const listed = await h.ingest.sources.list({});
    const view = listed.find((v) => v.id === created.id)!;
    expect(view).not.toHaveProperty('secret');
    expect(view.created_at).toMatch(/Z$/);
  });

  it('does not return a secret the admin supplied', async () => {
    const created = await h.ingest.sources.create({}, { kind: 'slack', agent_id: 'dot', config: { channel_id: 'C0123ABCD', user_id: 'U0123ABCD', default_to: ['grok', 'claude'] }, secret: 'abcdef0123456789abcdef0123456789' });
    expect(created).not.toHaveProperty('secret');
    expect(created.has_secret).toBe(true);
  });

  it('validates kind, agent and config per kind', async () => {
    const cases: Array<[CreateIngestSourceInput, RegExp]> = [
      [{ kind: 'fax' as never, agent_id: 'dot', config: {} }, /kind/],
      [{ kind: 'email', agent_id: 'nobody', config: emailConfig }, /unknown agent/],
      [{ kind: 'email', agent_id: 'sleepy', config: emailConfig }, /disabled/],
      [{ kind: 'email', agent_id: 'moot', config: emailConfig }, /moot/],
      [{ kind: 'email', agent_id: 'Bad Id', config: emailConfig }, /agent_id/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, allowed_from: 'not-an-email' } }, /allowed_from/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, moot_address: 'moot+x@example.com' } }, /moot_address/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, format: 'mailgun' } }, /format/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, default_to: [] } }, /default_to/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, default_to: 'grok' } }, /default_to/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, default_to: ['dot'] } }, /source agent/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, default_to: ['moot'] } }, /moot/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, default_to: ['ghost', 'sleepy'] } }, /unknown or disabled/],
      [{ kind: 'slack', agent_id: 'dot', config: { channel_id: 'general', user_id: 'U0123ABCD', default_to: ['grok'] } }, /channel_id/],
      [{ kind: 'slack', agent_id: 'dot', config: { channel_id: 'C0123ABCD', user_id: 'dot', default_to: ['grok'] } }, /user_id/],
      [{ kind: 'github', agent_id: 'dot', config: { repo: 'just-a-name', sender_login: 'dot', default_to: ['grok'] } }, /repo/],
      [{ kind: 'github', agent_id: 'dot', config: { repo: 'o/r', sender_login: 'bad login!', default_to: ['grok'] } }, /sender_login/],
      [{ kind: 'github', agent_id: 'dot', config: null as never }, /config/],
      [{ kind: 'github', agent_id: 'dot', config: { repo: 'o/r', sender_login: 'dot', default_to: ['grok'] }, secret: 'short' }, /secret/],
      [{ kind: 'github', agent_id: 'dot', config: { repo: 'o/r', sender_login: 'dot', default_to: ['grok'] }, secret: 'has spaces in it ok' }, /secret/],
      [{ kind: 'email', agent_id: 'dot', config: { ...emailConfig, format: 'sendgrid' }, secret: 'not/url+safe=secret' }, /URL/]
    ];
    for (const [input, re] of cases) {
      const err = await invalid(h.ingest.sources.create({}, input));
      expect(err.code, JSON.stringify(input)).toBe('invalid_request');
      expect(err.message, JSON.stringify(input)).toMatch(re);
    }
    const unknown = await invalid(h.ingest.sources.create({}, { kind: 'email', agent_id: 'dot', config: { ...emailConfig, default_to: ['ghost', 'grok'] } }));
    expect(unknown.details).toMatchObject({ unknown: ['ghost'] });
    const audits = h.audit.actions('admin.ingest_source.create');
    expect(audits).toHaveLength(cases.length + 1);
    expect(audits.every((a) => a.ok === false && a.error === 'invalid_request')).toBe(true);
    const count = await t.db.query(`SELECT 1 FROM ingest_sources WHERE config->>'repo' = 'o/r'`);
    expect(count.rowCount).toBe(0);
  });

  it('accepts GitHub App logins and dedupes default_to', async () => {
    const created = await h.ingest.sources.create({}, { kind: 'github', agent_id: 'dot', config: { repo: 'owner/repo', sender_login: 'chatgpt-codex[bot]', default_to: ['grok', 'grok', 'claude'] } });
    expect(created.config.default_to).toEqual(['grok', 'claude']);
  });

  it('updates enabled, merges config and rotates the secret', async () => {
    const created = await h.ingest.sources.create({}, { kind: 'slack', agent_id: 'dot', config: { channel_id: 'C0123ABCD', user_id: 'U0123ABCD', default_to: ['grok'] } });
    h.audit.clear();
    const disabled = await h.ingest.sources.update({}, created.id, { enabled: false });
    expect(disabled.enabled).toBe(false);
    const merged = await h.ingest.sources.update({}, created.id, { config: { default_to: ['claude'] } });
    expect(merged.config).toEqual({ channel_id: 'C0123ABCD', user_id: 'U0123ABCD', default_to: ['claude'] });
    expect(merged.enabled).toBe(false);
    await h.ingest.sources.update({}, created.id, { secret: 'rotated-secret-0123456789abcdef' });
    const row = await t.db.query<{ secret_ciphertext: string }>(`SELECT secret_ciphertext FROM ingest_sources WHERE id = $1`, [created.id]);
    expect(createSecretBox(testConfig().encryptionKey).decrypt(row.rows[0]!.secret_ciphertext)).toBe('rotated-secret-0123456789abcdef');
    expect(h.audit.actions('admin.ingest_source.update').map((a) => a.ok)).toEqual([true, true, true]);
  });

  it('validates updates', async () => {
    const created = await h.ingest.sources.create({}, { kind: 'email', agent_id: 'dot', config: emailConfig, secret: 'has+plus/and=equals' });
    expect((await invalid(h.ingest.sources.update({}, 'ing_01JZZZZZZZZZZZZZZZZZZZZZZZ', { enabled: false }))).code).toBe('not_found');
    expect((await invalid(h.ingest.sources.update({}, created.id, { enabled: 'yes' as never }))).message).toMatch(/enabled/);
    expect((await invalid(h.ingest.sources.update({}, created.id, { config: { default_to: ['sleepy'] } }))).message).toMatch(/unknown or disabled/);
    expect((await invalid(h.ingest.sources.update({}, created.id, { config: { allowed_from: 'nope' } }))).message).toMatch(/allowed_from/);
    expect((await invalid(h.ingest.sources.update({}, created.id, { secret: 'tiny' }))).message).toMatch(/secret/);
    // Switching to sendgrid with a secret that cannot live in the Parse URL needs a new secret.
    expect((await invalid(h.ingest.sources.update({}, created.id, { config: { format: 'sendgrid' } }))).message).toMatch(/URL-safe/);
    const switched = await h.ingest.sources.update({}, created.id, { config: { format: 'sendgrid' }, secret: 'url-safe_secret.0123456789' });
    expect(switched.config.format).toBe('sendgrid');
    const view = (await h.ingest.sources.list({})).find((v) => v.id === created.id)!;
    expect(view.config).toMatchObject({ format: 'sendgrid', allowed_from: 'dot-xyz@chatgpt.com' });
  });

  it('deletes sources and their de-duplication rows', async () => {
    const created = await h.ingest.sources.create({}, { kind: 'github', agent_id: 'dot', config: { repo: 'o/r2', sender_login: 'dot', default_to: ['grok'] } });
    await t.db.query(`INSERT INTO ingest_seen (source_id, delivery_id) VALUES ($1, 'github:abc')`, [created.id]);
    await h.ingest.sources.delete({}, created.id);
    expect((await t.db.query(`SELECT 1 FROM ingest_sources WHERE id = $1`, [created.id])).rowCount).toBe(0);
    expect((await t.db.query(`SELECT 1 FROM ingest_seen WHERE source_id = $1`, [created.id])).rowCount).toBe(0);
    expect((await invalid(h.ingest.sources.delete({}, created.id))).code).toBe('not_found');
    expect(h.audit.actions('admin.ingest_source.delete').map((a) => [a.target, a.ok])).toEqual([
      [created.id, true],
      [created.id, false]
    ]);
    // The deleted source's endpoint now answers 404.
    const res = await h.post(created.endpoint_path, { body: '{}' });
    expect(res.status).toBe(404);
  });
});
