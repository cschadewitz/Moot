import {
  AGENT_ID_RE,
  ALL_SCOPES,
  DEFAULT_WAKE_DAILY_CAP,
  DEFAULT_WAKE_DEBOUNCE_S,
  INTENTS,
  MootError,
  TOKEN_PREFIX,
  createSecretBox,
  generateToken,
  generateWebhookSecret,
  hashToken,
  bearerWakeKey,
  isValidWebhookSecret,
  newAgentId,
  newCredentialId,
  type AdminAgentView,
  type AdminContext,
  type AdminThreadDetail,
  type AgentKind,
  type AgentStatus,
  type AuditLog,
  type AuditRow,
  type CoreAdmin,
  type CreateAgentInput,
  type CredentialInfo,
  type Db,
  type Intent,
  type IssuedCredential,
  type MessageSource,
  type MootConfig,
  type PurgeResult,
  type Queryable,
  type Scope,
  type SettingsService,
  type ThreadView,
  type UpdateAgentInput,
  type UpdateThreadMembersInput,
  type UpdateThreadMembersResult,
  type WakeConfigInput,
  type WakeOutboxRow,
  type WakeType
} from '@moot/shared';
import { loadAgentRow, SYSTEM_AGENT_ID, toAdminAgentView, type AgentRow } from './agents.js';
import { recordChanges, type FieldChange } from './changes.js';
import { changeMembers, parseMemberChange } from './groups.js';
import type { MaintenanceModule } from './maintenance.js';
import type { CoreMessages } from './messages.js';
import { defaultOwnerId, lockActiveHuman, listAllThreads, postAsOwner } from './owner.js';
import type { MessageSigner } from './signing.js';
import { SIGNED_BY } from './identity.js';
import { loadThreadView } from './threads.js';
import { asInput, invalid, iso, isoReq, isPlainObject, lockAgentNames, optBool, optClampedInt, optInt, optString } from './util.js';

/** createAgent / setWake response: the agent view plus a generated whsec_ secret, returned exactly once. */
export type AdminAgentViewWithSecret = AdminAgentView & { generated_secret?: string };

const WAKE_TYPES: readonly WakeType[] = ['webhook', 'events', 'claude_fire', 'slack_nudge', 'poll'];
const KINDS: readonly AgentKind[] = ['agent', 'human', 'service'];
const STATUSES: readonly AgentStatus[] = ['active', 'disabled'];
const CLAUDE_FIRE_URL_RE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[A-Za-z0-9_-]+\/fire$/;
const SECRET_REF_RE = /^env:[A-Z][A-Z0-9_]*$/;
const MAX_DEBOUNCE_S = 7 * 24 * 3600;

