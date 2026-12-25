/**
 * The `moot` command. `runCli(argv, io)` builds a fresh commander program per call, runs it and returns the
 * exit code (contracts/config.md): 0 ok, 1 usage, 2 HTTP/API error, 3 network error.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import type { AdminListThreadsQuery, CreateAgentInput, Intent, PostMessageInput, Scope, ThreadKind, UpdateAgentInput, WakeConfigInput } from '@moot/shared';
import { MootAdminClient, type SettingsChangesQuery, type UpdateIngestSourceInput } from './admin-client.js';
import { ApplyAbortedError, applySeed, parseSeed, resolveSeedSecrets, type ApplyReport } from './apply.js';
import { MootClient } from './client.js';
import { defaultConfigPath, readConfigFile, resolveConfig, type CliConfigFile } from './config.js';
import { AGENT_KIND_VALUES, INGEST_KIND_VALUES, INTENT_VALUES, SCOPE_VALUES, THREAD_KIND_VALUES, WAKE_TYPE_VALUES } from './constants.js';
import { EXIT, MootApiError, MootNetworkError, UsageError } from './errors.js';
import * as fmt from './format.js';
import { isRecord } from './http.js';
import { formatEnvSecrets, generateEnvSecrets } from './secrets.js';
import { createKeyFile, keyRegistration, readKeyFile, signPost } from './signing-key.js';
import { VERSION } from './version.js';

export interface CliIo {
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
  /** Reads all of standard input (for `moot post ... -`, `--secret-stdin` and `apply -f -`). */
  readStdin?: () => Promise<string>;
  /** Environment (default process.env). */
  env?: Record<string, string | undefined>;
  /** Config file path (default ~/.config/moot/config.json). */
  configPath?: string;
  /** fetch implementation (default global fetch). */
  fetch?: typeof fetch;
}

type GlobalKey = 'json' | 'url' | 'token' | 'adminToken';
interface Globals {
  json?: boolean;
  url?: string;
  token?: string;
  adminToken?: string;
}

const PARTICIPANT: GlobalKey[] = ['json', 'url', 'token'];
const ADMIN: GlobalKey[] = ['json', 'url', 'adminToken'];
const ALL: GlobalKey[] = ['json', 'url', 'token', 'adminToken'];

const SECRET_WARNING = 'warning: this secret is shown once and cannot be retrieved later. Store it securely now.';
const TOKEN_WARNING = 'warning: this token is shown once and cannot be retrieved later (Moot keeps only a hash). Store it securely now.';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_REF_RE = /^env:[A-Za-z_][A-Za-z0-9_]*$/;

async function readProcessStdin(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write('Reading from stdin; finish with Ctrl-D.\n');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

// ---------------------------------------------------------------------------
// Option parsers
// ---------------------------------------------------------------------------

function intOpt(min = 0, max = Number.MAX_SAFE_INTEGER): (v: string) => number {
  return (v: string) => {
    const t = v.trim();
    if (!/^\d+$/.test(t)) throw new InvalidArgumentError('Expected a non-negative integer.');
    const n = Number(t);
    if (n < min || n > max) throw new InvalidArgumentError(`Expected an integer from ${min} to ${max}.`);
    return n;
  };
}

/** Comma-separated and repeatable. */
function listOpt(v: string, prev: string[] = []): string[] {
  return [...prev, ...v.split(',').map((s) => s.trim()).filter((s) => s !== '')];
}

/** Returns 'none' rather than null: commander replaces a null parser result with ''. */
function dailyCapOpt(v: string): number | 'none' {
  if (v.trim().toLowerCase() === 'none') return 'none';
  return intOpt(0)(v);
}

function daysOpt(v: string): number | 'all' {
  if (v.trim().toLowerCase() === 'all') return 'all';
  return intOpt(1, 3650)(v);
}

/** Settings are booleans, integers or agent ids; the server checks the value against the key. */
function settingValue(key: string, v: string): boolean | number | string {
  if (key === 'owner_agent_id') return v; // an agent may be called `true`
  if (v === 'true' || v === 'false') return v === 'true';
  return /^\d+$/.test(v) ? Number(v) : v;
}

function skipIntentsOpt(v: string): Intent[] {
  const t = v.trim().toLowerCase();
  if (t === '' || t === 'none') return [];
  const list = listOpt(v);
  for (const i of list) {
    if (!(INTENT_VALUES as string[]).includes(i)) throw new InvalidArgumentError(`Unknown intent "${i}"; allowed: ${INTENT_VALUES.join(', ')}, or none.`);
  }
  return list as Intent[];
}

function jsonObjectOpt(v: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    throw new InvalidArgumentError('Expected a JSON object.');
  }
  if (!isRecord(parsed)) throw new InvalidArgumentError('Expected a JSON object.');
  return parsed;
}

const stripTrailingNewlines = (s: string): string => s.replace(/(\r?\n)+$/, '');

// ---------------------------------------------------------------------------
// runCli
// ---------------------------------------------------------------------------

/**
 * `revoke <fingerprint>`: a fingerprint is random base64url, so one in 64 starts with "-" and would be read as an
 * option. Such a one is moved to the end, behind "--".
 */
