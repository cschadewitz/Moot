#!/usr/bin/env node
// One-shot seed job for the local demo. Runs in the moot image (it needs the `moot` CLI); see the
// `seed` service in deploy/docker-compose.yml.
//
//   1. Wait for Moot (GET /readyz) and check the admin API answers.
//   2. Fill in demo secrets the seed file references as env:NAME but the environment leaves empty
//      (GROK_WAKE_SECRET, DOT_EMAIL_HMAC): reuse the ones the previous run saved, else generate them.
//      Then run `moot admin apply -f /seed/moot.seed.json`: the documented, idempotent bootstrap
//      (contracts/config.md "Seed file"). Its output holds newly issued tokens, shown once.
//   3. Collect the tokens: new ones from that output plus the ones an earlier run saved. Each is checked
//      with GET /v1/me, which also says whose it is. A missing or dead token is re-issued through
//      POST /admin/v1/agents/:id/credentials (after revoking the old credential with the same label).
//   4. Look up the email ingest source of each seed `ingest_sources` entry (GET /admin/v1/ingest-sources)
//      and set its secret again (PATCH), so it always matches what the state file holds.
//   5. Write the demo state file (default /state/demo.json, mode 0600, owner uid 1000 = the `node` user
//      the fake agents and the CLI run as). It stands in for "the owner pastes each agent's token and
//      secrets into that agent's settings". Tokens are never printed.
//
// Env: MOOT_URL, MOOT_ADMIN_TOKEN, MOOT_SEED_FILE (/seed/moot.seed.json), MOOT_DEMO_STATE (/state/demo.json),
//      MOOT_CLI (moot), MOOT_DEMO_STATE_UID / _GID (1000), and optionally every env:NAME the seed file
//      references (empty or unset = reuse or generate, see step 2).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createLogger, isMain } from './agents/http-util.mjs';

const log = createLogger('seed');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOKEN_RE = /moot_sk_[A-Za-z0-9_-]{20,}/g;
const SECRET_RE = /whsec_[A-Za-z0-9+/=]{20,}/g;

/** Every static token in a blob of CLI output, de-duplicated, in order of appearance. */
export function findTokens(text) {
  return [...new Set(String(text ?? '').match(TOKEN_RE) ?? [])];
}

/** Output safe to print: tokens and webhook secrets replaced. */
export function redact(text) {
  return String(text ?? '')
    .replace(TOKEN_RE, (t) => `${t.slice(0, 12)}…[redacted]`)
    .replace(SECRET_RE, 'whsec_…[redacted]');
}

/** "env:NAME" -> env[NAME]; anything else is returned as is. */
export function resolveSecret(value, env = process.env) {
  if (typeof value !== 'string' || !value.startsWith('env:')) return value ?? null;
  const name = value.slice(4);
  const v = env[name];
  if (v === undefined || v === '') throw new Error(`the seed file references ${value} but ${name} is not set (see deploy/.env.example)`);
  return v;
}

/**
 * Returns a copy of env in which every env:NAME secret the seed file references has a value:
 * the environment's own, else the value an earlier run saved in the state file, else a new one
 * (a whsec_ secret for webhook wakes, 32 random bytes base64url for ingest sources).
 * `generated` lists the names that were not given, for logging.
 */
export function ensureDemoSecrets(seed, env, previous) {
  const out = { ...env };
  const generated = [];
  const fill = (ref, saved, make) => {
    if (typeof ref !== 'string' || !ref.startsWith('env:')) return;
    const name = ref.slice(4);
    if (out[name]) return;
    out[name] = saved || make();
    generated.push({ name, reused: Boolean(saved) });
  };
  for (const a of seed.agents ?? []) {
    fill(a.wake?.secret, previous?.agents?.[a.id]?.wake_secret, () =>
      a.wake?.type === 'webhook' ? `whsec_${randomBytes(32).toString('base64')}` : randomBytes(32).toString('base64url')
    );
  }
  for (const src of seed.ingest_sources ?? []) {
    fill(src.secret, previous?.agents?.[src.agent_id]?.[src.kind]?.hmac_secret, () => randomBytes(32).toString('base64url'));
  }
  return { env: out, generated };
}

/** Agents in the seed file that should hold a credential, with label and scopes. */
export function credentialSpecs(seed) {
  const out = [];
  for (const a of seed.agents ?? []) {
    const c = a.credential;
    const wanted = (c && (c.issue === true || c.issue_credential === true)) || a.issue_credential === true;
    if (wanted) out.push({ agentId: a.id, label: c?.label ?? null, scopes: Array.isArray(c?.scopes) ? c.scopes : undefined });
  }
  return out;
}

