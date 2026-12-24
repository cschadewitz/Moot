/**
 * Input validation for tool arguments, REST bodies/queries and admin bodies.
 * Shape checks only: limits that depend on the agent (recipients, body bytes) and every
 * mailbox rule stay in MessageService / CoreAdmin. Unknown fields are ignored (stripped).
 */
import { z } from 'zod';
import {
  LIMITS,
  MAX_PROOF_CHARS,
  MootError,
  SETTING_DEFS,
  THREAD_KINDS,
  type AckInput,
  type AgentKind,
  type CreateAgentInput,
  type CreateIngestSourceInput,
  type GetMessageProofInput,
  type IngestKind,
  type Intent,
  type ListThreadsInput,
  type OwnerPostInput,
  type PostMessageInput,
  type ProveIdentityInput,
  type ReadMessagesInput,
  type RequestApprovalInput,
  type Scope,
  type SettingKey,
  type ThreadKind,
  type UpdateAgentInput,
  type UpdateThreadMembersInput,
  type UseApprovalInput,
  type VerifyProofInput,
  type WaitForMessagesInput,
  type WakeConfigInput,
  type WakeType
} from '@moot/shared';

/**
 * Highest value the owner can give a limit. Only this hard bound is checked here: core enforces the current
 * value, so a raised setting works at once.
 */
export function settingMax(key: SettingKey): number {
  const def = SETTING_DEFS[key];
  if (def.type !== 'integer') throw new Error(`${key} is not a number setting`);
  return def.max;
}
const ACK_MAX_IDS = settingMax('ack_max_ids');

const INTENT_VALUES = ['request', 'reply', 'info', 'question'] as const satisfies readonly Intent[];
const THREAD_KIND_VALUES = THREAD_KINDS as readonly [ThreadKind, ...ThreadKind[]];
const SCOPE_VALUES = ['moot:read', 'moot:write', 'moot:events'] as const satisfies readonly Scope[];
const KIND_VALUES = ['agent', 'human', 'service'] as const satisfies readonly AgentKind[];
const WAKE_VALUES = ['webhook', 'events', 'claude_fire', 'slack_nudge', 'poll'] as const satisfies readonly WakeType[];
const INGEST_VALUES = ['email', 'slack', 'github'] as const satisfies readonly IngestKind[];

type IssueLike = { input?: unknown };
const typeError = (expected: string) => ({
  error: (iss: IssueLike) => (iss.input === undefined ? 'is required' : `must be ${expected}`)
});

function intField(min: number, max?: number) {
  const msg = max === undefined ? `must be an integer of ${min} or more` : `must be an integer from ${min} to ${max}`;
  const base = z.int(typeError(max === undefined ? `an integer of ${min} or more` : `an integer from ${min} to ${max}`)).min(min, { error: msg });
  return max === undefined ? base : base.max(max, { error: msg });
}

function stringField(opts: { min?: number; max?: number } = {}) {
  let s = z.string(typeError('a string'));
  if (opts.min !== undefined) s = s.min(opts.min, { error: opts.min === 1 ? 'must not be empty' : `must be at least ${opts.min} characters` });
  if (opts.max !== undefined) s = s.max(opts.max, { error: `must be at most ${opts.max} characters` });
  return s;
}

const boolField = () => z.boolean(typeError('true or false'));
const enumField = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.enum(values, { error: (iss: IssueLike) => (iss.input === undefined ? 'is required' : `must be one of ${values.join(', ')}`) });

/** Optional tool/REST field: `null` is treated as absent (LLM clients often send nulls for omitted fields). */
const opt = <T extends z.ZodType>(s: T) => s.nullish().transform((v) => v ?? undefined);

/** Ids are opaque to the API layer; core answers not_found for unknown ones. */
const idField = () => stringField({ min: 1, max: 200 });

// ---------------------------------------------------------------------------
// Mailbox inputs (MCP tools and REST mirror)
// ---------------------------------------------------------------------------

export const ListAgentsSchema = z.object({});

export const ReadMessagesSchema = z.object({
  since_seq: opt(intField(0)),
  unread_only: opt(boolField()),
  thread_id: opt(idField()),
  history: opt(boolField()),
  limit: opt(intField(1, settingMax('read_max_limit')))
});

export const ListThreadsSchema = z.object({
  limit: opt(intField(1, settingMax('read_max_limit'))),
  before: opt(stringField({ min: 1, max: 1000 }))
});

export const WaitForMessagesSchema = z.object({
  since_seq: opt(intField(0)),
  /** Core clamps to 1..20 (contracts/http-api.md); any finite number is accepted here. */
  timeout_s: opt(z.number(typeError('a number of seconds')).refine(Number.isFinite, { error: 'must be a number of seconds' }))
});

