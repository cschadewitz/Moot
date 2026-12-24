/**
 * `moot admin apply -f <seed.json>`: idempotent bootstrap from a seed file (contracts/config.md, "Seed file").
 *
 * - Agents: created when missing; otherwise only the fields that differ from the seed are PATCHed.
 * - Wake: set on new agents; on existing agents only when the seed differs from the current wake
 *   (or carries a secret, which cannot be compared), so a server-generated webhook secret is never replaced.
 * - Credentials: issued only when `credential.issue` is true and the agent has no active credential with that label.
 * - Ingest sources: matched by (kind, agent_id); created when missing, otherwise config/enabled/secret are updated when they differ.
 * - Secrets ("secret" fields) may be inline or "env:NAME" (read from the CLI's environment). All are resolved and
 *   the whole file is validated before the first API call.
 */
import type {
  AdminAgentView,
  AgentKind,
  CreateAgentInput,
  IngestKind,
  IngestSourceView,
  Intent,
  Scope,
  UpdateAgentInput,
  WakeConfigInput,
  WakeType
} from '@moot/shared';
import type { MootAdminClient, UpdateIngestSourceInput } from './admin-client.js';
import { AGENT_KIND_VALUES, INGEST_KIND_VALUES, INTENT_VALUES, SCOPE_VALUES, WAKE_TYPE_VALUES } from './constants.js';
import { UsageError } from './errors.js';
import { isRecord } from './http.js';

export interface SeedLimits {
  posts_per_hour?: number;
  max_body_bytes?: number;
  max_recipients?: number;
}

export interface SeedWake {
  type: WakeType;
  url?: string | null;
  /** Inline secret or "env:NAME" (read from the CLI's environment). */
  secret?: string | null;
  /** Server-side "env:NAME" reference, passed through as is. */
  secret_ref?: string | null;
  debounce_s?: number;
  daily_cap?: number | null;
  skip_intents?: Intent[];
}

export interface SeedCredential {
  label?: string | null;
  issue?: boolean;
  scopes?: Scope[];
}

export interface SeedAgent {
  id: string;
  display_name: string;
  provider: string;
  kind: AgentKind;
  description?: string | null;
  /** A human that exists already or comes earlier in the file. */
  owner_id?: string | null;
  can_write?: boolean;
  can_broadcast?: boolean;
  limits?: SeedLimits;
  wake?: SeedWake;
  credential?: SeedCredential;
}

export interface SeedIngestSource {
  kind: IngestKind;
  agent_id: string;
  config: Record<string, unknown>;
  /** Inline secret or "env:NAME". */
  secret?: string;
  enabled?: boolean;
}

export interface Seed {
  agents: SeedAgent[];
  ingest_sources: SeedIngestSource[];
}

export type ApplyAction = 'created' | 'updated' | 'unchanged';

export interface ApplyReport {
  agents: Array<{ id: string; result: ApplyAction; wake?: 'set' | 'unchanged' }>;
  credentials: Array<{ agent_id: string; label: string | null; result: 'issued' | 'exists'; credential_id: string }>;
  ingest_sources: Array<{ id: string; kind: IngestKind; agent_id: string; result: ApplyAction; endpoint_path: string }>;
  /** Newly issued tokens. Shown once. */
  tokens: Array<{ agent_id: string; label: string | null; credential_id: string; token: string }>;
  /** Secrets Moot generated (webhook wake secrets, ingest secrets). Shown once. */
  generated_secrets: Array<
    | { type: 'wake'; agent_id: string; secret: string }
    | { type: 'ingest'; ingest_source_id: string; kind: IngestKind; agent_id: string; secret: string }
  >;
}

/** Thrown when apply stops part-way; `report` holds everything done so far (including tokens already issued). */
export class ApplyAbortedError extends Error {
  readonly report: ApplyReport;
  constructor(cause: unknown, report: ApplyReport) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'ApplyAbortedError';
    this.report = report;
  }
}

export const emptyReport = (): ApplyReport => ({ agents: [], credentials: [], ingest_sources: [], tokens: [], generated_secrets: [] });

// ---------------------------------------------------------------------------
// Parsing and validation
// ---------------------------------------------------------------------------