/** Build the state file contents from verified tokens, the seed file and the ingest source list. */
export function buildState({ seed, tokens, sources, env = process.env, mootUrl }) {
  const agents = {};
  for (const a of seed.agents ?? []) {
    const entry = {};
    if (tokens[a.id]) entry.token = tokens[a.id];
    if (a.wake?.secret) entry.wake_secret = resolveSecret(a.wake.secret, env);
    if (a.wake?.type) entry.wake_type = a.wake.type;
    agents[a.id] = entry;
  }
  for (const s of seed.ingest_sources ?? []) {
    const found = sources.find((x) => x.kind === s.kind && x.agent_id === s.agent_id);
    if (!found) throw new Error(`ingest source ${s.kind} for ${s.agent_id} is not in GET /admin/v1/ingest-sources after apply`);
    const target = (agents[s.agent_id] ??= {});
    const info = {
      source_id: found.id,
      endpoint_path: found.endpoint_path ?? `/ingest/${s.kind}/${found.id}`,
      format: s.config?.format ?? null,
      hmac_secret: s.secret ? resolveSecret(s.secret, env) : null
    };
    if (s.kind === 'email') Object.assign(info, { from: s.config?.allowed_from ?? null, moot_address: s.config?.moot_address ?? null });
    target[s.kind] = info;
  }
  return { version: 1, written_at: new Date().toISOString(), moot_url: mootUrl, agents };
}

function api(mootUrl, adminToken) {
  return async function call(method, path, { token = adminToken, body } = {}) {
    const res = await fetch(mootUrl.replace(/\/+$/, '') + path, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    return { status: res.status, body: json };
  };
}

async function waitForReady(mootUrl, timeoutMs = 180000) {
  const started = Date.now();
  let lastLog = 0;
  for (;;) {
    try {
      const res = await fetch(`${mootUrl}/readyz`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - started > timeoutMs) throw new Error(`Moot at ${mootUrl} is not ready after ${timeoutMs / 1000} s`);
    if (Date.now() - lastLog > 10000) {
      log.info('waiting for Moot /readyz', { url: mootUrl });
      lastLog = Date.now();
    }
    await sleep(2000);
  }
}

function runCli(cli, args, env, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(cli, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * `moot admin apply -f <file>`, asking for JSON output. The global --json flag is tried first;
 * exit code 1 (usage error, nothing was sent) falls back to the other spellings.
 * Exit code 3 (network error) is retried.
 */
async function applySeed(cli, seedFile, env) {
  const variants = [
    ['--json', 'admin', 'apply', '-f', seedFile],
    ['admin', 'apply', '-f', seedFile, '--json'],
    ['admin', 'apply', '-f', seedFile]
  ];
  for (const args of variants) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      log.info(`$ ${cli} ${args.join(' ')}`);
      const r = await runCli(cli, args, env);
      if (r.code === 0) return r;
      const out = redact(`${r.stdout}\n${r.stderr}`).trim();
      if (r.code === 3 && attempt < 5) {
        log.warn('network error from the CLI, retrying in 3 s', { output: out.slice(0, 300) });
        await sleep(3000);
        continue;
      }
      if (r.code === 1) {
        log.warn('CLI usage error, trying the next spelling', { output: out.slice(0, 300) });
        break;
      }
      throw new Error(`moot admin apply failed (exit ${r.code}): ${out}`);
    }
  }
  throw new Error('moot admin apply: every spelling was rejected as a usage error (is packages/cli built into the image?)');
}

function readPreviousState(path) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  } catch (err) {
    log.warn('ignoring an unreadable state file', { path, error: String(err) });
    return null;
  }
}

function writeState(path, state, uid, gid) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    chownSync(tmp, uid, gid);
    // The directory too, so later non-root readers can traverse it.
    try {
      chmodSync(dirname(path), 0o755);
    } catch {
      // read-only parent is fine
    }
  }
  renameSync(tmp, path);
}

