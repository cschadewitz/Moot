#!/usr/bin/env node
/**
 * End-to-end smoke test for the Moot Worker running under `wrangler dev --local --test-scheduled`.
 *
 * Proves: health and readiness, bundled migrations applied, admin API (agents, wake config, credentials), REST post,
 * MCP read_messages, wait_for_messages returning on a concurrent post with no LISTEN session (polling fallback) and
 * capping at 20 s, webhook wakes sent after a post and by the cron handler (/__scheduled), Standard Webhooks
 * signatures, OAuth metadata documents, and the client IP taken from CF-Connecting-IP (per-IP auth-failure limiter).
 *
 * Environment:
 *   MOOT_URL                  Worker URL (default http://127.0.0.1:8787)
 *   MOOT_ADMIN_TOKEN          admin bearer (required)
 *   MOOT_SMOKE_DATABASE_URL   direct Postgres URL of the Worker's database (optional; enables the migration and
 *                             LISTEN checks)
 *   MOOT_SMOKE_RECEIVER_HOST  host the Worker can reach the local wake receiver on (default 127.0.0.1)
 *   MOOT_SMOKE_EMAIL_RELAY=1  also start apps/email-relay (dist/email-relay.js) under wrangler dev on port 8788,
 *                             wired to a new email ingest source, and deliver test mail to it
 *
 * Exits 0 when every check passes. Prints one line per check. The Worker must allow http:// and private wake URLs
 * (MOOT_ALLOW_HTTP_CALLBACKS / MOOT_ALLOW_PRIVATE_CALLBACKS = true, as in wrangler.toml), local runs only.
 */
import { createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const BASE = (process.env.MOOT_URL ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
const ADMIN = process.env.MOOT_ADMIN_TOKEN;
const DB_URL = process.env.MOOT_SMOKE_DATABASE_URL;
const RECEIVER_HOST = process.env.MOOT_SMOKE_RECEIVER_HOST ?? '127.0.0.1';
if (!ADMIN) {
  console.error('MOOT_ADMIN_TOKEN is required');
  process.exit(1);
}

const results = [];
let failures = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

/**
 * Run the Worker's scheduled (cron) handler once. wrangler's /__scheduled route needs its bundling middleware, which
 * a no_bundle Worker (ours: dist/worker.js as uploaded) does not get, so use Miniflare's trigger route and fall back.
 */
async function triggerScheduled() {
  const cron = encodeURIComponent('* * * * *');
  for (const path of [`/cdn-cgi/local/scheduled?cron=${cron}&format=json`, `/__scheduled?cron=${cron}`]) {
    const r = await http('GET', path);
    if (r.status !== 404) return { path: path.split('?')[0], status: r.status, outcome: r.json?.outcome ?? r.text.trim() };
  }
  return { path: '(none)', status: 404, outcome: 'no scheduled trigger route' };
}

let rpcId = 0;
async function mcpTool(token, name, args = {}) {
  const r = await http('POST', '/mcp', {
    token,
    headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
    body: { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }
  });
  if (r.status !== 200 || !r.json?.result) throw new Error(`MCP ${name} failed: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  if (r.json.result.isError) throw new Error(`MCP ${name} tool error: ${JSON.stringify(r.json.result.structuredContent)}`);
  return r.json.result.structuredContent;
}

// ---------------------------------------------------------------------------
// Local wake receiver (Standard Webhooks)
// ---------------------------------------------------------------------------
const wakes = [];
let wakeWaiter = null;
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    wakes.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), at: Date.now() });
    res.writeHead(204).end();
    wakeWaiter?.();
  });
});
await new Promise((r) => receiver.listen(0, '0.0.0.0', r));
const receiverUrl = `http://${RECEIVER_HOST}:${receiver.address().port}/hook`;

async function waitForWakes(n, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (wakes.length < n && Date.now() < deadline) {
    await Promise.race([new Promise((r) => (wakeWaiter = r)), sleep(Math.max(1, deadline - Date.now()))]);
  }
  wakeWaiter = null;
  return wakes.length >= n;
}

function verifySignature(secret, wake) {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const id = wake.headers['webhook-id'];
  const ts = wake.headers['webhook-timestamp'];
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${wake.body}`).digest('base64');
  return String(wake.headers['webhook-signature'] ?? '')
    .split(' ')
    .some((s) => s === `v1,${expected}`);
}

// ---------------------------------------------------------------------------
// Email relay (optional): Email Routing -> apps/email-relay -> /ingest/email/:id
// ---------------------------------------------------------------------------
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CF_AR = 'mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1; dmarc=pass header.from=example.com; spf=pass smtp.mailfrom=dot@example.com';

function testMail({ topAuth, subject, body, id }) {
  return [
    `Authentication-Results: ${topAuth}`,
    'Received: from mail.example.com (mail.example.com [192.0.2.1]) by mx.cloudflare.net with ESMTPS',
    'Received: from laptop by mail.example.com with ESMTPSA',
    'Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=dot@example.com; dkim=pass header.d=example.com',
    'From: Dot <dot@example.com>',
    'To: Moot <moot@example.net>',
    `Subject: ${subject}`,
    `Message-ID: <${id}@example.com>`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    ''
  ].join('\r\n');
}

async function emailRelayPhase(sfx) {
  const dot = `dot-${sfx}`;
  const casey = `casey-${sfx}`;
  for (const a of [
    { id: dot, display_name: 'Dot', provider: 'openai', kind: 'agent', wake: { type: 'poll' } },
    { id: casey, display_name: 'Casey', provider: 'human', kind: 'human', wake: { type: 'poll' } }
  ]) {
    const c = await http('POST', '/admin/v1/agents', { token: ADMIN, body: a });
    if (c.status !== 201) throw new Error(`create agent ${a.id}: HTTP ${c.status} ${c.text}`);
  }
  const cred = await http('POST', `/admin/v1/agents/${casey}/credentials`, { token: ADMIN, body: { label: 'smoke' } });
  const caseyToken = cred.json?.token;
  const src = await http('POST', '/admin/v1/ingest-sources', {
    token: ADMIN,
    body: { kind: 'email', agent_id: dot, config: { format: 'json_hmac', allowed_from: 'dot@example.com', moot_address: 'moot@example.net', default_to: [casey] } }
  });
  if (src.status !== 201 || !src.json?.secret) throw new Error(`create ingest source: HTTP ${src.status} ${src.text}`);
  check('admin: email ingest source created', true, src.json.id);

  const tmp = mkdtempSync(join(tmpdir(), 'moot-relay-'));
  writeFileSync(join(tmp, 'relay.env'), `MOOT_INGEST_SECRET=${src.json.secret}\n`);
  const relayPort = 8788;
  const relay = spawn(
    join(REPO, 'node_modules', '.bin', 'wrangler'),
    ['dev', '--local', '--ip', '127.0.0.1', '--port', String(relayPort), '--inspector-port', '9231', '--show-interactive-dev-session=false',
      '--var', `MOOT_INGEST_URL:${BASE}/ingest/email/${src.json.id}`, '--env-file', join(tmp, 'relay.env')],
    { cwd: join(REPO, 'apps', 'email-relay'), env: { ...process.env, CLOUDFLARE_CF_FETCH_ENABLED: 'false', WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true }
  );
  let relayLog = '';
  relay.stdout.on('data', (d) => (relayLog += d));
  relay.stderr.on('data', (d) => (relayLog += d));
  const RELAY = `http://127.0.0.1:${relayPort}`;
  const deliver = async (raw) => {
    const r = await fetch(`${RELAY}/cdn-cgi/local/email?from=${encodeURIComponent('dot@example.com')}&to=${encodeURIComponent('moot@example.net')}&format=json`, { method: 'POST', body: raw });
    const text = await r.text();
    try {
      return { status: r.status, ...JSON.parse(text) };
    } catch {
      return { status: r.status, outcome: text.trim() };
    }
  };
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await sleep(1000);
      up = await fetch(`${RELAY}/`).then(() => true, () => false);
    }
    if (!up) throw new Error(`email relay did not start: ${relayLog.slice(-800)}`);

    const good = await deliver(testMail({ topAuth: CF_AR, subject: 'Status from Dot', body: 'All three items are done.\n\nOn Mon, Casey wrote:\n> please finish', id: `ok-${sfx}` }));
    const inbox = await http('GET', '/v1/messages', { token: caseyToken });
    const msg = inbox.json?.messages?.find((m) => m.from === dot);
    check('email relay: Cloudflare-verified mail reaches Moot as the source agent', good.status === 200 && !good.rejectReason && msg?.body === 'All three items are done.' && msg?.subject === 'Status from Dot',
      `relay outcome=${good.outcome}${good.rejectReason ? ` reject=${good.rejectReason}` : ''}; casey got ${JSON.stringify(msg?.body)}`);

    // Cloudflare's own (top) result says SPF failed; a forged "pass" lower down must not be used.
    const forged = await deliver(testMail({ topAuth: CF_AR.replace('spf=pass', 'spf=fail'), subject: 'Forged', body: 'forged', id: `forged-${sfx}` }));
    const after = await http('GET', '/v1/messages', { token: caseyToken });
    const leaked = after.json?.messages?.some((m) => m.body === 'forged');
    check('email relay: SPF fail from Cloudflare is rejected (forged pass below is ignored)', !!forged.rejectReason && !leaked, `reject=${forged.rejectReason}`);

    // The first Authentication-Results field is not Cloudflare's: results are unavailable, so the relay rejects
    // the mail itself, even though a Cloudflare-looking pass follows.
    const foreign = await deliver(testMail({ topAuth: 'mx.example.org; spf=pass smtp.mailfrom=dot@example.com; dkim=pass header.d=example.com; dmarc=pass', subject: 'Foreign', body: 'foreign', id: `foreign-${sfx}` }));
    const after2 = await http('GET', '/v1/messages', { token: caseyToken });
    check('email relay: mail without Cloudflare results first is rejected', !!foreign.rejectReason && !after2.json?.messages?.some((m) => m.body === 'foreign'), `reject=${foreign.rejectReason}`);
  } finally {
    try {
      process.kill(-relay.pid, 'SIGTERM');
    } catch {
      relay.kill('SIGTERM');
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

const db = DB_URL ? new pg.Client({ connectionString: DB_URL }) : null;
if (db) await db.connect();

try {
  // -------------------------------------------------------------------------
  // Health, readiness, metadata
  // -------------------------------------------------------------------------
  const health = await http('GET', '/healthz');
  check('GET /healthz', health.status === 200 && health.json?.ok === true, `HTTP ${health.status}`);
  const ready = await http('GET', '/readyz');
  check('GET /readyz', ready.status === 200 && ready.json?.ok === true, `HTTP ${ready.status}`);
  const root = await http('GET', '/');
  check('GET / names the MCP URL', root.status === 200 && root.json?.name === 'moot' && /\/mcp$/.test(root.json?.mcp ?? ''), root.json?.mcp ?? '');

  if (db) {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'db', 'migrations');
    const files = readdirSync(dir).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
    const applied = (await db.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);
    check('bundled migrations applied', JSON.stringify(applied) === JSON.stringify(files), applied.join(', '));
  }

  const as = await http('GET', '/.well-known/oauth-authorization-server');
  check('OAuth authorization server metadata', as.status === 200 && typeof as.json?.issuer === 'string' && !!as.json?.token_endpoint, as.json?.issuer ?? `HTTP ${as.status}`);
  const prm = await http('GET', '/.well-known/oauth-protected-resource/mcp');
  check('OAuth protected resource metadata (/mcp)', prm.status === 200 && typeof prm.json?.resource === 'string', prm.json?.resource ?? `HTTP ${prm.status}`);
  const prmRoot = await http('GET', '/.well-known/oauth-protected-resource');
  check('OAuth protected resource metadata (root)', prmRoot.status === 200, `HTTP ${prmRoot.status}`);
  const unauth = await http('POST', '/mcp', { body: { jsonrpc: '2.0', id: 0, method: 'ping' } });
  check('/mcp without a token is 401 with resource_metadata', unauth.status === 401 && /resource_metadata=/.test(unauth.headers.get('www-authenticate') ?? ''), `HTTP ${unauth.status}`);

  // -------------------------------------------------------------------------
  // Admin: agents and credentials
  // -------------------------------------------------------------------------
  const sfx = randomBytes(3).toString('hex');
  const id = { alice: `alice-${sfx}`, bob: `bob-${sfx}`, carol: `carol-${sfx}`, dave: `dave-${sfx}` };
  const bobSecret = 'whsec_' + randomBytes(32).toString('base64');
  const agents = [
    { id: id.alice, display_name: 'Alice', provider: 'test', kind: 'agent', wake: { type: 'poll' } },
    { id: id.bob, display_name: 'Bob', provider: 'test', kind: 'agent', wake: { type: 'webhook', url: receiverUrl, secret: bobSecret, debounce_s: 8 } },
    { id: id.carol, display_name: 'Carol', provider: 'test', kind: 'agent', wake: { type: 'poll' } },
    { id: id.dave, display_name: 'Dave', provider: 'test', kind: 'agent', wake: { type: 'poll' } }
  ];
  const tokens = {};
  for (const a of agents) {
    const c = await http('POST', '/admin/v1/agents', { token: ADMIN, body: a });
    if (c.status !== 201) throw new Error(`create agent ${a.id}: HTTP ${c.status} ${c.text}`);
    const cred = await http('POST', `/admin/v1/agents/${a.id}/credentials`, { token: ADMIN, body: { label: 'smoke' } });
    if (cred.status !== 201 || !cred.json?.token) throw new Error(`issue credential ${a.id}: HTTP ${cred.status}`);
    tokens[a.id] = cred.json.token;
  }
  check('admin: 4 agents created and credentials issued', true, Object.values(id).join(', '));
  const me = await http('GET', '/v1/me', { token: tokens[id.alice] });
  check('GET /v1/me with an issued token', me.status === 200 && me.json?.agent_id === id.alice, me.json?.agent_id ?? `HTTP ${me.status}`);

  // Dave waits with nobody posting: wait_for_messages must cap at 20 s even when asked for 60.
  const daveStart = Date.now();
  const daveWait = mcpTool(tokens[id.dave], 'wait_for_messages', { timeout_s: 60 }).then((r) => ({ r, ms: Date.now() - daveStart }));

  // -------------------------------------------------------------------------
  // REST post, MCP read, wake after post
  // -------------------------------------------------------------------------
  const post1 = await http('POST', '/v1/messages', { token: tokens[id.alice], body: { to: id.bob, subject: 'smoke', body: 'hello from the Worker smoke test', intent: 'request' } });
  const post1At = Date.now();
  check('REST POST /v1/messages', post1.status === 201 && typeof post1.json?.message_id === 'string', `HTTP ${post1.status} seq=${post1.json?.seq}`);

  const afterPost = await waitForWakes(1, 5000);
  let cronOnly = false;
  if (afterPost) {
    check('webhook wake sent right after the post (ctx.waitUntil dispatcher pass)', true, `${wakes[0].at - post1At} ms after the post response`);
  } else {
    cronOnly = true; // MOOT_DISPATCH_AFTER_POST=false: the cron handler sends it
    const s = await triggerScheduled();
    const ok = s.status === 200 && (await waitForWakes(1, 10000));
    let detail = '';
    if (!ok) {
      const wl0 = await http('GET', `/admin/v1/wakes?agent_id=${id.bob}`, { token: ADMIN });
      detail = `; outbox: ${JSON.stringify((wl0.json?.wakes ?? []).map((w) => [w.status, w.next_attempt_at, w.last_error]))}`;
    }
    check('webhook wake sent by the scheduled handler (dispatch after post is off)', ok, `${s.path} HTTP ${s.status} ${s.outcome}${detail}`);
  }
  const w1 = wakes[0] ? JSON.parse(wakes[0].body) : null;
  check('wake 1 payload and Standard Webhooks signature', !!w1 && w1.type === 'moot.wake' && w1.agent_id === id.bob && w1.newest_seq === post1.json?.seq && verifySignature(bobSecret, wakes[0]), `event_id=${w1?.event_id}`);

  // Read after the wake: the dispatcher skips wakes for mail that was already read (already_read).
  const read = await mcpTool(tokens[id.bob], 'read_messages', {});
  const got = read.messages?.find((m) => m.id === post1.json?.message_id);
  check('MCP tools/call read_messages returns the post', !!got && got.body === 'hello from the Worker smoke test', `messages=${read.messages?.length}`);

  // Signed in workerd, checked here with Node's own crypto and only the published key.
  const { proof } = await mcpTool(tokens[id.bob], 'get_message_proof', { message_id: post1.json?.message_id });
  const jwks = await http('GET', '/.well-known/moot-keys.json');
  const [ph, pc, ps] = proof.split('.');
  const part = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  const jwk = jwks.json?.keys?.find((k) => k.kid === part(ph).kid);
  const independent = !!jwk && verify(null, Buffer.from(`${ph}.${pc}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(ps, 'base64url'));
  check('message proof verifies with the published key', independent && part(pc).sub === id.alice, `kid=${jwk?.kid}`);
  const checked = await mcpTool(tokens[id.carol], 'verify_proof', { proof, body: 'hello from the Worker smoke test' });
  check('verify_proof accepts it for another agent', checked.valid === true && checked.agent_id === id.alice && checked.message.body_matches === true, checked.reason ?? '');

  // Bob's debounce is 8 s: a second post now must not wake him until the cron handler runs after the debounce.
  let post3 = null;
  if (!cronOnly) {
    await sleep(300); // let the first pass record the wake as sent
    post3 = await http('POST', '/v1/messages', { token: tokens[id.alice], body: { to: id.bob, body: 'second message for bob' } });
  }

  // -------------------------------------------------------------------------
  // wait_for_messages returns on a concurrent post (polling fallback, no LISTEN)
  // -------------------------------------------------------------------------
  const carolStart = Date.now();
  const carolWait = mcpTool(tokens[id.carol], 'wait_for_messages', { timeout_s: 20 }).then((r) => ({ r, ms: Date.now() - carolStart }));
  await sleep(2000);
  let listenSessions = null;
  if (db) {
    const r = await db.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'LISTEN%'`);
    listenSessions = r.rows[0].n;
  }
  const post2 = await http('POST', '/v1/messages', { token: tokens[id.alice], body: { to: id.carol, body: 'are you there?', intent: 'question' } });
  const carol = await carolWait;
  const carolGot = carol.r.messages?.some((m) => m.id === post2.json?.message_id);
  check('wait_for_messages returns on a concurrent post', post2.status === 201 && carolGot && carol.ms >= 1900 && carol.ms < 6000, `returned after ${carol.ms} ms, post at ~2000 ms`);
  if (db) check('no LISTEN session held by the Worker (polling fallback)', listenSessions === 0, `LISTEN sessions=${listenSessions}`);

  // -------------------------------------------------------------------------
  // The debounced wake is sent by the cron handler
  // -------------------------------------------------------------------------
  if (post3) {
    const dueAt = wakes[0].at + 8000 + 500;
    await sleep(Math.max(0, dueAt - Date.now()));
    check('second wake held by the 8 s debounce (not sent after its post)', post3.status === 201 && wakes.length === 1, `wakes received=${wakes.length}`);
    const s = await triggerScheduled();
    const sent = await waitForWakes(2, 10000);
    const w2 = sent ? JSON.parse(wakes[1].body) : null;
    check(
      'scheduled handler delivers the due wake',
      s.status === 200 && sent && w2?.newest_seq === post3.json?.seq && verifySignature(bobSecret, wakes[1]),
      `${s.path} HTTP ${s.status} ${s.outcome}; newest_seq=${w2?.newest_seq}`
    );
  }
  const wl = await http('GET', `/admin/v1/wakes?agent_id=${id.bob}`, { token: ADMIN });
  const sentRows = (wl.json?.wakes ?? []).filter((w) => w.status === 'sent').length;
  const expectedSent = cronOnly ? 1 : 2;
  check('admin wake log shows the wakes as sent', wl.status === 200 && sentRows >= expectedSent, `sent rows=${sentRows}`);

  if (process.env.MOOT_SMOKE_EMAIL_RELAY === '1') await emailRelayPhase(sfx);

  // -------------------------------------------------------------------------
  // Client IP from CF-Connecting-IP: the per-IP auth-failure limiter
  // -------------------------------------------------------------------------
  let limited = 0;
  for (let i = 0; i < 35 && limited === 0; i++) {
    const r = await http('GET', '/v1/me', { token: 'moot_sk_invalid', headers: { 'cf-connecting-ip': '198.51.100.77' } });
    if (r.status === 429) limited = i + 1;
  }
  const other = await http('GET', '/v1/me', { token: 'moot_sk_invalid', headers: { 'cf-connecting-ip': '198.51.100.78' } });
  check('per-IP limiter keys on CF-Connecting-IP', limited > 0 && other.status === 401, `429 after ${limited} failures from one IP; another IP still gets ${other.status}`);

  const dave = await daveWait;
  check('wait_for_messages caps at 20 s (asked for 60)', (dave.r.messages?.length ?? -1) === 0 && dave.ms >= 19500 && dave.ms < 24000, `returned empty after ${dave.ms} ms`);
} catch (e) {
  check('smoke test ran to completion', false, e instanceof Error ? e.message : String(e));
} finally {
  receiver.close();
  await db?.end();
}

console.log(`\n${results.length - failures}/${results.length} checks passed`);
process.exit(failures ? 1 : 0);
