import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildState, credentialSpecs, findTokens, redact, resolveSecret, runSeed } from '../seed.mjs';
import { generateWebhookSecret } from '../agents/standard-webhooks.mjs';
import { startMockMoot } from './mock-moot.mjs';

const seedFile = fileURLToPath(new URL('../moot.seed.json', import.meta.url));
const seed = JSON.parse(readFileSync(seedFile, 'utf8'));
const tok = (name) => `moot_sk_${name.padEnd(43, 'x')}`;

test('the seed file describes the demo agents the contracts expect', () => {
  const byId = Object.fromEntries(seed.agents.map((a) => [a.id, a]));
  assert.equal(byId.casey.kind, 'human');
  assert.equal(byId.grok.wake.type, 'webhook');
  assert.equal(byId.grok.wake.secret, 'env:GROK_WAKE_SECRET');
  assert.deepEqual(byId.grok.wake.skip_intents, ['info']);
  assert.equal(byId.duet.wake.type, 'poll');
  assert.equal(byId.dot.can_write, false);
  assert.equal(byId.dot.wake.type, 'events');
  assert.deepEqual(byId.dot.credential.scopes, ['moot:read', 'moot:events']);
  const src = seed.ingest_sources[0];
  assert.deepEqual([src.kind, src.agent_id, src.config.format, src.config.default_to], ['email', 'dot', 'json_hmac', ['casey']]);
  assert.deepEqual(credentialSpecs(seed).map((s) => s.agentId), ['casey', 'grok', 'duet', 'dot']);
});

test('token discovery and redaction', () => {
  const out = JSON.stringify({ agents: [{ id: 'casey', credential: { token: tok('a') } }], issued: { grok: tok('b') }, again: tok('a') });
  assert.deepEqual(findTokens(out), [tok('a'), tok('b')]);
  const red = redact(`${out} whsec_${'A'.repeat(40)}`);
  assert.ok(!red.includes(tok('a')) && !red.includes('A'.repeat(40)));
  assert.match(red, /moot_sk_axxx…\[redacted\]/);
});

test('env: secrets resolve, and a missing one names the variable', () => {
  assert.equal(resolveSecret('env:X', { X: 'v' }), 'v');
  assert.equal(resolveSecret('inline', {}), 'inline');
  assert.throws(() => resolveSecret('env:NOPE', {}), /NOPE is not set/);
});

test('buildState wires tokens, wake secrets and the email ingest endpoint per agent', () => {
  const env = { GROK_WAKE_SECRET: 'whsec_x', DOT_EMAIL_HMAC: 'h' };
  const state = buildState({ seed, tokens: { grok: tok('g'), dot: tok('d') }, sources: [{ id: 'ing_1', kind: 'email', agent_id: 'dot', endpoint_path: '/ingest/email/ing_1' }], env, mootUrl: 'http://m' });
  assert.equal(state.agents.grok.wake_secret, 'whsec_x');
  assert.deepEqual(state.agents.dot.email, { source_id: 'ing_1', endpoint_path: '/ingest/email/ing_1', format: 'json_hmac', hmac_secret: 'h', from: 'dot@example.com', moot_address: 'moot@example.com' });
  assert.equal(state.agents.casey.token, undefined);
  assert.throws(() => buildState({ seed, tokens: {}, sources: [], env, mootUrl: 'http://m' }), /ingest source email for dot/);
});

test('runSeed: applies with the CLI, keeps valid tokens, re-issues lost ones, writes the state file', async () => {
  const live = { casey: tok('casey'), grok: tok('grok'), duet: tok('duet-lost'), dot: tok('dot') };
  const moot = await startMockMoot({
    agents: {
      casey: { token: live.casey, label: 'cli', kind: 'human', wake: { type: 'poll' } },
      grok: { token: live.grok, label: 'routine', wake: { type: 'webhook' } },
      duet: { token: live.duet, label: 'connector', wake: { type: 'poll' } },
      dot: { token: live.dot, label: 'events', canWrite: false, scopes: ['moot:read', 'moot:events'], wake: { type: 'events' } }
    },
    ingest: [{ id: 'ing_SEED', kind: 'email', agentId: 'dot', secret: 's' }]
  });
  const dir = mkdtempSync(join(tmpdir(), 'moot-seed-'));
  try {
    // A fake `moot` CLI: rejects the global --json spelling (usage error, exit 1), then prints an apply
    // result with two fresh tokens and one that Moot does not know.
    const cli = join(dir, 'moot');
    const argsLog = join(dir, 'args.log');
    writeFileSync(
      cli,
      `#!/bin/sh
echo "$@" >> ${JSON.stringify(argsLog)}
if [ "$1" = "--json" ]; then echo "error: unknown option '--json'" >&2; exit 1; fi
cat <<'OUT'
{"agents":[{"id":"casey","action":"created","credential":{"token":"${live.casey}"}},{"id":"grok","action":"created","issued_token":"${live.grok}"},{"id":"ghost","token":"${tok('unknown')}"}]}
OUT
`
    );
    chmodSync(cli, 0o755);
    const statePath = join(dir, 'state', 'demo.json');
    // An earlier run saved dot's token (still valid) and a duet token Moot no longer accepts.
    mkdirSync(join(dir, 'state'));
    writeFileSync(statePath, JSON.stringify({ agents: { dot: { token: live.dot }, duet: { token: tok('stale') } } }));

    const env = { ...process.env, GROK_WAKE_SECRET: generateWebhookSecret(), DOT_EMAIL_HMAC: 'relay-key' };
    const state = await runSeed({ mootUrl: moot.url, adminToken: moot.adminToken, seedFile, statePath, cli, env, readyTimeoutMs: 5000 });

    const calls = readFileSync(argsLog, 'utf8').trim().split('\n');
    assert.deepEqual(calls, [`--json admin apply -f ${seedFile}`, `admin apply -f ${seedFile} --json`]);
    assert.equal(state.agents.casey.token, live.casey);
    assert.equal(state.agents.grok.token, live.grok);
    assert.equal(state.agents.dot.token, live.dot);
    assert.match(state.agents.duet.token, /^moot_sk_/);
    assert.notEqual(state.agents.duet.token, live.duet);
    assert.ok(moot.credentials.find((c) => c.token === live.duet).revoked_at, 'the lost duet credential was revoked');
    assert.equal(moot.credentials.find((c) => c.token === state.agents.duet.token).label, 'connector');
    assert.equal(state.agents.grok.wake_secret, env.GROK_WAKE_SECRET);
    assert.equal(state.agents.dot.email.endpoint_path, '/ingest/email/ing_SEED');
    assert.equal(state.agents.dot.email.hmac_secret, 'relay-key');
    const onDisk = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.deepEqual(onDisk.agents, state.agents);
    assert.equal(statSync(statePath).mode & 0o777, 0o600);
    if (process.getuid?.() === 0) assert.equal(statSync(statePath).uid, 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await moot.close();
  }
});