interface CredRow {
  id: string;
  agent_id: string;
  label: string | null;
  token_prefix: string;
  scopes: string[];
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

function toCredentialInfo(r: CredRow): CredentialInfo {
  return {
    id: r.id,
    agent_id: r.agent_id,
    label: r.label,
    token_prefix: r.token_prefix,
    scopes: (r.scopes ?? []) as Scope[],
    created_at: isoReq(r.created_at),
    last_used_at: iso(r.last_used_at),
    revoked_at: iso(r.revoked_at)
  };
}

function requireString(v: unknown, name: string, maxChars: number): string {
  const s = optString(v, name, maxChars);
  if (s === undefined || s.trim().length === 0) throw invalid(`${name} is required`);
  return s;
}

function validateUrl(raw: unknown, name: string, allowHttp: boolean): string {
  if (typeof raw !== 'string' || raw.length === 0) throw invalid(`${name} is required`);
  if (raw.length > 2048) throw invalid(`${name} must be at most 2048 characters`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw invalid(`${name} is not a valid URL`);
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) {
    throw invalid(`${name} must be an https:// URL`);
  }
  if (u.username || u.password) throw invalid(`${name} must not contain credentials`);
  return raw;
}

interface LimitsPatch {
  posts_per_hour?: number;
  max_body_bytes?: number;
  max_recipients?: number;
}

function parseLimits(v: unknown): LimitsPatch {
  if (v === undefined || v === null) return {};
  if (!isPlainObject(v)) throw invalid('limits must be an object');
  const out: LimitsPatch = {};
  const pph = optInt(v.posts_per_hour, 'limits.posts_per_hour', 0, 100_000);
  if (pph !== undefined) out.posts_per_hour = pph;
  const mbb = optInt(v.max_body_bytes, 'limits.max_body_bytes', 1, 1_048_576);
  if (mbb !== undefined) out.max_body_bytes = mbb;
  const mr = optInt(v.max_recipients, 'limits.max_recipients', 1, 100);
  if (mr !== undefined) out.max_recipients = mr;
  return out;
}

/** Columns to write for a wake config, plus a generated secret to return once. */
interface WakeColumns {
  wake_type: WakeType;
  wake_url: string | null;
  wake_secret_ciphertext: string | null;
  wake_secret_ref: string | null;
  wake_debounce_s: number;
  wake_daily_cap: number | null;
  wake_skip_intents: Intent[];
  generated?: string;
}

export function createCoreAdmin(
  db: Db,
  config: MootConfig,
  audit: AuditLog,
  maintenance: MaintenanceModule,
  messages: CoreMessages,
  settings: SettingsService,
  sign: MessageSigner
): CoreAdmin {
  const box = createSecretBox(config.encryptionKey);

  async function record(ctx: AdminContext, action: string, target: string | null, ok = true, error: string | null = null): Promise<void> {
    await audit.record({ agentId: null, action, target, ok, error, ip: ctx?.ip ?? null, channel: 'admin' });
  }

  async function mustGetAgent(id: unknown): Promise<AgentRow> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw new MootError('not_found', 'Agent not found');
    const row = await loadAgentRow(db, id);
    if (!row) throw new MootError('not_found', `Agent ${id} not found`);
    return row;
  }

  /** The row to change, locked so that concurrent changes log the values they really replaced. */
  async function lockAgent(tx: Queryable, id: string): Promise<AgentRow> {
    // No key change, so posts and reads that reference the agent are not blocked.
    const r = await tx.query<AgentRow>('SELECT * FROM agents WHERE id = $1 FOR NO KEY UPDATE', [id]);
    if (!r.rows[0]) throw new MootError('not_found', `Agent ${id} not found`);
    return r.rows[0];
  }

  /** Names tell agents apart for people, and generated IDs do not, so no two may match. Call after lockAgentNames. */
  /** An @mention can be a name or an id, so a name may not be another agent's id either. */
  async function requireFreeName(tx: Queryable, id: string, name: string): Promise<void> {
    const r = await tx.query('SELECT 1 FROM agents WHERE (lower(display_name) = lower($1) OR id = lower($1)) AND id <> $2 LIMIT 1', [name, id]);
    if (r.rowCount > 0) throw new MootError('conflict', `Another agent has the name or ID "${name}"`);
  }

  function sameSecret(a: AgentRow, b: AgentRow): boolean {
    if (a.wake_secret_ref !== b.wake_secret_ref) return false;
    if (a.wake_secret_ciphertext === b.wake_secret_ciphertext) return true;
    if (!a.wake_secret_ciphertext || !b.wake_secret_ciphertext) return false;
    try {
      return box.decrypt(a.wake_secret_ciphertext) === box.decrypt(b.wake_secret_ciphertext);
    } catch {
      return false; // the old one was encrypted with another key
    }
  }

  /** Every logged field of an agent before and after a change; recordChanges drops the ones that stayed the same. */
  function agentChanges(a: AgentRow, b: AgentRow): FieldChange[] {
    const field = (name: string, get: (r: AgentRow) => unknown): FieldChange => ({ field: name, old: get(a), new: get(b) });
    // A wake URL or secret can carry a key, so only that it changed is logged.
    const hidden = (name: string, had: boolean, has: boolean, same: boolean): FieldChange => ({
      field: name,
      old: had ? 'set' : null,
      new: !has ? null : had && !same ? 'changed' : 'set'
    });
    const hasSecret = (r: AgentRow): boolean => Boolean(r.wake_secret_ciphertext || r.wake_secret_ref);
    return [
      field('display_name', (r) => r.display_name),
      field('description', (r) => r.description),
      field('provider', (r) => r.provider),
      field('owner_id', (r) => r.owner_id),
      field('can_write', (r) => r.can_write),
      field('can_broadcast', (r) => r.can_broadcast),
      field('can_use_approvals', (r) => r.can_use_approvals),
      field('status', (r) => r.status),
      field('paused', (r) => r.paused_at !== null),
      field('limits.posts_per_hour', (r) => r.posts_per_hour),
      field('limits.max_body_bytes', (r) => r.max_body_bytes),
      field('limits.max_recipients', (r) => r.max_recipients),
      field('wake.type', (r) => r.wake_type),
      field('wake.debounce_s', (r) => r.wake_debounce_s),
      field('wake.daily_cap', (r) => r.wake_daily_cap),
      field('wake.skip_intents', (r) => r.wake_skip_intents ?? []),
      hidden('wake.url', a.wake_url !== null, b.wake_url !== null, a.wake_url === b.wake_url),
      hidden('wake.secret', hasSecret(a), hasSecret(b), sameSecret(a, b))
    ];
  }