/** The whole seed job. Returns the state that was written. */
export async function runSeed({ mootUrl, adminToken, seedFile, statePath, cli = 'moot', uid = 1000, gid = 1000, env = process.env, readyTimeoutMs = 180000 }) {
  mootUrl = String(mootUrl).replace(/\/+$/, '');
  if (!adminToken) throw new Error('MOOT_ADMIN_TOKEN is not set');
  const seed = JSON.parse(readFileSync(seedFile, 'utf8'));
  const call = api(mootUrl, adminToken);

  const previous = readPreviousState(statePath);
  const secrets = ensureDemoSecrets(seed, env, previous);
  env = secrets.env;
  for (const g of secrets.generated) log.info(g.reused ? 'reusing the demo secret saved by the previous run' : 'generated a demo secret (saved in the state file)', { name: g.name });

  await waitForReady(mootUrl, readyTimeoutMs);
  const probe = await call('GET', '/admin/v1/agents');
  if (probe.status === 404) throw new Error('the admin API answers 404: MOOT_ADMIN_TOKEN is not set on moot-api');
  if (probe.status === 401) throw new Error('the admin API rejected MOOT_ADMIN_TOKEN: the seed job and moot-api disagree (check deploy/.env)');
  if (probe.status !== 200) throw new Error(`GET /admin/v1/agents answered HTTP ${probe.status}`);
  log.info('Moot is ready', { url: mootUrl });

  // 2. apply
  const applied = await applySeed(cli, seedFile, { ...env, MOOT_URL: mootUrl, MOOT_ADMIN_TOKEN: adminToken });
  const printable = redact(applied.stdout).trim();
  if (printable) process.stdout.write(`${printable}\n`);

  // 3. tokens: new ones from the apply output, then the ones saved earlier
  const candidates = [...findTokens(applied.stdout), ...Object.values(previous?.agents ?? {}).map((a) => a?.token).filter(Boolean)];
  const tokens = {};
  for (const token of candidates) {
    const me = await call('GET', '/v1/me', { token });
    const agentId = me.status === 200 ? me.body?.agent_id : null;
    if (agentId && !tokens[agentId]) tokens[agentId] = token;
  }
  for (const spec of credentialSpecs(seed)) {
    if (tokens[spec.agentId]) {
      log.info('token ok', { agent: spec.agentId, prefix: `${tokens[spec.agentId].slice(0, 12)}…` });
      continue;
    }
    log.warn('no valid saved token for this agent: re-issuing', { agent: spec.agentId, label: spec.label });
    const list = await call('GET', `/admin/v1/credentials?agent_id=${encodeURIComponent(spec.agentId)}`);
    for (const c of list.body?.credentials ?? []) {
      if (!c.revoked_at && (c.label ?? null) === spec.label) {
        const del = await call('DELETE', `/admin/v1/credentials/${encodeURIComponent(c.id)}`);
        log.info('revoked the lost credential', { agent: spec.agentId, id: c.id, status: del.status });
      }
    }
    const issued = await call('POST', `/admin/v1/agents/${encodeURIComponent(spec.agentId)}/credentials`, {
      body: { label: spec.label, ...(spec.scopes ? { scopes: spec.scopes } : {}) }
    });
    if (issued.status !== 201 && issued.status !== 200) throw new Error(`issuing a credential for ${spec.agentId} failed: HTTP ${issued.status} ${JSON.stringify(issued.body)}`);
    tokens[spec.agentId] = issued.body.token;
    log.info('token issued', { agent: spec.agentId, prefix: `${issued.body.token.slice(0, 12)}…`, scopes: (issued.body.scopes ?? []).join(',') });
  }

  // 4. ingest sources. The secret is set again so it matches the state file even when the source
  //    already existed with another secret (e.g. the demo-state volume was removed, the database kept).
  const sources = await call('GET', '/admin/v1/ingest-sources');
  if (sources.status !== 200) throw new Error(`GET /admin/v1/ingest-sources answered HTTP ${sources.status}`);
  for (const src of seed.ingest_sources ?? []) {
    const found = (sources.body?.sources ?? []).find((x) => x.kind === src.kind && x.agent_id === src.agent_id);
    if (!found || !src.secret) continue;
    const patched = await call('PATCH', `/admin/v1/ingest-sources/${encodeURIComponent(found.id)}`, { body: { secret: resolveSecret(src.secret, env) } });
    if (patched.status !== 200) log.warn('could not re-set the ingest source secret', { id: found.id, status: patched.status });
  }

  // 5. state file
  const state = buildState({ seed, tokens, sources: sources.body?.sources ?? [], env, mootUrl });
  writeState(statePath, state, uid, gid);
  for (const [id, a] of Object.entries(state.agents)) {
    log.info('agent ready', {
      agent: id,
      token: a.token ? `${a.token.slice(0, 12)}…` : 'none',
      wake: a.wake_type,
      wake_secret: a.wake_secret ? 'set' : undefined,
      email_ingest: a.email?.endpoint_path
    });
  }
  log.info('wrote the demo state file', { path: statePath });
  return state;
}

async function main() {
  await runSeed({
    mootUrl: process.env.MOOT_URL ?? 'http://moot-api:8080',
    adminToken: process.env.MOOT_ADMIN_TOKEN,
    seedFile: process.env.MOOT_SEED_FILE ?? '/seed/moot.seed.json',
    statePath: process.env.MOOT_DEMO_STATE ?? '/state/demo.json',
    cli: process.env.MOOT_CLI ?? 'moot',
    uid: Number(process.env.MOOT_DEMO_STATE_UID ?? 1000),
    gid: Number(process.env.MOOT_DEMO_STATE_GID ?? 1000)
  });
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    log.error(redact(err?.message ?? String(err)));
    process.exit(1);
  });
}