class SeedReader {
  constructor(private readonly where: string) {}
  fail(path: string, message: string): never {
    throw new UsageError(`${this.where}: ${path} ${message}`);
  }
  str(obj: Record<string, unknown>, path: string, key: string, required: boolean): string | undefined {
    const v = obj[key];
    if (v === undefined) return required ? this.fail(`${path}.${key}`, 'is required') : undefined;
    if (typeof v !== 'string' || v.trim() === '') this.fail(`${path}.${key}`, 'must be a non-empty string');
    return v;
  }
  nullableStr(obj: Record<string, unknown>, path: string, key: string): string | null | undefined {
    const v = obj[key];
    if (v === undefined || v === null) return v;
    if (typeof v !== 'string') this.fail(`${path}.${key}`, 'must be a string or null');
    return v;
  }
  bool(obj: Record<string, unknown>, path: string, key: string): boolean | undefined {
    const v = obj[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') this.fail(`${path}.${key}`, 'must be true or false');
    return v;
  }
  int(obj: Record<string, unknown>, path: string, key: string, nullable = false): number | null | undefined {
    const v = obj[key];
    if (v === undefined) return undefined;
    if (v === null && nullable) return null;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      this.fail(`${path}.${key}`, `must be a non-negative integer${nullable ? ' or null' : ''}`);
    }
    return v;
  }
  oneOf<T extends string>(obj: Record<string, unknown>, path: string, key: string, values: readonly T[], required: boolean): T | undefined {
    const v = obj[key];
    if (v === undefined) return required ? this.fail(`${path}.${key}`, 'is required') : undefined;
    if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) this.fail(`${path}.${key}`, `must be one of ${values.join(', ')}`);
    return v as T;
  }
  listOf<T extends string>(obj: Record<string, unknown>, path: string, key: string, values: readonly T[]): T[] | undefined {
    const v = obj[key];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !(values as readonly string[]).includes(x))) {
      this.fail(`${path}.${key}`, `must be an array of ${values.join(', ')}`);
    }
    return v as T[];
  }
  obj(obj: Record<string, unknown>, path: string, key: string, required: boolean): Record<string, unknown> | undefined {
    const v = obj[key];
    if (v === undefined) return required ? this.fail(`${path}.${key}`, 'is required') : undefined;
    if (!isRecord(v)) this.fail(`${path}.${key}`, 'must be an object');
    return v;
  }
}