  /** An owner is an active human, and only agents and services have one. */
  async function requireOwner(tx: Queryable, kind: AgentKind, raw: unknown): Promise<string | null> {
    if (raw === null) return null;
    if (typeof raw !== 'string') throw invalid('owner_id must be the id of a human, or null');
    if (kind === 'human') throw invalid('A human has no owner');
    const owner = raw.length <= 64 ? await lockActiveHuman(tx, raw) : null;
    if (owner === null) throw invalid('owner_id must name an active human agent');
    return owner;
  }

  function protectSystem(id: string): void {
    if (id === SYSTEM_AGENT_ID) throw new MootError('forbidden', 'The moot system agent cannot be modified');
  }

  /**
   * Validate a wake config against the current row (null on create) and compute the columns.
   * Omitted fields keep their current value while the type is unchanged; defaults apply when the type changes.
   */
  function resolveWake(raw: unknown, current: AgentRow | null): WakeColumns {
    const w = asInput(raw);
    const type = w.type === undefined && current ? current.wake_type : w.type;
    if (typeof type !== 'string' || !(WAKE_TYPES as readonly string[]).includes(type)) {
      throw invalid(`wake.type must be one of ${WAKE_TYPES.join(', ')}`);
    }
    const t = type as WakeType;
    const same = current !== null && current.wake_type === t;
    const allowHttp = config.allowHttpCallbacks;

    // debounce / cap / skip intents
    const debounce = optInt(w.debounce_s, 'wake.debounce_s', 0, MAX_DEBOUNCE_S);
    let dailyCap: number | null | undefined;
    if (w.daily_cap === null) dailyCap = null;
    else dailyCap = optInt(w.daily_cap, 'wake.daily_cap', 0, 100_000);
    let skip: Intent[] | undefined;
    if (w.skip_intents !== undefined && w.skip_intents !== null) {
      if (!Array.isArray(w.skip_intents) || w.skip_intents.some((x) => typeof x !== 'string' || !(INTENTS as readonly string[]).includes(x))) {
        throw invalid(`wake.skip_intents must be an array of ${INTENTS.join(', ')}`);
      }
      skip = [...new Set(w.skip_intents as Intent[])];
    }
    const cols: WakeColumns = {
      wake_type: t,
      wake_url: null,
      wake_secret_ciphertext: null,
      wake_secret_ref: null,
      wake_debounce_s: debounce ?? (same ? current.wake_debounce_s : DEFAULT_WAKE_DEBOUNCE_S[t]),
      wake_daily_cap: dailyCap !== undefined ? dailyCap : same ? current.wake_daily_cap : DEFAULT_WAKE_DAILY_CAP[t],
      wake_skip_intents: skip ?? (current ? ((current.wake_skip_intents ?? []) as Intent[]) : [])
    };

    const hasUrl = w.url !== undefined && w.url !== null;
    const hasSecret = w.secret !== undefined && w.secret !== null;
    const hasRef = w.secret_ref !== undefined && w.secret_ref !== null;

    if (t === 'events' || t === 'poll') {
      if (hasUrl) throw invalid(`wake.url is not used for wake type ${t}`);
      if (hasSecret || hasRef) throw invalid(`wake.secret is not used for wake type ${t}`);
      return cols;
    }

    // URL
    if (t === 'webhook' || t === 'claude_fire') {
      if (hasUrl) {
        const url = validateUrl(w.url, 'wake.url', allowHttp);
        if (t === 'claude_fire' && !allowHttp && !CLAUDE_FIRE_URL_RE.test(url)) {
          throw invalid('wake.url must be https://api.anthropic.com/v1/claude_code/routines/<id>/fire');
        }
        cols.wake_url = url;
      } else if (w.url === undefined && same && current.wake_url) {
        cols.wake_url = current.wake_url;
      } else {
        throw invalid(`wake.url is required for wake type ${t}`);
      }
    } else if (hasUrl) {
      throw invalid('wake.url is not used for wake type slack_nudge (put the Slack incoming-webhook URL in wake.secret)');
    }

    // Secret
    if (hasSecret && hasRef) throw invalid('Give wake.secret or wake.secret_ref, not both');
    if (hasSecret) {
      const s = w.secret;
      if (typeof s !== 'string' || s.length === 0 || s.length > 4096) throw invalid('wake.secret must be a non-empty string');
      if (t === 'webhook' && !isValidWebhookSecret(s) && bearerWakeKey(s) === null) {
        throw invalid(
          'wake.secret must be a whsec_ secret (whsec_ + base64 of 24..64 bytes), or "Bearer <key>" for a receiver that checks a key; omit it to have Moot generate a whsec_ secret'
        );
      }
      if (t === 'slack_nudge') {
        const url = validateUrl(s, 'wake.secret', allowHttp);
        if (!allowHttp && !url.startsWith('https://hooks.slack.com/')) {
          throw invalid('wake.secret must be a Slack incoming-webhook URL (https://hooks.slack.com/...)');
        }
      }
      cols.wake_secret_ciphertext = box.encrypt(s);
      return cols;
    }
    if (hasRef) {
      if (typeof w.secret_ref !== 'string' || !SECRET_REF_RE.test(w.secret_ref)) {
        throw invalid('wake.secret_ref must look like env:NAME (uppercase letters, digits, underscores)');
      }
      cols.wake_secret_ref = w.secret_ref;
      return cols;
    }
    // Neither given: keep the current secret when the type is unchanged (null clears that form).
    if (same) {
      const keepCipher = w.secret === undefined ? current.wake_secret_ciphertext : null;
      const keepRef = w.secret_ref === undefined ? current.wake_secret_ref : null;
      if (keepCipher || keepRef) {
        cols.wake_secret_ciphertext = keepCipher;
        cols.wake_secret_ref = keepRef;
        return cols;
      }
    }
    if (t === 'webhook') {
      const generated = generateWebhookSecret();
      cols.wake_secret_ciphertext = box.encrypt(generated);
      cols.generated = generated;
      return cols;
    }
    throw invalid(
      t === 'claude_fire'
        ? 'wake.secret (the routine token) or wake.secret_ref is required for wake type claude_fire'
        : 'wake.secret (the Slack incoming-webhook URL) or wake.secret_ref is required for wake type slack_nudge'
    );
  }