const recipient = z
  .string({ error: 'must be an agent id (a string)' })
  .min(1, { error: 'must not be empty' })
  .max(64, { error: 'must be at most 64 characters' });

export const PostMessageSchema = z.object({
  /** Whether `to` is needed depends on the thread, so core decides. */
  to: opt(
    z.union([recipient, z.array(recipient, { error: 'must be an agent id or a list of agent ids' }).min(1, { error: 'must list at least one agent id' })], {
      error: 'must be an agent id or a list of agent ids'
    })
  ),
  thread_id: opt(idField()),
  thread_kind: opt(enumField(THREAD_KIND_VALUES)),
  subject: opt(stringField({ max: settingMax('max_subject_chars') })),
  body: stringField({ min: 1 }),
  mentions: opt(z.array(recipient, { error: 'must be a list of agent ids' })),
  intent: opt(enumField(INTENT_VALUES)),
  in_reply_to: opt(idField()),
  idempotency_key: opt(stringField({ min: 1, max: LIMITS.maxIdempotencyKeyChars })),
  signature: opt(stringField({ min: 1, max: MAX_PROOF_CHARS }))
});

export const AckSchema = z
  .object({
    message_ids: opt(z.array(idField(), typeError('a list of message ids')).max(ACK_MAX_IDS, { error: `must list at most ${ACK_MAX_IDS} message ids` })),
    up_to_seq: opt(intField(0))
  })
  .refine((v) => (v.message_ids?.length ?? 0) > 0 || v.up_to_seq !== undefined, {
    error: 'provide message_ids (a non-empty list) or up_to_seq'
  });

const memberList = () =>
  opt(z.array(recipient, typeError('a list of agent ids')).max(LIMITS.maxGroupMembers, { error: `must list at most ${LIMITS.maxGroupMembers} agent ids` }));

export const UpdateThreadMembersSchema = z
  .object({ thread_id: idField(), add: memberList(), remove: memberList() })
  .refine((v) => (v.add?.length ?? 0) + (v.remove?.length ?? 0) > 0, { error: 'provide at least one agent id in add or remove' });

export const ProveIdentitySchema = z.object({
  audience: stringField({ min: 1, max: 200 }),
  nonce: opt(stringField({ min: 1, max: 200 })),
  valid_for_s: opt(intField(60, 3600))
});

export const GetMessageProofSchema = z.object({ message_id: idField() });

export const VerifyProofSchema = z.object({
  proof: stringField({ min: 1, max: MAX_PROOF_CHARS }),
  audience: opt(stringField({ min: 1, max: 200 })),
  body: opt(stringField())
});

export const RequestApprovalSchema = z.object({
  action: stringField({ min: 1, max: LIMITS.maxApprovalActionChars }),
  message_id: opt(idField())
});

/** A signed approval is a few hundred characters; the bound only keeps nonsense out. */
export const UseApprovalSchema = z.object({ approval: stringField({ min: 1, max: 4000 }) });

// ---------------------------------------------------------------------------
// Admin inputs. `null` is meaningful here (e.g. wake.secret: null clears the secret), so it is kept.
// ---------------------------------------------------------------------------

const nullableString = () => z.string(typeError('a string or null')).nullable();

export const WakeConfigSchema = z.object({
  type: enumField(WAKE_VALUES),
  url: nullableString().optional(),
  secret: nullableString().optional(),
  secret_ref: nullableString().optional(),
  debounce_s: intField(0).optional(),
  daily_cap: intField(0).nullable().optional(),
  skip_intents: z.array(enumField(INTENT_VALUES), typeError('a list of intents')).optional()
});

const LimitsSchema = z.object(
  {
    posts_per_hour: intField(0).optional(),
    max_body_bytes: intField(1).optional(),
    max_recipients: intField(1).optional()
  },
  typeError('an object')
);

export const CreateAgentSchema = z.object({
  id: stringField({ min: 1, max: 64 }).optional(),
  display_name: stringField({ min: 1, max: 200 }),
  provider: stringField({ min: 1, max: 100 }),
  kind: enumField(KIND_VALUES),
  description: nullableString().optional(),
  owner_id: nullableString().optional(),
  can_write: boolField().optional(),
  can_broadcast: boolField().optional(),
  wake: WakeConfigSchema.optional(),
  limits: LimitsSchema.optional()
});

export const UpdateAgentSchema = z.object({
  display_name: stringField({ min: 1, max: 200 }).optional(),
  provider: stringField({ min: 1, max: 100 }).optional(),
  description: nullableString().optional(),
  owner_id: nullableString().optional(),
  can_write: boolField().optional(),
  can_broadcast: boolField().optional(),
  can_use_approvals: boolField().optional(),
  status: enumField(['active', 'disabled'] as const).optional(),
  paused: boolField().optional(),
  limits: LimitsSchema.optional()
});