/** Validates a parsed seed file. Unknown fields are ignored. */
export function parseSeed(input: unknown, where = 'seed file'): Seed {
  const r: SeedReader = new SeedReader(where);
  if (!isRecord(input)) throw new UsageError(`${where}: must contain a JSON object`);
  const agentsRaw = input.agents ?? [];
  const sourcesRaw = input.ingest_sources ?? [];
  if (!Array.isArray(agentsRaw)) r.fail('agents', 'must be an array');
  if (!Array.isArray(sourcesRaw)) r.fail('ingest_sources', 'must be an array');

  const agents: SeedAgent[] = [];
  const seen = new Set<string>();
  agentsRaw.forEach((raw: unknown, i: number) => {
    const p = `agents[${i}]`;
    if (!isRecord(raw)) r.fail(p, 'must be an object');
    const id = r.str(raw, p, 'id', true)!;
    if (seen.has(id)) r.fail(`${p}.id`, `"${id}" appears more than once`);
    seen.add(id);
    const agent: SeedAgent = {
      id,
      display_name: r.str(raw, p, 'display_name', true)!,
      provider: r.str(raw, p, 'provider', true)!,
      kind: r.oneOf(raw, p, 'kind', AGENT_KIND_VALUES, true)!
    };
    const description = r.nullableStr(raw, p, 'description');
    if (description !== undefined) agent.description = description;
    const owner = r.nullableStr(raw, p, 'owner_id');
    if (owner !== undefined) agent.owner_id = owner;
    const canWrite = r.bool(raw, p, 'can_write');
    if (canWrite !== undefined) agent.can_write = canWrite;
    const canBroadcast = r.bool(raw, p, 'can_broadcast');
    if (canBroadcast !== undefined) agent.can_broadcast = canBroadcast;

    const limitsRaw = r.obj(raw, p, 'limits', false);
    if (limitsRaw) {
      const limits: SeedLimits = {};
      for (const key of ['posts_per_hour', 'max_body_bytes', 'max_recipients'] as const) {
        const v = r.int(limitsRaw, `${p}.limits`, key);
        if (typeof v === 'number') limits[key] = v;
      }
      agent.limits = limits;
    }

    const wakeRaw = r.obj(raw, p, 'wake', false);
    if (wakeRaw) {
      const wp = `${p}.wake`;
      const wake: SeedWake = { type: r.oneOf(wakeRaw, wp, 'type', WAKE_TYPE_VALUES, true)! };
      for (const key of ['url', 'secret', 'secret_ref'] as const) {
        const v = r.nullableStr(wakeRaw, wp, key);
        if (v !== undefined) wake[key] = v;
      }
      if (wake.secret != null && wake.secret_ref != null) r.fail(wp, 'must not set both secret and secret_ref');
      if (wake.secret_ref != null && !ENV_REF_RE.test(wake.secret_ref)) r.fail(`${wp}.secret_ref`, 'must look like "env:NAME"');
      const debounce = r.int(wakeRaw, wp, 'debounce_s');
      if (typeof debounce === 'number') wake.debounce_s = debounce;
      const cap = r.int(wakeRaw, wp, 'daily_cap', true);
      if (cap !== undefined) wake.daily_cap = cap;
      const skip = r.listOf(wakeRaw, wp, 'skip_intents', INTENT_VALUES);
      if (skip) wake.skip_intents = skip;
      agent.wake = wake;
    }

    const credRaw = r.obj(raw, p, 'credential', false);
    if (credRaw) {
      const cp = `${p}.credential`;
      const cred: SeedCredential = {};
      const label = r.nullableStr(credRaw, cp, 'label');
      if (label !== undefined) cred.label = label;
      const issue = r.bool(credRaw, cp, 'issue');
      if (issue !== undefined) cred.issue = issue;
      const scopes = r.listOf(credRaw, cp, 'scopes', SCOPE_VALUES);
      if (scopes) cred.scopes = scopes;
      agent.credential = cred;
    }
    agents.push(agent);
  });

  const sources: SeedIngestSource[] = [];
  sourcesRaw.forEach((raw: unknown, i: number) => {
    const p = `ingest_sources[${i}]`;
    if (!isRecord(raw)) r.fail(p, 'must be an object');
    const source: SeedIngestSource = {
      kind: r.oneOf(raw, p, 'kind', INGEST_KIND_VALUES, true)!,
      agent_id: r.str(raw, p, 'agent_id', true)!,
      config: r.obj(raw, p, 'config', true)!
    };
    const secret = r.str(raw, p, 'secret', false);
    if (secret !== undefined) source.secret = secret;
    const enabled = r.bool(raw, p, 'enabled');
    if (enabled !== undefined) source.enabled = enabled;
    if (sources.some((s) => s.kind === source.kind && s.agent_id === source.agent_id)) {
      r.fail(p, `duplicates (kind ${source.kind}, agent_id ${source.agent_id}); ingest sources are matched by that pair`);
    }
    sources.push(source);
  });

  return { agents, ingest_sources: sources };
}

const ENV_REF_RE = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;

/** Replaces "env:NAME" secrets with the CLI environment's value. Unset or empty variables are an error. */
export function resolveSeedSecrets(seed: Seed, env: Record<string, string | undefined>, where = 'seed file'): Seed {
  const resolve = (value: string, path: string): string => {
    const m = ENV_REF_RE.exec(value);
    if (!m) return value;
    const name = m[1]!;
    const v = env[name];
    if (v === undefined || v === '') throw new UsageError(`${where}: ${path} refers to environment variable ${name}, which is not set`);
    return v;
  };
  return {
    agents: seed.agents.map((a, i) =>
      a.wake && typeof a.wake.secret === 'string'
        ? { ...a, wake: { ...a.wake, secret: resolve(a.wake.secret, `agents[${i}].wake.secret`) } }
        : a
    ),
    ingest_sources: seed.ingest_sources.map((s, i) =>
      s.secret !== undefined ? { ...s, secret: resolve(s.secret, `ingest_sources[${i}].secret`) } : s
    )
  };
}

// ---------------------------------------------------------------------------
// Diffing
// ---------------------------------------------------------------------------