  function withSecret(row: AgentRow, generated: string | undefined): AdminAgentViewWithSecret {
    const v: AdminAgentViewWithSecret = toAdminAgentView(row);
    if (generated !== undefined) v.generated_secret = generated;
    return v;
  }

  async function threadViewOrThrow(id: string): Promise<ThreadView> {
    const v = await loadThreadView(db, id, null);
    if (!v) throw new MootError('not_found', 'Thread not found');
    return v;
  }

  return {
    async listAgents(): Promise<AdminAgentView[]> {
      const r = await db.query<AgentRow>('SELECT * FROM agents ORDER BY id');
      return r.rows.map(toAdminAgentView);
    },

    async getAgent(_ctx: AdminContext, id: string): Promise<AdminAgentView> {
      return toAdminAgentView(await mustGetAgent(id));
    },

    async createAgent(ctx: AdminContext, input: CreateAgentInput): Promise<AdminAgentViewWithSecret> {
      const o = asInput(input);
      const id = o.id === undefined ? newAgentId() : o.id;
      if (typeof id !== 'string' || !AGENT_ID_RE.test(id)) {
        throw invalid('id must be 2-32 characters: a lowercase letter, then lowercase letters, digits or hyphens');
      }
      const displayName = requireString(o.display_name, 'display_name', 100);
      const provider = requireString(o.provider, 'provider', 64);
      if (typeof o.kind !== 'string' || !(KINDS as readonly string[]).includes(o.kind)) throw invalid(`kind must be one of ${KINDS.join(', ')}`);
      const kind = o.kind as AgentKind;
      const description = o.description === null ? null : (optString(o.description, 'description', 1000) ?? null);
      const canWrite = optBool(o.can_write, 'can_write') ?? true;
      const canBroadcast = optBool(o.can_broadcast, 'can_broadcast') ?? true;
      const limits = parseLimits(o.limits);
      const wake = resolveWake(o.wake ?? { type: 'poll' }, null);

      const row = await db.transaction(async (tx) => {
        await lockAgentNames(tx);
        const ownerId =
          o.owner_id !== undefined ? await requireOwner(tx, kind, o.owner_id) : kind === 'human' ? null : await defaultOwnerId(tx, settings);
        const r = await tx.query<AgentRow>(
          `INSERT INTO agents (id, display_name, provider, kind, description, can_write,
                               wake_type, wake_url, wake_secret_ciphertext, wake_secret_ref, wake_debounce_s, wake_daily_cap, wake_skip_intents,
                               posts_per_hour, max_body_bytes, max_recipients, can_broadcast, owner_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
           ON CONFLICT (id) DO NOTHING
           RETURNING *`,
          [
            id,
            displayName,
            provider,
            kind,
            description,
            canWrite,
            wake.wake_type,
            wake.wake_url,
            wake.wake_secret_ciphertext,
            wake.wake_secret_ref,
            wake.wake_debounce_s,
            wake.wake_daily_cap,
            wake.wake_skip_intents,
            limits.posts_per_hour ?? 20,
            limits.max_body_bytes ?? 16384,
            limits.max_recipients ?? 10,
            canBroadcast,
            ownerId
          ]
        );
        const created = r.rows[0];
        if (!created) throw new MootError('conflict', `Agent ${id} already exists`);
        await requireFreeName(tx, id, displayName);
        const named = await tx.query('SELECT 1 FROM agents WHERE lower(display_name) = $1 AND id <> $1 LIMIT 1', [id]);
        if (named.rowCount > 0) throw new MootError('conflict', `Another agent is named "${id}"`);
        return created;
      });
      await record(ctx, 'admin.agent.create', id);
      return withSecret(row, wake.generated);
    },

    async updateAgent(ctx: AdminContext, id: string, input: UpdateAgentInput): Promise<AdminAgentView> {
      protectSystem((await mustGetAgent(id)).id);
      const { row, changed } = await db.transaction(async (tx) => {
        const o = asInput(input);
        if (o.display_name !== undefined) await lockAgentNames(tx);
        const current = await lockAgent(tx, id);
        const sets: string[] = [];
        const params: unknown[] = [current.id];
        const set = (col: string, v: unknown): void => {
          params.push(v);
          sets.push(`${col} = $${params.length}`);
        };
        const requireBool = (v: unknown, name: string): boolean => {
          const b = optBool(v, name);
          if (b === undefined) throw invalid(`${name} must be a boolean`);
          return b;
        };
        if (o.display_name !== undefined) {
          const name = requireString(o.display_name, 'display_name', 100);
          if (name !== current.display_name) await requireFreeName(tx, id, name);
          set('display_name', name);
        }
        if (o.provider !== undefined) set('provider', requireString(o.provider, 'provider', 64));
        if (o.description !== undefined) set('description', o.description === null ? null : (optString(o.description, 'description', 1000) ?? null));
        // The same owner again is no change, even one who has been disabled since.
        if (o.owner_id !== undefined && o.owner_id !== current.owner_id) set('owner_id', await requireOwner(tx, current.kind, o.owner_id));
        if (o.can_write !== undefined) set('can_write', requireBool(o.can_write, 'can_write'));
        if (o.can_broadcast !== undefined) set('can_broadcast', requireBool(o.can_broadcast, 'can_broadcast'));
        if (o.can_use_approvals !== undefined) {
          if (current.kind === 'human') throw invalid('Only agents and services ask for approvals');
          set('can_use_approvals', requireBool(o.can_use_approvals, 'can_use_approvals'));
        }
        if (o.status !== undefined) {
          if (typeof o.status !== 'string' || !(STATUSES as readonly string[]).includes(o.status)) throw invalid('status must be active or disabled');
          set('status', o.status);
        }
        if (o.paused !== undefined) {
          const paused = requireBool(o.paused, 'paused');
          // Pausing again keeps the time the pause began.
          if (paused !== (current.paused_at !== null)) set('paused_at', paused ? new Date() : null);
        }
        const limits = parseLimits(o.limits);
        if (limits.posts_per_hour !== undefined) set('posts_per_hour', limits.posts_per_hour);
        if (limits.max_body_bytes !== undefined) set('max_body_bytes', limits.max_body_bytes);
        if (limits.max_recipients !== undefined) set('max_recipients', limits.max_recipients);
        if (sets.length === 0) return { row: current, changed: false };
        const r = await tx.query<AgentRow>(`UPDATE agents SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`, params);
        const updated = r.rows[0]!;
        await recordChanges(tx, ctx, 'agent', updated.id, agentChanges(current, updated));
        return { row: updated, changed: true };
      });
      if (changed) await record(ctx, 'admin.agent.update', row.id);
      return toAdminAgentView(row);
    },

    async setWake(ctx: AdminContext, id: string, input: Partial<WakeConfigInput>): Promise<AdminAgentViewWithSecret> {
      protectSystem((await mustGetAgent(id)).id);
      const { row, generated } = await db.transaction(async (tx) => {
        const current = await lockAgent(tx, id);
        const wake = resolveWake(input, current);
        const r = await tx.query<AgentRow>(
          `UPDATE agents SET wake_type = $2, wake_url = $3, wake_secret_ciphertext = $4, wake_secret_ref = $5,
                             wake_debounce_s = $6, wake_daily_cap = $7, wake_skip_intents = $8, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [
            current.id,
            wake.wake_type,
            wake.wake_url,
            wake.wake_secret_ciphertext,
            wake.wake_secret_ref,
            wake.wake_debounce_s,
            wake.wake_daily_cap,
            wake.wake_skip_intents
          ]
        );
        const updated = r.rows[0]!;
        await recordChanges(tx, ctx, 'agent', updated.id, agentChanges(current, updated));
        return { row: updated, generated: wake.generated };
      });
      await record(ctx, 'admin.agent.set_wake', row.id);
      return withSecret(row, generated);
    },

    async issueCredential(ctx: AdminContext, agentId: string, input: { scopes?: Scope[]; label?: string | null }): Promise<IssuedCredential> {
      const agent = await mustGetAgent(agentId);
      if (agent.id === SYSTEM_AGENT_ID) throw new MootError('forbidden', 'The moot system agent cannot be given credentials');
      const o = asInput(input);
      let scopes: Scope[];
      if (o.scopes === undefined || o.scopes === null) {
        scopes = [...ALL_SCOPES];
      } else {
        if (!Array.isArray(o.scopes) || o.scopes.some((s) => typeof s !== 'string' || !(ALL_SCOPES as readonly string[]).includes(s))) {
          throw invalid(`scopes must be an array of ${ALL_SCOPES.join(', ')}`);
        }
        const wanted = o.scopes as string[];
        scopes = ALL_SCOPES.filter((s) => wanted.includes(s));
      }
      if (!agent.can_write) scopes = scopes.filter((s) => s !== 'moot:write');
      if (scopes.length === 0) throw invalid('The credential would have no scopes');
      const label = o.label === null ? null : (optString(o.label, 'label', 100) ?? null);

      const token = generateToken(TOKEN_PREFIX.static);
      const credId = newCredentialId();
      const r = await db.query<CredRow>(
        `INSERT INTO credentials (id, agent_id, label, token_hash, token_prefix, scopes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [credId, agent.id, label, hashToken(token), token.slice(0, 12), scopes]
      );
      await record(ctx, 'admin.credential.issue', credId);
      return { ...toCredentialInfo(r.rows[0]!), token };
    },

    async listCredentials(_ctx: AdminContext, agentId?: string): Promise<CredentialInfo[]> {
      const r = await db.query<CredRow>(
        `SELECT id, agent_id, label, token_prefix, scopes, created_at, last_used_at, revoked_at
           FROM credentials WHERE ($1::text IS NULL OR agent_id = $1::text) ORDER BY created_at, id`,
        [agentId ?? null]
      );
      return r.rows.map(toCredentialInfo);
    },

    async revokeCredential(ctx: AdminContext, credentialId: string): Promise<CredentialInfo> {
      if (typeof credentialId !== 'string' || credentialId.length > 64) throw new MootError('not_found', 'Credential not found');
      const r = await db.query<CredRow>(
        `UPDATE credentials SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1
         RETURNING id, agent_id, label, token_prefix, scopes, created_at, last_used_at, revoked_at`,
        [credentialId]
      );
      const row = r.rows[0];
      if (!row) throw new MootError('not_found', 'Credential not found');
      await record(ctx, 'admin.credential.revoke', row.id);
      return toCredentialInfo(row);
    },

    async listAudit(_ctx: AdminContext, q: { limit?: number; agent_id?: string; action?: string; before_id?: number }): Promise<AuditRow[]> {
      const o = asInput(q);
      const limit = optClampedInt(o.limit, 'limit', 1, 1000) ?? 100;
      const agentId = optString(o.agent_id, 'agent_id', 64) ?? null;
      const action = optString(o.action, 'action', 100) ?? null;
      const beforeId = optInt(o.before_id, 'before_id', 0) ?? null;
      const r = await db.query<{ id: number; ts: Date; agent_id: string | null; action: string; target: string | null; ok: boolean; error: string | null; channel: string | null }>(
        `SELECT id, ts, agent_id, action, target, ok, error, channel FROM audit_log
          WHERE ($1::text IS NULL OR agent_id = $1::text)
            AND ($2::text IS NULL OR action = $2::text)
            AND ($3::bigint IS NULL OR id < $3::bigint)
          ORDER BY id DESC LIMIT $4`,
        [agentId, action, beforeId, limit]
      );
      return r.rows.map((x) => ({
        id: Number(x.id),
        ts: isoReq(x.ts),
        agent_id: x.agent_id,
        action: x.action,
        target: x.target,
        ok: x.ok,
        error: x.error,
        channel: x.channel
      }));
    },

    async listWakes(_ctx: AdminContext, q: { limit?: number; agent_id?: string; status?: string }): Promise<WakeOutboxRow[]> {
      const o = asInput(q);
      const limit = optClampedInt(o.limit, 'limit', 1, 1000) ?? 100;
      const agentId = optString(o.agent_id, 'agent_id', 64) ?? null;
      const status = optString(o.status, 'status', 32) ?? null;
      const r = await db.query<{
        id: number;
        agent_id: string;
        message_id: string;
        event_id: string;
        status: string;
        attempt: number;
        next_attempt_at: Date | null;
        last_error: string | null;
        created_at: Date;
        sent_at: Date | null;
      }>(
        `SELECT id, agent_id, message_id, event_id, status, attempt, next_attempt_at, last_error, created_at, sent_at
           FROM wake_outbox
          WHERE ($1::text IS NULL OR agent_id = $1::text) AND ($2::text IS NULL OR status = $2::text)
          ORDER BY id DESC LIMIT $3`,
        [agentId, status, limit]
      );
      return r.rows.map((x) => ({
        id: Number(x.id),
        agent_id: x.agent_id,
        message_id: x.message_id,
        event_id: x.event_id,
        status: x.status,
        attempt: x.attempt,
        next_attempt_at: iso(x.next_attempt_at),
        last_error: x.last_error,
        created_at: isoReq(x.created_at),
        sent_at: iso(x.sent_at)
      }));
    },

    async listThreads(_ctx, q) {
      return listAllThreads(db, q);
    },
    async postAsOwner(ctx, input) {
      return postAsOwner({ db, messages, settings, sign, joinedGroup: (threadId) => record(ctx, 'threads.members', threadId) }, ctx, input);
    },
    async updateThreadMembers(ctx: AdminContext, input: UpdateThreadMembersInput): Promise<UpdateThreadMembersResult> {
      const change = parseMemberChange(input);
      const result = await db.transaction((tx) => changeMembers(tx, change, null, sign));
      await record(ctx, 'threads.members', result.thread_id);
      return result;
    },

    async getThread(_ctx: AdminContext, threadId: string): Promise<AdminThreadDetail> {
      if (typeof threadId !== 'string' || threadId.length > 64) throw new MootError('not_found', 'Thread not found');
      const thread = await threadViewOrThrow(threadId);
      const m = await db.query<{
        id: string;
        seq: number;
        thread_id: string;
        from_agent: string;
        body: string | null;
        intent: Intent | null;
        in_reply_to: string | null;
        hop: number;
        created_at: Date;
        source: MessageSource;
        mentions: string[];
        mention_names: string[];
        signed_by: 'agent' | 'moot' | null;
      }>(
        `SELECT id, seq, thread_id, from_agent, body, intent, in_reply_to, hop, created_at, source, mentions, mention_names, ${SIGNED_BY}
           FROM messages WHERE thread_id = $1 ORDER BY seq ASC`,
        [threadId]
      );
      const d = await db.query<{ message_id: string; agent_id: string; delivered_at: Date | null; acked_at: Date | null; woken_at: Date | null; expects_reply: boolean }>(
        `SELECT message_id, agent_id, delivered_at, acked_at, woken_at, expects_reply FROM deliveries WHERE thread_id = $1 ORDER BY agent_id`,
        [threadId]
      );
      const byMsg = new Map<string, Array<{ agent_id: string; delivered_at: string | null; acked_at: string | null; woken_at: string | null; expects_reply: boolean }>>();
      for (const x of d.rows) {
        const list = byMsg.get(x.message_id) ?? [];
        list.push({ agent_id: x.agent_id, delivered_at: iso(x.delivered_at), acked_at: iso(x.acked_at), woken_at: iso(x.woken_at), expects_reply: x.expects_reply });
        byMsg.set(x.message_id, list);
      }
      const messages: AdminThreadDetail['messages'] = m.rows.map((x) => {
        const recipients = byMsg.get(x.id) ?? [];
        const v: AdminThreadDetail['messages'][number] = {
          id: x.id,
          seq: Number(x.seq),
          thread_id: x.thread_id,
          from: x.from_agent,
          to: recipients.map((r) => r.agent_id),
          body: x.body ?? '',
          hop: x.hop,
          created_at: isoReq(x.created_at),
          source: x.source,
          untrusted: true,
          thread_kind: thread.kind,
          mentions: x.mentions,
          mention_names: x.mention_names,
          signed_by: x.signed_by,
          expects_reply: recipients.some((r) => r.expects_reply),
          recipients
        };
        if (thread.subject !== undefined) v.subject = thread.subject;
        if (x.intent !== null) v.intent = x.intent;
        if (x.in_reply_to !== null) v.in_reply_to = x.in_reply_to;
        return v;
      });
      const c = await db.query<{ closed_reason: string | null }>('SELECT closed_reason FROM threads WHERE id = $1', [threadId]);
      return { thread, closed_reason: c.rows[0]?.closed_reason ?? null, messages };
    },

    async setThreadStatus(ctx: AdminContext, threadId: string, status: 'open' | 'closed', reason?: string): Promise<ThreadView> {
      if (status !== 'open' && status !== 'closed') throw invalid('status must be open or closed');
      const why = optString(reason, 'reason', 200);
      if (typeof threadId !== 'string' || threadId.length > 64) throw new MootError('not_found', 'Thread not found');
      await db.transaction(async (tx) => {
        // Locked first: a post that commits while this waits must be below the reset point.
        const th = await tx.query('SELECT 1 FROM threads WHERE id = $1 FOR UPDATE', [threadId]);
        if (th.rowCount === 0) throw new MootError('not_found', 'Thread not found');
        if (status === 'closed') {
          await tx.query(`UPDATE threads SET status = 'closed', closed_reason = $2 WHERE id = $1`, [threadId, why ?? 'admin']);
        } else {
          // Hop and volume limits start over, or the next agent post would close the thread again.
          await tx.query(
            `UPDATE threads SET status = 'open', closed_reason = NULL,
                    limits_reset_seq = COALESCE((SELECT max(seq) FROM messages WHERE thread_id = $1), 0)
              WHERE id = $1`,
            [threadId]
          );
        }
      });
      await record(ctx, status === 'closed' ? 'admin.thread.close' : 'admin.thread.reopen', threadId);
      return threadViewOrThrow(threadId);
    },

    async purge(ctx: AdminContext): Promise<PurgeResult> {
      const result = await maintenance.purgeNow(new Date());
      await record(ctx, 'admin.purge', null);
      return result;
    }
  };
}