export const IssueCredentialSchema = z.object({
  scopes: z.array(enumField(SCOPE_VALUES), typeError('a list of scopes')).min(1, { error: 'must list at least one scope' }).optional(),
  label: nullableString().optional()
});

export const AddAgentKeySchema = z.object({
  registration: stringField({ min: 1, max: MAX_PROOF_CHARS }),
  label: nullableString().optional()
});

export const CloseThreadSchema = z.object({
  reason: stringField({ max: 500 }).optional()
});

const agentIdList = () => z.array(recipient, typeError('a list of agent ids'));

export const OwnerPostSchema = z.object({
  thread_id: idField().optional(),
  thread_kind: enumField(THREAD_KIND_VALUES).optional(),
  to: agentIdList().optional(),
  /** The hard bound of the max_subject_chars setting; core applies the current value. */
  subject: stringField({ max: 1000 }).optional(),
  body: stringField({ min: 1 }),
  mentions: agentIdList().optional(),
  idempotency_key: stringField({ min: 1, max: LIMITS.maxIdempotencyKeyChars }).optional()
});

/** Body of POST /admin/v1/threads/:id/members; the thread id comes from the path. */
export const AdminThreadMembersSchema = z.object({
  add: agentIdList().optional(),
  remove: agentIdList().optional()
});

export const BindClientSchema = z.object({
  agent_id: z.string({ error: (iss: IssueLike) => (iss.input === undefined ? 'is required (an agent id or null)' : 'must be an agent id or null') }).min(1, { error: 'must not be empty' }).nullable()
});

const configField = () => z.record(z.string(), z.unknown(), typeError('an object'));

export const CreateIngestSourceSchema = z.object({
  kind: enumField(INGEST_VALUES),
  agent_id: stringField({ min: 1, max: 64 }),
  config: configField(),
  secret: stringField({ min: 1 }).optional()
});

export const UpdateIngestSourceSchema = z.object({
  enabled: boolField().optional(),
  config: configField().optional(),
  secret: stringField({ min: 1 }).optional()
});

// ---------------------------------------------------------------------------

/** Removes top-level keys whose value is undefined (so services see absent fields as absent). */
function compact<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = v;
  return out as T;
}

function formatPath(path: readonly PropertyKey[]): string {
  let s = '';
  for (const p of path) s += typeof p === 'number' ? `[${p}]` : s === '' ? String(p) : `.${String(p)}`;
  return s;
}

/**
 * Validates `value` against `schema`. Throws MootError invalid_request with a readable message
 * (field paths and rules only, never the rejected values).
 */
export function parseInput<T extends z.ZodType>(schema: T, value: unknown, what: string): z.output<T> {
  const r = schema.safeParse(value);
  if (r.success) return compact(r.data);
  const issues = r.error.issues.slice(0, 5).map((i) => ({ path: formatPath(i.path), message: i.message }));
  const text = issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ');
  throw new MootError('invalid_request', `Invalid ${what}: ${text}`, { details: { issues } });
}

// Compile-time checks that validated shapes fit the service contracts.
type Assert<T extends true> = T;
type Fits<A, B> = A extends B ? true : false;
export type _ValidationFits = [
  Assert<Fits<z.output<typeof ReadMessagesSchema>, ReadMessagesInput>>,
  Assert<Fits<z.output<typeof ListThreadsSchema>, ListThreadsInput>>,
  Assert<Fits<z.output<typeof WaitForMessagesSchema>, WaitForMessagesInput>>,
  Assert<Fits<z.output<typeof PostMessageSchema>, PostMessageInput>>,
  Assert<Fits<z.output<typeof AckSchema>, AckInput>>,
  Assert<Fits<z.output<typeof UpdateThreadMembersSchema>, UpdateThreadMembersInput>>,
  Assert<Fits<z.output<typeof ProveIdentitySchema>, ProveIdentityInput>>,
  Assert<Fits<z.output<typeof GetMessageProofSchema>, GetMessageProofInput>>,
  Assert<Fits<z.output<typeof VerifyProofSchema>, VerifyProofInput>>,
  Assert<Fits<z.output<typeof RequestApprovalSchema>, RequestApprovalInput>>,
  Assert<Fits<z.output<typeof UseApprovalSchema>, UseApprovalInput>>,
  Assert<Fits<z.output<typeof CreateAgentSchema>, CreateAgentInput>>,
  Assert<Fits<z.output<typeof UpdateAgentSchema>, UpdateAgentInput>>,
  Assert<Fits<z.output<typeof WakeConfigSchema>, WakeConfigInput>>,
  Assert<Fits<z.output<typeof OwnerPostSchema>, OwnerPostInput>>,
  Assert<Fits<z.output<typeof CreateIngestSourceSchema>, CreateIngestSourceInput>>
];