/** JSON with sorted object keys, for order-insensitive comparison. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (isRecord(v)) {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Fields of the seed agent that differ from the existing agent (empty object = nothing to update). */
export function agentPatch(seed: SeedAgent, existing: AdminAgentView): UpdateAgentInput {
  const patch: UpdateAgentInput = {};
  if (seed.display_name !== existing.display_name) patch.display_name = seed.display_name;
  if (seed.provider !== existing.provider) patch.provider = seed.provider;
  if (seed.description !== undefined && seed.description !== existing.description) patch.description = seed.description;
  if (seed.owner_id !== undefined && seed.owner_id !== existing.owner_id) patch.owner_id = seed.owner_id;
  if (seed.can_write !== undefined && seed.can_write !== existing.can_write) patch.can_write = seed.can_write;
  if (seed.can_broadcast !== undefined && seed.can_broadcast !== existing.can_broadcast) patch.can_broadcast = seed.can_broadcast;
  if (seed.limits) {
    const limits: NonNullable<UpdateAgentInput['limits']> = {};
    for (const key of ['posts_per_hour', 'max_body_bytes', 'max_recipients'] as const) {
      const v = seed.limits[key];
      if (v !== undefined && v !== existing.limits[key]) limits[key] = v;
    }
    if (Object.keys(limits).length > 0) patch.limits = limits;
  }
  return patch;
}

/** True when PUT wake is needed to make the existing agent match the seed. */
export function wakeNeedsUpdate(seed: SeedWake, existing: AdminAgentView['wake']): boolean {
  if (seed.type !== existing.type) return true;
  if (typeof seed.secret === 'string') return true; // secrets cannot be compared; re-sending the same one is harmless
  if (seed.secret === null && existing.has_secret && !existing.secret_ref) return true;
  if (seed.url !== undefined && (seed.url ?? null) !== existing.url) return true;
  if (seed.secret_ref !== undefined && (seed.secret_ref ?? null) !== existing.secret_ref) return true;
  if (seed.debounce_s !== undefined && seed.debounce_s !== existing.debounce_s) return true;
  if (seed.daily_cap !== undefined && seed.daily_cap !== existing.daily_cap) return true;
  if (seed.skip_intents !== undefined && [...seed.skip_intents].sort().join(',') !== [...existing.skip_intents].sort().join(',')) return true;
  return false;
}