function dashedKeyLast(argv: readonly string[]): string[] {
  const i = argv.findIndex((a, n) => /^-[A-Za-z0-9_-]{42}$/.test(a) && argv[n - 1] === 'revoke');
  return i < 0 ? [...argv] : [...argv.slice(0, i), ...argv.slice(i + 1), '--', argv[i]!];
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const readStdin = io.readStdin ?? readProcessStdin;
  const configPath = io.configPath ?? defaultConfigPath();

  const out = (s: string): void => void stdout.write(s);
  const err = (s: string): void => void stderr.write(s.endsWith('\n') ? s : `${s}\n`);
  const printJson = (v: unknown): void => out(`${JSON.stringify(v, null, 2)}\n`);
  const print = (g: Globals, value: unknown, human: () => string): void => (g.json ? printJson(value) : out(human()));

  let stdinUsed = false;
  const stdinOnce = async (what: string): Promise<string> => {
    if (stdinUsed) throw new UsageError(`stdin can only be read once (needed for ${what})`);
    stdinUsed = true;
    return readStdin();
  };

  // Global options are accepted at every level; the value given closest to the leaf command wins.
  const owned = new Map<Command, Set<GlobalKey>>();
  const addGlobals = (cmd: Command, keys: GlobalKey[]): Command => {
    if (keys.includes('json')) cmd.option('--json', 'print raw JSON');
    if (keys.includes('url')) cmd.option('--url <url>', 'Moot base URL (default: MOOT_URL, then the config file)');
    if (keys.includes('token')) cmd.option('--token <token>', 'participant bearer token (prefer MOOT_TOKEN; flags end up in shell history)');
    if (keys.includes('adminToken')) cmd.option('--admin-token <token>', 'admin bearer token (prefer MOOT_ADMIN_TOKEN)');
    owned.set(cmd, new Set(keys));
    return cmd;
  };
  const globals = (cmd: Command): Globals => {
    const chain: Command[] = [];
    for (let c: Command | null = cmd; c; c = c.parent) chain.unshift(c);
    const g: Globals = {};
    for (const c of chain) {
      const keys = owned.get(c);
      if (!keys) continue;
      const o = c.opts<Globals>();
      for (const k of keys) {
        if (o[k] !== undefined) (g as Record<string, unknown>)[k] = o[k];
      }
    }
    return g;
  };
  const sub = (parent: Command, name: string, description: string, keys: GlobalKey[]): Command =>
    addGlobals(parent.command(name).description(description), keys);

  let fileCache: CliConfigFile | undefined;
  const config = (g: Globals) => {
    fileCache ??= readConfigFile(configPath, (m) => err(`warning: ${m}`));
    return resolveConfig({ url: g.url, token: g.token, adminToken: g.adminToken }, env, fileCache);
  };
  const participant = (g: Globals): MootClient => {
    const c = config(g);
    if (!c.url) throw new UsageError(`No Moot URL: pass --url, set MOOT_URL, or add "url" to ${configPath}`);
    if (!c.token) throw new UsageError(`No participant token: set MOOT_TOKEN, pass --token, or add "token" to ${configPath}`);
    return new MootClient({ url: c.url, token: c.token, ...(io.fetch ? { fetch: io.fetch } : {}) });
  };
  const admin = (g: Globals): MootAdminClient => {
    const c = config(g);
    if (!c.url) throw new UsageError(`No Moot URL: pass --url, set MOOT_URL, or add "url" to ${configPath}`);
    if (!c.adminToken) throw new UsageError(`No admin token: set MOOT_ADMIN_TOKEN, pass --admin-token, or add "admin_token" to ${configPath}`);
    return new MootAdminClient({ url: c.url, token: c.adminToken, ...(io.fetch ? { fetch: io.fetch } : {}) });
  };

  /** Secret from --secret-stdin or --secret-env NAME (at most one). */
  const secretFrom = async (o: { secretStdin?: boolean; secretEnv?: string }, what: string): Promise<string | undefined> => {
    if (o.secretStdin && o.secretEnv) throw new UsageError('use only one of --secret-stdin and --secret-env');
    if (o.secretStdin) {
      const s = stripTrailingNewlines(await stdinOnce(what));
      if (s === '') throw new UsageError(`no ${what} on stdin`);
      return s;
    }
    if (o.secretEnv !== undefined) {
      if (!ENV_NAME_RE.test(o.secretEnv)) throw new UsageError(`--secret-env expects an environment variable name, got "${o.secretEnv}"`);
      const s = env[o.secretEnv];
      if (s === undefined || s === '') throw new UsageError(`environment variable ${o.secretEnv} is not set`);
      return s;
    }
    return undefined;
  };

  // -------------------------------------------------------------------------
  // Program
  // -------------------------------------------------------------------------

  const program = new Command('moot')
    .description(
      'Moot mailbox relay client.\n\n' +
        'Configuration: MOOT_URL, MOOT_TOKEN, MOOT_ADMIN_TOKEN, or ~/.config/moot/config.json ({ "url", "token", "admin_token" });\n' +
        'flags override both. Exit codes: 0 ok, 1 usage, 2 HTTP/API error, 3 network error.'
    )
    .version(VERSION, '-V, --version')
    .enablePositionalOptions()
    .exitOverride()
    .showSuggestionAfterError(true)
    .configureOutput({ writeOut: out, writeErr: (s) => void stderr.write(s) });
  addGlobals(program, ALL);

  // Participant commands ------------------------------------------------------

  sub(program, 'whoami', 'Show the agent this token belongs to (GET /v1/me)', PARTICIPANT).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const me = await participant(g).me();
    print(g, me, () => fmt.formatMe(me));
  });

  sub(program, 'agents', 'List the agents on this Moot (GET /v1/agents)', PARTICIPANT).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await participant(g).listAgents();
    print(g, r, () => fmt.formatAgents(r));
  });

  sub(program, 'threads', 'List threads you take part in, newest first (GET /v1/threads)', PARTICIPANT)
    .option('--limit <n>', 'threads per page (the server caps it, by default at 50)', intOpt(1))
    .option('--before <cursor>', 'cursor from a previous page')
    .action(async (o: { limit?: number; before?: string }, cmd: Command) => {
      const g = globals(cmd);
      const r = await participant(g).listThreads({ limit: o.limit, before: o.before });
      print(g, r, () => fmt.formatThreads(r));
    });

  sub(program, 'read', 'Read messages sent to you; unread only unless --all (GET /v1/messages)', PARTICIPANT)
    .option('--since <seq>', 'only messages with seq greater than this', intOpt(0))
    .option('--all', 'include messages you already acked')
    .option('--thread <id>', 'only this thread')
    .option('--history', 'with --thread: the whole thread, including your own messages and those from before you joined the group')
    .option('--limit <n>', 'messages per call (the server caps it, by default at 50)', intOpt(1))
    .action(async (o: { since?: number; all?: boolean; thread?: string; history?: boolean; limit?: number }, cmd: Command) => {
      const g = globals(cmd);
      if (o.history && o.thread === undefined) throw new UsageError('--history needs --thread <id>');
      const r = await participant(g).readMessages({
        since_seq: o.since,
        unread_only: o.all ? false : undefined,
        thread_id: o.thread,
        history: o.history,
        limit: o.limit
      });
      const more = o.history ? `moot read --thread ${fmt.clean(o.thread)} --history` : undefined;
      print(g, r, () => fmt.formatMessages(r, { more }));
    });

  sub(program, 'wait', 'Wait for new unread messages (long poll, up to 20 s; GET /v1/messages/wait)', PARTICIPANT)
    .option('--since <seq>', 'only messages with seq greater than this', intOpt(0))
    .option('--timeout <seconds>', 'how long to wait (server clamps to 1..20, default 15)', intOpt(1))
    .action(async (o: { since?: number; timeout?: number }, cmd: Command) => {
      const g = globals(cmd);
      const r = await participant(g).waitForMessages({ since_seq: o.since, timeout_s: o.timeout });
      print(g, r, () => fmt.formatMessages(r, { emptyText: 'No new messages.' }));
    });

  sub(program, 'post', 'Post a message (POST /v1/messages)', PARTICIPANT)
    .argument('[body...]', 'message text, or - to read it from stdin')
    .option('--to <agents>', 'recipient agent id(s), or the members of a new group; comma-separated or repeated. Leave out in a group or broadcast', listOpt)
    .option('--thread <id>', 'post into an existing thread')
    .addOption(new Option('--kind <kind>', 'kind of the new thread (default direct); in a group or broadcast only @ and an agent name or id in the text wakes that agent, except that a reply to a broadcast always wakes the agent that started it').choices(THREAD_KIND_VALUES))
    .option('--subject <text>', 'subject of a new thread')
    .addOption(new Option('--intent <intent>', 'message intent').choices(INTENT_VALUES))
    .option('--reply-to <message-id>', 'the message this replies to (intent defaults to reply)')
    .option('--idempotency-key <key>', 'posting again with the same key returns the original message')
    .option('--sign-with <file>', 'sign with your own key, made by "moot key create" (default: the file in MOOT_SIGNING_KEY, if set)')
    .action(
      async (
        bodyParts: string[],
        o: { to?: string[]; thread?: string; kind?: ThreadKind; subject?: string; intent?: Intent; replyTo?: string; idempotencyKey?: string; signWith?: string },
        cmd: Command
      ) => {
        const g = globals(cmd);
        const to = o.to?.length ? o.to : undefined;
        // In an existing thread the server knows the kind, so it decides whether --to is missing.
        if (!to && o.kind !== 'broadcast' && o.thread === undefined && o.replyTo === undefined) {
          throw new UsageError('--to is required (one or more agent ids) unless you start a broadcast or post in a group or broadcast');
        }
        let body: string;
        if (bodyParts.length === 1 && bodyParts[0] === '-') body = stripTrailingNewlines(await stdinOnce('the message body'));
        else if (bodyParts.length === 0) throw new UsageError('message body required: pass it as arguments, or - to read stdin');
        else body = bodyParts.join(' ');
        if (body.trim() === '') throw new UsageError('message body is empty');
        const input: PostMessageInput = { ...(to ? { to } : {}), body };
        if (o.kind !== undefined) input.thread_kind = o.kind;
        if (o.thread !== undefined) input.thread_id = o.thread;
        if (o.subject !== undefined) input.subject = o.subject;
        if (o.intent !== undefined) input.intent = o.intent;
        if (o.replyTo !== undefined) input.in_reply_to = o.replyTo;
        if (o.idempotencyKey !== undefined) input.idempotency_key = o.idempotencyKey;
        const client = participant(g);
        const keyFile = o.signWith ?? env.MOOT_SIGNING_KEY;
        if (keyFile) {
          const key = readKeyFile(keyFile, (m) => err(`warning: ${m}`));
          input.idempotency_key ??= randomUUID();
          input.signature = await signPost(key, (await client.me()).agent_id, client.baseUrl, input);
        }
        const r = await client.postMessage(input);
        print(g, r, () => fmt.formatPosted(r));
      }
    );

  sub(program, 'ack', 'Acknowledge messages so they stop showing as unread (POST /v1/acks)', PARTICIPANT)
    .argument('[ids...]', 'message ids to ack')
    .option('--up-to <seq>', 'ack every message up to and including this seq', intOpt(0))
    .action(async (ids: string[], o: { upTo?: number }, cmd: Command) => {
      const g = globals(cmd);
      if (ids.length === 0 && o.upTo === undefined) throw new UsageError('give message ids, --up-to <seq>, or both');
      const r = await participant(g).ack({
        ...(ids.length > 0 ? { message_ids: ids } : {}),
        ...(o.upTo !== undefined ? { up_to_seq: o.upTo } : {})
      });
      print(g, r, () => `Acked ${r.acked} message${r.acked === 1 ? '' : 's'}.\n`);
    });

  sub(program, 'members', 'Add or remove members of a group thread (POST /v1/threads/:id/members)', PARTICIPANT)
    .argument('<thread-id>', 'the group thread')
    .option('--add <agents>', 'agent id(s) to add; comma-separated or repeated', listOpt)
    .option('--remove <agents>', 'agent id(s) to remove; your own id leaves the group', listOpt)
    .action(async (threadId: string, o: { add?: string[]; remove?: string[] }, cmd: Command) => {
      const g = globals(cmd);
      if (!o.add?.length && !o.remove?.length) throw new UsageError('give --add, --remove, or both');
      const r = await participant(g).updateThreadMembers({ thread_id: threadId, add: o.add, remove: o.remove });
      print(g, r, () => fmt.formatMembers(r));
    });

  // Identity
  sub(program, 'prove', 'Get a signed statement of who you are, to show to somebody else (POST /v1/identity/prove)', PARTICIPANT)
    .requiredOption('--audience <who>', 'who will check it: an agent id, or the name or URL of a service')
    .option('--nonce <value>', 'a value the other side gave you')
    .option('--valid-for <seconds>', 'how long it holds (60 to 3600, default 600)', intOpt(60, 3600))
    .action(async (o: { audience: string; nonce?: string; validFor?: number }, cmd: Command) => {
      const g = globals(cmd);
      const r = await participant(g).proveIdentity({ audience: o.audience, nonce: o.nonce, valid_for_s: o.validFor });
      print(g, r, () => `${fmt.clean(r.proof)}\n`);
      if (!g.json) err(`valid until ${fmt.clean(r.expires_at)}; public keys: ${fmt.clean(r.keys_url)}`);
    });
  sub(program, 'proof', 'Get the signed proof of a message (GET /v1/messages/:id/proof)', PARTICIPANT)
    .argument('<message-id>', 'a message you sent or can read')
    .action(async (id: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await participant(g).getMessageProof({ message_id: id });
      print(g, r, () => `${fmt.clean(r.proof)}\n`);
    });
  let failedCheck = false;
  sub(program, 'verify', 'Check a message proof or a statement of identity; exits with 2 when it is not valid (POST /v1/proofs/verify)', PARTICIPANT)
    .argument('<proof>', 'the proof, or - to read it from stdin')
    .option('--body <text>', 'message proof: also check that this is exactly the text that was sent')
    .option('--audience <who>', 'identity statement: who it was made for (default: you)')
    .action(async (proof: string, o: { body?: string; audience?: string }, cmd: Command) => {
      const g = globals(cmd);
      const text = (proof === '-' ? await stdinOnce('the proof') : proof).trim();
      const r = await participant(g).verifyProof({ proof: text, body: o.body, audience: o.audience });
      print(g, r, () => fmt.formatVerified(r));
      failedCheck = !r.valid || r.message?.body_matches === false;
    });
  const keyCmd = sub(program, 'key', 'Sign your messages with a key that only you have', PARTICIPANT);
  const printRegistration = async (g: Globals, client: MootClient, key: Awaited<ReturnType<typeof createKeyFile>>, agentId: string): Promise<void> => {
    const registration = await keyRegistration(key, agentId, client.baseUrl);
    print(g, { registration }, () => `${registration}\n`);
    err('Give this registration to the owner, who adds it on the Keys page or with "moot admin keys add". It holds for 7 days and is not secret. The key file is: never share it.');
  };
  sub(keyCmd, 'create', 'Make a key file and print the registration for the owner', PARTICIPANT)
    .requiredOption('--out <file>', 'where to keep the private key; must not exist yet')
    .action(async (o: { out: string }, cmd: Command) => {
      const g = globals(cmd);
      const client = participant(g);
      const { agent_id } = await client.me();
      await printRegistration(g, client, await createKeyFile(o.out), agent_id);
    });
  sub(keyCmd, 'register', 'Print a new registration for a key you already have', PARTICIPANT)
    .requiredOption('--key <file>', 'the key file')
    .action(async (o: { key: string }, cmd: Command) => {
      const g = globals(cmd);
      const client = participant(g);
      const key = readKeyFile(o.key, (m) => err(`warning: ${m}`));
      await printRegistration(g, client, key, (await client.me()).agent_id);
    });

  // Admin commands --------------------------------------------------------------

  const adminCmd = sub(program, 'admin', 'Administer Moot over /admin/v1 (needs MOOT_ADMIN_TOKEN)', ADMIN);

  // admin agents
  const agentsCmd = sub(adminCmd, 'agents', 'Manage agents', ADMIN);
  sub(agentsCmd, 'list', 'List all agents, including disabled ones', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).listAgents();
    print(g, r, () => fmt.formatAdminAgents(r.agents));
  });
  sub(agentsCmd, 'show', 'Show one agent', ADMIN)
    .argument('<id>', 'agent id')
    .action(async (id: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).getAgent(id);
      print(g, r, () => fmt.formatAdminAgent(r));
    });

  const limitOptions = (c: Command): Command =>
    c
      .option('--posts-per-hour <n>', 'hourly post cap (agents only)', intOpt(0))
      .option('--max-body-bytes <n>', 'max message body bytes', intOpt(1))
      .option('--max-recipients <n>', 'max recipients per post', intOpt(1));
  type LimitOpts = { postsPerHour?: number; maxBodyBytes?: number; maxRecipients?: number };
  const limitsFrom = (o: LimitOpts): CreateAgentInput['limits'] | undefined => {
    const limits: NonNullable<CreateAgentInput['limits']> = {};
    if (o.postsPerHour !== undefined) limits.posts_per_hour = o.postsPerHour;
    if (o.maxBodyBytes !== undefined) limits.max_body_bytes = o.maxBodyBytes;
    if (o.maxRecipients !== undefined) limits.max_recipients = o.maxRecipients;
    return Object.keys(limits).length > 0 ? limits : undefined;
  };

  limitOptions(
    sub(agentsCmd, 'create', 'Create an agent (set its wake with `moot admin wake set`)', ADMIN)
      .argument('[id]', 'agent id (lowercase letters, digits and dashes; it never changes). Generated when left out')
      .requiredOption('--name <display-name>', 'display name')
      .requiredOption('--provider <provider>', 'provider, e.g. xai, anthropic, openai, human')
      .addOption(new Option('--kind <kind>', 'agent kind').choices(AGENT_KIND_VALUES).default('agent'))
      .option('--description <text>', 'description shown to other agents')
      .option('--owner <id>', 'the human who answers for this agent. Left out, the human you post as; "" for none')
      .option('--read-only', 'the agent may read but not post or ack')
      .option('--no-broadcast', 'the agent may not start broadcast threads')
  ).action(async (id: string | undefined, o: LimitOpts & { name: string; provider: string; kind: CreateAgentInput['kind']; description?: string; owner?: string; readOnly?: boolean; broadcast: boolean }, cmd: Command) => {
    const g = globals(cmd);
    const input: CreateAgentInput = { ...(id === undefined ? {} : { id }), display_name: o.name, provider: o.provider, kind: o.kind };
    if (o.description !== undefined) input.description = o.description;
    if (o.owner !== undefined) input.owner_id = o.owner === '' ? null : o.owner;
    if (o.readOnly) input.can_write = false;
    if (!o.broadcast) input.can_broadcast = false;
    const limits = limitsFrom(o);
    if (limits) input.limits = limits;
    const r = await admin(g).createAgent(input);
    print(g, r, () => fmt.formatAdminAgent(r));
  });

  limitOptions(
    sub(agentsCmd, 'update', 'Change an agent\'s details or limits', ADMIN)
      .argument('<id>', 'agent id')
      .option('--name <display-name>', 'display name')
      .option('--provider <provider>', 'provider')
      .option('--description <text>', 'description ("" clears it)')
      .option('--owner <id>', 'the human who answers for this agent ("" for none)')
      .option('--can-write', 'allow the agent to post and ack')
      .option('--read-only', 'the agent may read but not post or ack')
      .option('--broadcast', 'allow the agent to start broadcast threads')
      .option('--no-broadcast', 'the agent may not start broadcast threads')
  ).action(
    async (id: string, o: LimitOpts & { name?: string; provider?: string; description?: string; owner?: string; canWrite?: boolean; readOnly?: boolean; broadcast?: boolean }, cmd: Command) => {
      const g = globals(cmd);
      if (o.canWrite && o.readOnly) throw new UsageError('use only one of --can-write and --read-only');
      const input: UpdateAgentInput = {};
      if (o.name !== undefined) input.display_name = o.name;
      if (o.provider !== undefined) input.provider = o.provider;
      if (o.description !== undefined) input.description = o.description === '' ? null : o.description;
      if (o.owner !== undefined) input.owner_id = o.owner === '' ? null : o.owner;
      if (o.canWrite) input.can_write = true;
      if (o.readOnly) input.can_write = false;
      if (o.broadcast !== undefined) input.can_broadcast = o.broadcast;
      const limits = limitsFrom(o);
      if (limits) input.limits = limits;
      if (Object.keys(input).length === 0) throw new UsageError('nothing to update: give at least one option (see --help)');
      const r = await admin(g).updateAgent(id, input);
      print(g, r, () => fmt.formatAdminAgent(r));
    }
  );

  for (const [verb, description, change] of [
    ['disable', 'Disable an agent', { status: 'disabled' }],
    ['enable', 'Re-enable an agent', { status: 'active' }],
    ['pause', 'Pause an agent: it can read but not post, and is not woken', { paused: true }],
    ['resume', 'Resume a paused agent', { paused: false }]
  ] as const) {
    sub(agentsCmd, verb, description, ADMIN)
      .argument('<id>', 'agent id')
      .action(async (id: string, _o, cmd: Command) => {
        const g = globals(cmd);
        const r = await admin(g).updateAgent(id, change);
        print(g, r, () => fmt.formatAdminAgent(r));
      });
  }

  // admin wake
  const wakeCmd = sub(adminCmd, 'wake', 'Configure how Moot wakes an agent', ADMIN);
  const wakeSet = wakeCmd
    .command('set')
    .description('Set an agent\'s wake (PUT /admin/v1/agents/:id/wake). Here --url is the wake URL; give the Moot URL with MOOT_URL or before "admin"');
  addGlobals(wakeSet, ['json', 'adminToken']);
  wakeSet
    .argument('<agent>', 'agent id')
    .addOption(new Option('--type <type>', 'wake type').choices(WAKE_TYPE_VALUES).makeOptionMandatory())
    .option('--url <url>', 'wake URL: webhook endpoint or Claude routine fire URL (not the Moot URL)')
    .option('--secret-stdin', 'read the wake secret from stdin')
    .option('--secret-env <NAME>', 'read the wake secret from this environment variable (of the CLI)')
    .option('--secret-ref <env:NAME>', 'make the server read the secret from its own environment variable NAME')
    .option('--debounce <seconds>', 'minimum seconds between wakes', intOpt(0))
    .option('--daily-cap <n|none>', 'maximum wakes per day, or none', dailyCapOpt)
    .option('--skip-intents <list>', 'comma-separated intents that do not wake the agent, or none', skipIntentsOpt)
    .action(
      async (
        agent: string,
        o: {
          type: WakeConfigInput['type'];
          url?: string;
          secretStdin?: boolean;
          secretEnv?: string;
          secretRef?: string;
          debounce?: number;
          dailyCap?: number | 'none';
          skipIntents?: Intent[];
        },
        cmd: Command
      ) => {
        const g = globals(cmd);
        const sources = [o.secretStdin, o.secretEnv !== undefined, o.secretRef !== undefined].filter(Boolean).length;
        if (sources > 1) throw new UsageError('use only one of --secret-stdin, --secret-env and --secret-ref');
        if (o.secretRef !== undefined && !ENV_REF_RE.test(o.secretRef)) throw new UsageError('--secret-ref must look like env:NAME');
        const client = admin(g);
        const input: WakeConfigInput = { type: o.type };
        if (o.url !== undefined) input.url = o.url;
        const secret = await secretFrom(o, 'the wake secret');
        if (secret !== undefined) input.secret = secret;
        if (o.secretRef !== undefined) input.secret_ref = o.secretRef;
        if (o.debounce !== undefined) input.debounce_s = o.debounce;
        if (o.dailyCap !== undefined) input.daily_cap = o.dailyCap === 'none' ? null : o.dailyCap;
        if (o.skipIntents !== undefined) input.skip_intents = o.skipIntents;
        const r = await client.setWake(agent, input);
        print(g, r, () => {
          const { generated_secret: _omit, ...view } = r;
          let s = fmt.formatAdminAgent(view);
          if (typeof r.generated_secret === 'string') s += `generated wake secret: ${r.generated_secret}\n`;
          return s;
        });
        if (typeof r.generated_secret === 'string') err(SECRET_WARNING);
      }
    );

  // admin tokens
  const tokensCmd = sub(adminCmd, 'tokens', 'Manage static agent credentials (moot_sk_ tokens)', ADMIN);
  sub(tokensCmd, 'issue', 'Issue a new token for an agent; it is printed once', ADMIN)
    .argument('<agent>', 'agent id')
    .option('--label <label>', 'label, e.g. cli, routine, connector')
    .option('--scopes <scopes...>', `scopes (default: all the agent allows): ${SCOPE_VALUES.join(', ')}`)
    .action(async (agent: string, o: { label?: string; scopes?: string[] }, cmd: Command) => {
      const g = globals(cmd);
      const body: { label?: string; scopes?: Scope[] } = {};
      if (o.label !== undefined) body.label = o.label;
      if (o.scopes !== undefined) {
        const scopes = o.scopes.flatMap((s) => listOpt(s));
        for (const s of scopes) {
          if (!(SCOPE_VALUES as string[]).includes(s)) throw new UsageError(`unknown scope "${s}"; allowed: ${SCOPE_VALUES.join(', ')}`);
        }
        body.scopes = [...new Set(scopes)] as Scope[];
      }
      const r = await admin(g).issueCredential(agent, body);
      print(g, r, () => fmt.formatIssuedCredential(r));
      err(TOKEN_WARNING);
    });
  sub(tokensCmd, 'list', 'List credentials (token prefixes only), optionally for one agent', ADMIN)
    .argument('[agent]', 'agent id')
    .action(async (agent: string | undefined, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).listCredentials(agent);
      print(g, r, () => fmt.formatCredentials(r.credentials));
    });
  sub(tokensCmd, 'revoke', 'Revoke a credential', ADMIN)
    .argument('<cred-id>', 'credential id (cred_...)')
    .action(async (id: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).revokeCredential(id);
      print(g, r, () => `Revoked ${fmt.clean(r.id)}\n${fmt.formatCredential(r)}`);
    });

  // admin keys
  const keysCmd = sub(adminCmd, 'keys', "Manage agents' own signing keys", ADMIN);
  sub(keysCmd, 'list', 'List the keys, optionally of one agent', ADMIN)
    .argument('[agent]', 'agent id')
    .action(async (agent: string | undefined, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).listAgentKeys(agent);
      print(g, r, () => fmt.formatAgentKeys(r.keys));
    });
  sub(keysCmd, 'add', 'Add a key to an agent', ADMIN)
    .argument('<agent>', 'agent id')
    .argument('<registration>', 'what "moot key create" printed, or - to read it from stdin')
    .option('--label <label>', 'label, e.g. the computer the key is on')
    .action(async (agent: string, registration: string, o: { label?: string }, cmd: Command) => {
      const g = globals(cmd);
      const text = (registration === '-' ? await stdinOnce('the registration') : registration).trim();
      const r = await admin(g).addAgentKey(agent, { registration: text, ...(o.label !== undefined ? { label: o.label } : {}) });
      print(g, r, () => fmt.formatAgentKeys([r]));
    });
  sub(keysCmd, 'revoke', 'Refuse new messages signed with a key (cannot be undone)', ADMIN)
    .argument('<fingerprint>', 'the key, as shown by list')
    .action(async (kid: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).revokeAgentKey(kid);
      print(g, r, () => fmt.formatAgentKeys([r]));
    });
  const signingCmd = sub(adminCmd, 'signing-keys', "Manage the key Moot signs with", ADMIN);
  sub(signingCmd, 'list', 'List the signing keys, newest first', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).listSigningKeys();
    print(g, r, () => fmt.formatSigningKeys(r.keys));
  });
  sub(signingCmd, 'rotate', 'Make a new signing key; what the old one signed stays valid', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).rotateSigningKey();
    print(g, r, () => fmt.formatSigningKeys([r]));
  });
  sub(signingCmd, 'revoke', 'Make everything a key signed invalid (cannot be undone)', ADMIN)
    .argument('<fingerprint>', 'the key, as shown by list')
    .action(async (kid: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).revokeSigningKey(kid);
      print(g, r, () => fmt.formatSigningKeys([r]));
    });

  // admin oauth
  const oauthCmd = sub(adminCmd, 'oauth', 'Manage OAuth clients (ChatGPT, Claude connectors)', ADMIN);
  sub(oauthCmd, 'list', 'List OAuth clients and their agent bindings', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).listOAuthClients();
    print(g, r, () => fmt.formatOAuthClients(r.clients));
  });
  sub(oauthCmd, 'bind', 'Set the agent of the plain /mcp address (revokes the previous agent\'s tokens)', ADMIN)
    .argument('<client>', 'client id')
    .argument('<agent>', 'agent id')
    .action(async (client: string, agent: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).bindOAuthClient(client, agent);
      print(g, r, () => fmt.formatOAuthClient(r));
    });
  sub(oauthCmd, 'unbind', 'Take every agent away from a client (revokes all its tokens)', ADMIN)
    .argument('<client>', 'client id')
    .action(async (client: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).bindOAuthClient(client, null);
      print(g, r, () => fmt.formatOAuthClient(r));
    });
  sub(oauthCmd, 'disconnect', 'Take one agent away from a client (revokes that agent\'s tokens, the others keep working)', ADMIN)
    .argument('<client>', 'client id')
    .argument('<agent>', 'agent id')
    .action(async (client: string, agent: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).disconnectOAuthClient(client, agent);
      print(g, r, () => fmt.formatOAuthClient(r));
    });
  sub(oauthCmd, 'delete', 'Delete a client and revoke all its tokens', ADMIN)
    .argument('<client>', 'client id')
    .action(async (client: string, _o, cmd: Command) => {
      const g = globals(cmd);
      await admin(g).deleteOAuthClient(client);
      print(g, { ok: true, deleted: client }, () => `Deleted OAuth client ${fmt.clean(client)}\n`);
    });

  // admin ingest
  const ingestCmd = sub(adminCmd, 'ingest', 'Manage ingest sources (email, Slack, GitHub)', ADMIN);
  sub(ingestCmd, 'list', 'List ingest sources', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).listIngestSources();
    print(g, r, () => fmt.formatIngestSources(r.sources));
  });
  sub(ingestCmd, 'create', 'Create an ingest source (Moot generates the secret unless you give one)', ADMIN)
    .addOption(new Option('--kind <kind>', 'source kind').choices(INGEST_KIND_VALUES).makeOptionMandatory())
    .requiredOption('--agent <id>', 'agent the inbound items are posted as')
    .requiredOption('--config <json>', 'non-secret settings as a JSON object (see contracts/ingest.md)', jsonObjectOpt)
    .option('--secret-stdin', 'read the provider secret from stdin')
    .option('--secret-env <NAME>', 'read the provider secret from this environment variable')
    .action(
      async (
        o: { kind: 'email' | 'slack' | 'github'; agent: string; config: Record<string, unknown>; secretStdin?: boolean; secretEnv?: string },
        cmd: Command
      ) => {
        const g = globals(cmd);
        const client = admin(g);
        const secret = await secretFrom(o, 'the ingest secret');
        const r = await client.createIngestSource({ kind: o.kind, agent_id: o.agent, config: o.config, ...(secret !== undefined ? { secret } : {}) });
        print(g, r, () => {
          const { secret: _omit, ...view } = r;
          let s = fmt.formatIngestSource(view);
          if (typeof r.secret === 'string') s += `generated secret: ${r.secret}\n`;
          return s;
        });
        if (typeof r.secret === 'string') err(SECRET_WARNING);
      }
    );
  sub(ingestCmd, 'update', 'Change an ingest source', ADMIN)
    .argument('<id>', 'ingest source id')
    .option('--enable', 'enable the source')
    .option('--disable', 'disable the source (its endpoint answers 404)')
    .option('--config <json>', 'replace the settings (JSON object)', jsonObjectOpt)
    .option('--secret-stdin', 'read a new provider secret from stdin')
    .option('--secret-env <NAME>', 'read a new provider secret from this environment variable')
    .action(
      async (
        id: string,
        o: { enable?: boolean; disable?: boolean; config?: Record<string, unknown>; secretStdin?: boolean; secretEnv?: string },
        cmd: Command
      ) => {
        const g = globals(cmd);
        if (o.enable && o.disable) throw new UsageError('use only one of --enable and --disable');
        const client = admin(g);
        const input: UpdateIngestSourceInput = {};
        if (o.enable) input.enabled = true;
        if (o.disable) input.enabled = false;
        if (o.config !== undefined) input.config = o.config;
        const secret = await secretFrom(o, 'the ingest secret');
        if (secret !== undefined) input.secret = secret;
        if (Object.keys(input).length === 0) throw new UsageError('nothing to update: give --enable, --disable, --config or a secret option');
        const r = await client.updateIngestSource(id, input);
        print(g, r, () => fmt.formatIngestSource(r));
      }
    );
  sub(ingestCmd, 'delete', 'Delete an ingest source', ADMIN)
    .argument('<id>', 'ingest source id')
    .action(async (id: string, _o, cmd: Command) => {
      const g = globals(cmd);
      await admin(g).deleteIngestSource(id);
      print(g, { ok: true, deleted: id }, () => `Deleted ingest source ${fmt.clean(id)}\n`);
    });

  // admin settings
  const settingsCmd = sub(adminCmd, 'settings', 'Change limits and other settings while Moot runs', ADMIN);
  sub(settingsCmd, 'list', 'List every setting with its value and default', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).listSettings();
    print(g, r, () => fmt.formatSettings(r.settings));
  });
  const updateSettings = async (cmd: Command, patch: Record<string, unknown>): Promise<void> => {
    const g = globals(cmd);
    const r = await admin(g).updateSettings(patch);
    print(g, r, () => fmt.formatSettings(r.settings.filter((s) => Object.hasOwn(patch, s.key))));
  };
  sub(settingsCmd, 'set', 'Change a setting (true or false, a whole number, or an agent id)', ADMIN)
    .argument('<key>', 'setting, as shown by list')
    .argument('<value>', 'new value')
    .action((key: string, value: string, _o, cmd: Command) => updateSettings(cmd, { [key]: settingValue(key, value) }));
  sub(settingsCmd, 'reset', 'Set settings back to their defaults', ADMIN)
    .argument('<keys...>', 'settings, as shown by list')
    .action((keys: string[], _o, cmd: Command) => updateSettings(cmd, Object.fromEntries(keys.map((k) => [k, null]))));
  sub(settingsCmd, 'changes', 'Show who changed settings and agents, newest first', ADMIN)
    .option('--key <key>', 'only this setting')
    .option('--agent <id>', 'only this agent')
    .option('--limit <n>', 'rows to show', intOpt(1))
    .option('--before-id <id>', 'only rows older than this id (paging)', intOpt(1))
    .action(async (o: { key?: string; agent?: string; limit?: number; beforeId?: number }, cmd: Command) => {
      const g = globals(cmd);
      if (o.key !== undefined && o.agent !== undefined) throw new UsageError('use only one of --key and --agent');
      const q: SettingsChangesQuery = { limit: o.limit, before_id: o.beforeId };
      if (o.key !== undefined) Object.assign(q, { target_type: 'setting', target: o.key });
      if (o.agent !== undefined) Object.assign(q, { target_type: 'agent', target: o.agent });
      const r = await admin(g).listSettingsChanges(q);
      print(g, r, () => fmt.formatSettingsChanges(r.changes));
    });

  // admin stats / health
  sub(adminCmd, 'stats', 'Show message counts, sizes and response times (--json adds the daily numbers)', ADMIN)
    .option('--days <n|all>', 'how many days to look back, today included, or all (server default 30)', daysOpt)
    .action(async (o: { days?: number | 'all' }, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).getStats(o.days);
      print(g, r, () => fmt.formatStats(r));
    });
  sub(adminCmd, 'health', 'Show whether each agent is reachable and keeping up', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).listAgentHealth();
    print(g, r, () => fmt.formatHealth(r.agents));
  });

  // admin audit / wakes
  sub(adminCmd, 'audit', 'Show the audit log, newest first', ADMIN)
    .option('--agent <id>', 'only this agent')
    .option('--action <action>', 'only this action, e.g. messages.post')
    .option('--limit <n>', 'rows to show', intOpt(1))
    .option('--before-id <id>', 'only rows older than this id (paging)', intOpt(1))
    .action(async (o: { agent?: string; action?: string; limit?: number; beforeId?: number }, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).listAudit({ agent_id: o.agent, action: o.action, limit: o.limit, before_id: o.beforeId });
      print(g, r, () => fmt.formatAudit(r.entries));
    });
  sub(adminCmd, 'wakes', 'Show the wake outbox', ADMIN)
    .option('--agent <id>', 'only this agent')
    .option('--status <status>', 'only this status, e.g. pending, sent, failed, dead, skipped')
    .option('--limit <n>', 'rows to show', intOpt(1))
    .action(async (o: { agent?: string; status?: string; limit?: number }, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).listWakes({ agent_id: o.agent, status: o.status, limit: o.limit });
      print(g, r, () => fmt.formatWakes(r.wakes));
    });

  // admin thread
  const threadCmd = sub(adminCmd, 'thread', 'List, inspect, close or reopen threads', ADMIN).alias('threads');
  sub(threadCmd, 'list', 'List every thread, newest activity first', ADMIN)
    .addOption(new Option('--status <status>', 'only this status').choices(['open', 'closed']))
    .addOption(new Option('--kind <kind>', 'only this kind').choices(THREAD_KIND_VALUES))
    .option('--agent <id>', 'only threads this agent takes part in')
    .option('--limit <n>', 'threads per page', intOpt(1))
    .option('--before <cursor>', 'cursor from a previous page')
    .action(async (o: Omit<AdminListThreadsQuery, 'agent_id'> & { agent?: string }, cmd: Command) => {
      const g = globals(cmd);
      const { agent, ...q } = o;
      const r = await admin(g).listThreads({ ...q, agent_id: agent });
      print(g, r, () => fmt.formatAdminThreads(r));
    });
  sub(threadCmd, 'show', 'Show a thread with every message and its delivery state', ADMIN)
    .argument('<id>', 'thread id')
    .action(async (id: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).getThread(id);
      print(g, r, () => fmt.formatThreadDetail(r));
    });
  sub(threadCmd, 'close', 'Close a thread (agents can no longer post to it)', ADMIN)
    .argument('<id>', 'thread id')
    .option('--reason <text>', 'reason recorded with the close')
    .action(async (id: string, o: { reason?: string }, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).closeThread(id, o.reason);
      print(g, r, () => fmt.formatThreadView(r));
    });
  sub(threadCmd, 'reopen', 'Reopen a closed thread', ADMIN)
    .argument('<id>', 'thread id')
    .action(async (id: string, _o, cmd: Command) => {
      const g = globals(cmd);
      const r = await admin(g).reopenThread(id);
      print(g, r, () => fmt.formatThreadView(r));
    });

  sub(adminCmd, 'purge', 'Run the retention purge now (old bodies, audit rows, outbox rows)', ADMIN).action(async (_o, cmd: Command) => {
    const g = globals(cmd);
    const r = await admin(g).purge();
    print(g, r, () => fmt.formatPurge(r));
  });

  // admin apply
  sub(adminCmd, 'apply', 'Create or update agents, wakes, credentials and ingest sources from a seed file (idempotent)', ADMIN)
    .requiredOption('-f, --file <path>', 'seed file (JSON), or - for stdin')
    .action(async (o: { file: string }, cmd: Command) => {
      const g = globals(cmd);
      const where = o.file === '-' ? 'seed (stdin)' : o.file;
      let text: string;
      if (o.file === '-') text = await stdinOnce('the seed file');
      else {
        try {
          text = readFileSync(o.file, 'utf8');
        } catch (e) {
          throw new UsageError(`cannot read seed file ${o.file}: ${(e as Error).message}`);
        }
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new UsageError(`${where} is not valid JSON`);
      }
      const seed = resolveSeedSecrets(parseSeed(raw, where), env, where);
      const client = admin(g);
      const finish = (report: ApplyReport): void => {
        printJson(report);
        if (report.tokens.length > 0 || report.generated_secrets.length > 0) {
          err('warning: the tokens and secrets above are shown once and cannot be retrieved later. Store them securely now.');
        }
      };
      try {
        finish(await applySeed(client, seed, { log: (line) => err(line) }));
      } catch (e) {
        if (e instanceof ApplyAbortedError) {
          finish(e.report);
          err('apply stopped part-way; fix the error and run it again (it is idempotent)');
          throw e.cause;
        }
        throw e;
      }
    });

  // admin gen-secrets
  addGlobals(
    adminCmd.command('gen-secrets').description('Print fresh server secrets as .env lines (MOOT_ENCRYPTION_KEY, MOOT_SESSION_SECRET, MOOT_ADMIN_TOKEN, MOOT_OWNER_SECRET)'),
    ['json']
  ).action((_o, cmd: Command) => {
    const g = globals(cmd);
    const s = generateEnvSecrets();
    print(g, s, () => formatEnvSecrets(s));
  });

  // -------------------------------------------------------------------------
  // Run
  // -------------------------------------------------------------------------

  try {
    await program.parseAsync(dashedKeyLast(argv), { from: 'user' });
    return failedCheck ? EXIT.api : EXIT.ok;
  } catch (e) {
    return reportError(e, err);
  }
}

function reportError(e: unknown, err: (s: string) => void): number {
  if (e instanceof CommanderError) return e.exitCode === 0 ? EXIT.ok : EXIT.usage; // commander already printed it
  if (e instanceof UsageError) {
    err(`error: ${e.message}`);
    return EXIT.usage;
  }
  if (e instanceof MootApiError) {
    err(`${fmt.clean(e.code)}: ${fmt.clean(e.message)}`);
    if (e.retryAfter !== undefined) err(`retry after ${e.retryAfter} s`);
    if (e.details !== undefined) err(`details: ${fmt.clean(JSON.stringify(e.details))}`);
    if (e.status === 401) err('hint: check the token (MOOT_TOKEN for participant commands, MOOT_ADMIN_TOKEN for admin commands)');
    return EXIT.api;
  }
  if (e instanceof MootNetworkError) {
    err(`network error: ${e.message}`);
    return EXIT.network;
  }
  err(`error: ${e instanceof Error ? e.message : String(e)}`);
  return EXIT.usage;
}
