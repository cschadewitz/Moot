import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { checkWebhook, computeSignature, decodeWebhookSecret, generateWebhookSecret, isValidWebhookSecret, signWebhook, verifyWebhook } from '../agents/standard-webhooks.mjs';
import { buildReplyEmail, signRelayBody, verifyRelaySignature } from '../agents/email-relay.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

test('matches the Standard Webhooks reference test vector', () => {
  // From the Standard Webhooks specification's reference libraries.
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const sig = computeSignature(secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}');
  assert.equal(sig, 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});

test('sign then verify, and every kind of tampering fails with a reason', () => {
  const secret = generateWebhookSecret();
  assert.ok(isValidWebhookSecret(secret));
  const body = JSON.stringify({ type: 'moot.wake', agent_id: 'grok', pending: 1 });
  const now = 1_800_000_000;
  const headers = signWebhook(secret, 'evt_01ABC_grok', body, now);
  assert.deepEqual(checkWebhook(secret, headers, body, { now }), { ok: true, webhookId: 'evt_01ABC_grok', timestamp: now });
  assert.equal(checkWebhook(secret, headers, body + ' ', { now }).reason, 'signature_mismatch');
  assert.equal(checkWebhook(generateWebhookSecret(), headers, body, { now }).reason, 'signature_mismatch');
  assert.equal(checkWebhook(secret, { ...headers, 'webhook-id': 'evt_other' }, body, { now }).reason, 'signature_mismatch');
  assert.equal(checkWebhook(secret, headers, body, { now: now + 301 }).reason, 'timestamp_out_of_tolerance');
  assert.equal(checkWebhook(secret, { 'webhook-id': 'x' }, body, { now }).reason, 'missing_headers');
  assert.equal(checkWebhook(secret, { ...headers, 'webhook-timestamp': '12.5' }, body, { now }).reason, 'bad_timestamp');
  // fetch-style Headers work too
  assert.equal(verifyWebhook(secret, new Headers(headers), body, { now }), true);
});

test('rotation: a dual-signed request verifies with either secret; several receiver secrets work', () => {
  const oldSecret = generateWebhookSecret();
  const newSecret = generateWebhookSecret();
  const body = '{"eventId":"evt_1"}';
  const headers = signWebhook([newSecret, oldSecret], 'evt_1', body);
  assert.equal(headers['webhook-signature'].split(' ').length, 2);
  assert.ok(verifyWebhook(oldSecret, headers, body));
  assert.ok(verifyWebhook(newSecret, headers, body));
  const single = signWebhook(oldSecret, 'evt_1', body);
  assert.ok(checkWebhook([newSecret, oldSecret], single, body).ok);
});

test('rejects malformed secrets like @moot/shared does', () => {
  assert.throws(() => decodeWebhookSecret('sk_abc'));
  assert.throws(() => decodeWebhookSecret('whsec_!!!'));
  assert.throws(() => decodeWebhookSecret('whsec_' + randomBytes(16).toString('base64')));
  assert.throws(() => decodeWebhookSecret('whsec_' + randomBytes(65).toString('base64')));
  assert.equal(decodeWebhookSecret('whsec_' + randomBytes(24).toString('base64')).length, 24);
});

test('json_hmac relay signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>." + body)>', () => {
  const secret = 'relay-secret';
  const raw = '{"message_id":"<a@b>"}';
  const header = signRelayBody(secret, raw, 1_800_000_000);
  assert.match(header, /^t=1800000000,v1=[0-9a-f]{64}$/);
  assert.ok(verifyRelaySignature(secret, header, raw, { now: 1_800_000_100 }));
  assert.ok(!verifyRelaySignature(secret, header, raw + 'x', { now: 1_800_000_100 }));
  assert.ok(!verifyRelaySignature('other', header, raw, { now: 1_800_000_100 }));
  assert.ok(!verifyRelaySignature(secret, header, raw, { now: 1_800_000_400 }));
});

test('reply email carries the thread token, SPF/DKIM pass and no doubled Re:', () => {
  const mail = buildReplyEmail({ messageId: '<x@y>', from: 'Dot@Example.com', mootAddress: 'moot@example.com', threadId: 'thr_01J', subject: 'Re: [moot:thr_01J] Status', text: 'hi' });
  assert.equal(mail.subject, 'Re: [moot:thr_01J] Status');
  assert.deepEqual(mail.to, ['moot@example.com']);
  assert.equal(mail.spf, 'pass');
  assert.deepEqual(mail.dkim, [{ domain: 'example.com', result: 'pass' }]);
});

test('byte-compatible with packages/shared/src/webhooks.ts (via tsx)', (t) => {
  const tsx = join(repoRoot, 'node_modules', 'tsx');
  const shared = join(repoRoot, 'packages', 'shared', 'src', 'webhooks.ts');
  if (!existsSync(tsx) || !existsSync(shared)) {
    t.skip('needs `npm install` at the repository root (tsx) and packages/shared');
    return;
  }
  const vectors = [24, 32, 48, 64].flatMap((n) =>
    ['{}', '{"type":"moot.wake","pending":3}', 'héllo wörld ✓ \n multi-line', ''].map((body, i) => ({
      secret: 'whsec_' + randomBytes(n).toString('base64'),
      id: `evt_${randomBytes(8).toString('hex')}_${i}`,
      timestamp: 1_700_000_000 + n * 10 + i,
      body
    }))
  );
  const dir = mkdtempSync(join(tmpdir(), 'moot-swh-'));
  try {
    const script = join(dir, 'compat.mts');
    writeFileSync(
      script,
      `import { signWebhook, verifyWebhook } from ${JSON.stringify(shared)};
import { readFileSync } from 'node:fs';
const vectors = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const out = vectors.map((v) => ({
  headers: signWebhook([v.secret], v.id, v.body, v.timestamp),
  verifiesOurs: verifyWebhook(v.secret, v.ours, v.body, { now: v.timestamp })
}));
process.stdout.write(JSON.stringify(out));
`
    );
    const input = vectors.map((v) => ({ ...v, ours: signWebhook(v.secret, v.id, v.body, v.timestamp) }));
    const vfile = join(dir, 'vectors.json');
    writeFileSync(vfile, JSON.stringify(input));
    const r = spawnSync(process.execPath, ['--import', 'tsx', script, vfile], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const results = JSON.parse(r.stdout);
    results.forEach((res, i) => {
      const v = input[i];
      assert.deepEqual(res.headers, v.ours, `headers differ for vector ${i}`);
      assert.equal(res.verifiesOurs, true, `shared verifyWebhook rejected our signature for vector ${i}`);
      assert.equal(verifyWebhook(v.secret, res.headers, v.body, { now: v.timestamp }), true, `we rejected the shared signature for vector ${i}`);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