function wakeInput(w: SeedWake): WakeConfigInput {
  const input: WakeConfigInput = { type: w.type };
  if (w.url !== undefined) input.url = w.url;
  if (w.secret !== undefined) input.secret = w.secret;
  if (w.secret_ref !== undefined) input.secret_ref = w.secret_ref;
  if (w.debounce_s !== undefined) input.debounce_s = w.debounce_s;
  if (w.daily_cap !== undefined) input.daily_cap = w.daily_cap;
  if (w.skip_intents !== undefined) input.skip_intents = w.skip_intents;
  return input;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface ApplyOptions {
  /** Progress lines (no secrets). */
  log?: (line: string) => void;
}

/** Applies a validated seed whose secrets are already resolved (see parseSeed / resolveSeedSecrets). */
export async function applySeed(admin: MootAdminClient, seed: Seed, opts: ApplyOptions = {}): Promise<ApplyReport> {
  const log = opts.log ?? (() => {});
  const report = emptyReport();
  try {
    const existing = new Map<string, AdminAgentView>();
    if (seed.agents.length > 0) {
      for (const a of (await admin.listAgents()).agents) existing.set(a.id, a);
    }

    for (const agent of seed.agents) {
      const current = existing.get(agent.id);
      const entry: ApplyReport['agents'][number] = { id: agent.id, result: 'unchanged' };
      report.agents.push(entry);

      if (!current) {
        const input: CreateAgentInput = {
          id: agent.id,
          display_name: agent.display_name,
          provider: agent.provider,
          kind: agent.kind
        };
        if (agent.description !== undefined) input.description = agent.description;
        if (agent.owner_id !== undefined) input.owner_id = agent.owner_id;
        if (agent.can_write !== undefined) input.can_write = agent.can_write;
        if (agent.can_broadcast !== undefined) input.can_broadcast = agent.can_broadcast;
        if (agent.limits) input.limits = agent.limits;
        await admin.createAgent(input);
        entry.result = 'created';
        log(`agent ${agent.id}: created`);
      } else {
        if (current.status === 'disabled') {
          log(`agent ${agent.id}: note: agent is disabled; apply does not change status (use moot admin agents enable)`);
        }
        if (current.kind !== agent.kind) {
          log(`agent ${agent.id}: warning: seed kind "${agent.kind}" differs from existing kind "${current.kind}"; kind cannot be changed`);
        }
        const patch = agentPatch(agent, current);
        if (Object.keys(patch).length > 0) {
          await admin.updateAgent(agent.id, patch);
          entry.result = 'updated';
          log(`agent ${agent.id}: updated (${Object.keys(patch).join(', ')})`);
        } else {
          log(`agent ${agent.id}: unchanged`);
        }
      }

      if (agent.wake) {
        if (!current || wakeNeedsUpdate(agent.wake, current.wake)) {
          const updated = await admin.setWake(agent.id, wakeInput(agent.wake));
          entry.wake = 'set';
          if (typeof updated?.generated_secret === 'string') {
            report.generated_secrets.push({ type: 'wake', agent_id: agent.id, secret: updated.generated_secret });
            log(`agent ${agent.id}: wake set (${agent.wake.type}); Moot generated a webhook secret`);
          } else {
            log(`agent ${agent.id}: wake set (${agent.wake.type})`);
          }
        } else {
          entry.wake = 'unchanged';
        }
      }

      if (agent.credential?.issue === true) {
        const label = agent.credential.label ?? null;
        const { credentials } = await admin.listCredentials(agent.id);
        const active = credentials.find((c) => c.agent_id === agent.id && c.revoked_at === null && (c.label ?? null) === label);
        if (active) {
          report.credentials.push({ agent_id: agent.id, label, result: 'exists', credential_id: active.id });
          log(`credential ${agent.id}/${label ?? '(no label)'}: exists (${active.id}); no new token`);
        } else {
          const body: { label: string | null; scopes?: Scope[] } = { label };
          if (agent.credential.scopes) body.scopes = agent.credential.scopes;
          const issued = await admin.issueCredential(agent.id, body);
          report.credentials.push({ agent_id: agent.id, label, result: 'issued', credential_id: issued.id });
          report.tokens.push({ agent_id: agent.id, label, credential_id: issued.id, token: issued.token });
          log(`credential ${agent.id}/${label ?? '(no label)'}: issued ${issued.id}`);
        }
      }
    }

    if (seed.ingest_sources.length > 0) {
      const { sources } = await admin.listIngestSources();
      for (const src of seed.ingest_sources) {
        const matches = sources.filter((s) => s.kind === src.kind && s.agent_id === src.agent_id);
        const match: IngestSourceView | undefined = matches[0];
        if (matches.length > 1) {
          log(`ingest ${src.kind}/${src.agent_id}: warning: ${matches.length} sources match; using ${match!.id}`);
        }
        if (!match) {
          const created = await admin.createIngestSource({
            kind: src.kind,
            agent_id: src.agent_id,
            config: src.config,
            ...(src.secret !== undefined ? { secret: src.secret } : {})
          });
          report.ingest_sources.push({ id: created.id, kind: src.kind, agent_id: src.agent_id, result: 'created', endpoint_path: created.endpoint_path });
          if (typeof created.secret === 'string') {
            report.generated_secrets.push({ type: 'ingest', ingest_source_id: created.id, kind: src.kind, agent_id: src.agent_id, secret: created.secret });
          }
          log(`ingest ${src.kind}/${src.agent_id}: created ${created.id} (${created.endpoint_path})`);
          if (src.enabled === false) {
            await admin.updateIngestSource(created.id, { enabled: false });
            log(`ingest ${src.kind}/${src.agent_id}: disabled ${created.id}`);
          }
        } else {
          const patch: UpdateIngestSourceInput = {};
          if (stableStringify(src.config) !== stableStringify(match.config)) patch.config = src.config;
          if (src.enabled !== undefined && src.enabled !== match.enabled) patch.enabled = src.enabled;
          if (src.secret !== undefined) patch.secret = src.secret;
          let result: ApplyAction = 'unchanged';
          if (Object.keys(patch).length > 0) {
            await admin.updateIngestSource(match.id, patch);
            result = 'updated';
          }
          report.ingest_sources.push({ id: match.id, kind: src.kind, agent_id: src.agent_id, result, endpoint_path: match.endpoint_path });
          log(`ingest ${src.kind}/${src.agent_id}: ${result}${result === 'updated' ? ` (${Object.keys(patch).join(', ')})` : ''} ${match.id}`);
        }
      }
    }
  } catch (err) {
    throw new ApplyAbortedError(err, report);
  }
  return report;
}
