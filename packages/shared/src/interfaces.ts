/**
 * Service interfaces between Moot components. This file IS the code-level contract.
 * Changing it requires the lead (see contracts/README.md "Changing a contract").
 */
import type { MootSettings, SettingKey, SettingsChange, SettingView } from './settings.js';
import type { Queryable } from './db.js';
import type { JwkSet, ProofType } from './proofs.js';
import type {
  AckInput,
  AckResult,
  ApprovalStatus,
  Agent,
  AuditEntry,
  GetMessageProofInput,
  Intent,
  ListAgentsResult,
  ListThreadsInput,
  ListThreadsResult,
  MessageProofResult,
  MessageView,
  NotificationKind,
  PostMessageInput,
  PostMessageResult,
  Principal,
  ProveIdentityInput,
  ProveIdentityResult,
  ReadMessagesInput,
  ReadMessagesResult,
  RequestApprovalInput,
  RequestApprovalResult,
  RequestContext,
  Scope,
  ThreadKind,
  ThreadStatus,
  ThreadView,
  UpdateThreadMembersInput,
  UpdateThreadMembersResult,
  UseApprovalInput,
  UseApprovalResult,
  VerifyProofInput,
  VerifyProofResult,
  WaitForMessagesInput,
  WakeType,
  AgentKind,
  AgentStatus
} from './types.js';

// ---------------------------------------------------------------------------
// Cross-cutting services (implemented by @moot/core)
// ---------------------------------------------------------------------------

export interface AuditLog {
  /** Never throws: audit failures are logged, not propagated. Never pass bodies or secrets. */
  record(entry: AuditEntry): Promise<void>;
}

export interface Notifier {
  /**
   * Tell the owner about one of the design's alert events (Q10). Implemented as a Moot message
   * from the system agent "moot" to config.notifyAgentId (log-only when unset).
   * dedupeKey: at most one notification per key per 24 h.
   */
  notifyOwner(kind: NotificationKind, text: string, opts?: { dedupeKey?: string }): Promise<void>;
}

export interface AgentDirectory {
  get(id: string): Promise<Agent | null>;
  list(opts?: { includeDisabled?: boolean }): Promise<Agent[]>;
  /**
   * Plaintext wake secret for an agent (whsec_ or "Bearer <key>" for webhook, fire token for claude_fire,
   * Slack incoming-webhook URL for slack_nudge). Reads wake_secret_ciphertext, or the
   * environment variable named by wake_secret_ref ("env:NAME"). Only the wake dispatcher calls this.
   */
  getWakeSecret(id: string): Promise<string | null>;
  /** Record that the agent authenticated (agents.last_seen_at). Throttled by the implementation to once a minute. */
  touchLastSeen(agentId: string, at?: Date): Promise<void>;
}

export type VerifyFailure =
  | 'malformed'
  | 'wrong_type'
  | 'unknown_key'
  | 'revoked_key'
  | 'bad_signature'
  | 'wrong_issuer'
  | 'not_yet_valid'
  | 'expired';
export type VerifyResult = { ok: true; kid: string; claims: Record<string, unknown> } | { ok: false; reason: VerifyFailure };

/** Statements signed with Moot's own key (implemented by @moot/core; contracts/identity.md). */
export interface SigningService {
  /**
   * Adds `iss`. The caller gives `iat` (seconds), and `exp` when the statement ends.
   * When the statement is stored, `tx` must be the transaction that stores it: the key cannot be rotated or revoked
   * until that ends.
   */
  sign(typ: ProofType, claims: Record<string, unknown> & { iat: number }, tx?: Queryable): Promise<{ token: string; kid: string }>;
  /** Checks the type, signature, key, issuer and times. Never throws because of what the token holds. */
  verify(typ: ProofType, token: unknown, now?: Date): Promise<VerifyResult>;
  /** The public keys to publish: every key except revoked ones. */
  jwks(): Promise<JwkSet>;
}

/** Resolves a bearer token to a principal. Implemented by core (static moot_sk_) and oauth (moot_at_). */
export interface TokenVerifier {
  /** True if this verifier owns tokens of this shape (prefix check only). */
  canHandle(token: string): boolean;
  /**
   * Principal for a valid, unrevoked, unexpired token whose agent is active; otherwise null.
   * The caller turns null into a uniform 401. Implementations update last_used/last_seen
   * (throttled) and audit/notify on revoked-token use.
   */
  verify(token: string, meta: { ip?: string | null }): Promise<Principal | null>;
}

// ---------------------------------------------------------------------------
// Mailbox operations (implemented by @moot/core). Same semantics for MCP, REST and ingest.
// All methods throw MootError on failure. See contracts/http-api.md.
// ---------------------------------------------------------------------------

export interface MessageService {
  listAgents(ctx: RequestContext): Promise<ListAgentsResult>;
  postMessage(ctx: RequestContext, input: PostMessageInput): Promise<PostMessageResult>;
  readMessages(ctx: RequestContext, input: ReadMessagesInput): Promise<ReadMessagesResult>;
  /** Long poll: returns as soon as at least one matching message exists, or empty at timeout. */
  waitForMessages(ctx: RequestContext, input: WaitForMessagesInput, signal?: AbortSignal): Promise<ReadMessagesResult>;
  listThreads(ctx: RequestContext, input: ListThreadsInput): Promise<ListThreadsResult>;
  ack(ctx: RequestContext, input: AckInput): Promise<AckResult>;
  /**
   * Add or remove members of a group thread. Any member may add and may remove itself; only the thread's
   * creator or a human may remove others. Adding posts a short note from `moot` that wakes nobody.
   */
  updateThreadMembers(ctx: RequestContext, input: UpdateThreadMembersInput): Promise<UpdateThreadMembersResult>;
}

/** Owner approvals, the agents' side (implemented by @moot/core). See contracts/approvals.md. */
export interface ApprovalService {
  /** Ask the caller's owner to approve one action. The same open request is returned when asked again. */
  requestApproval(ctx: RequestContext, input: RequestApprovalInput): Promise<RequestApprovalResult>;
  /** Check an approval of the caller's own request and spend it. */
  useApproval(ctx: RequestContext, input: UseApprovalInput): Promise<UseApprovalResult>;
}

/** Proof of who is who, for agents (implemented by @moot/core; contracts/identity.md). Throws MootError. */
export interface IdentityService {
  /** A short-lived signed statement of who the caller is, for the audience it names. */
  proveIdentity(ctx: RequestContext, input: ProveIdentityInput): Promise<ProveIdentityResult>;
  /** The signed proof of a message the caller can read. */
  getMessageProof(ctx: RequestContext, input: GetMessageProofInput): Promise<MessageProofResult>;
  /** Checks a message proof or an identity statement. A bad one is an answer (`valid: false`), not an error. */
  verifyProof(ctx: RequestContext, input: VerifyProofInput): Promise<VerifyProofResult>;
}

/** Runtime settings (implemented by @moot/core). See contracts/settings.md. */
export interface SettingsService {
  /** Current values with defaults filled in. Not cached: a change applies to the next operation. */
  get(q?: Queryable): Promise<MootSettings>;
  list(ctx: AdminContext): Promise<SettingView[]>;
  /** Change some settings; null resets a key to its default. All or nothing. Records each real change. */
  update(ctx: AdminContext, patch: Partial<Record<SettingKey, unknown>>): Promise<SettingView[]>;
  /** Change log, newest first. */
  changes(ctx: AdminContext, q: { limit?: number; before_id?: number; target_type?: 'setting' | 'agent'; target?: string }): Promise<SettingsChange[]>;
}

// ---------------------------------------------------------------------------
// MCP Events protocol methods (implemented by @moot/delivery)
// ---------------------------------------------------------------------------

export interface EventsService {
  /** events/list result body (the MCP layer adds resultType). Throws JsonRpcError. */
  list(ctx: RequestContext, params: unknown): Promise<Record<string, unknown>>;
  /** events/subscribe: validates, verifies the callback (challenge), upserts. Throws JsonRpcError. */
  subscribe(ctx: RequestContext, params: unknown): Promise<Record<string, unknown>>;
  /** events/unsubscribe: idempotent; returns {} whether or not the subscription existed (OpenAI guide). */
  unsubscribe(ctx: RequestContext, params: unknown): Promise<Record<string, unknown>>;
}

export interface WakeDispatcher {
  /** One pass over the outbox and monitors. Safe to run concurrently in several processes. */
  runOnce(now?: Date): Promise<{ sent: number; failed: number; skipped: number }>;
  /** Start the polling loop (config.dispatcherIntervalMs). */
  start(): void;
  stop(): Promise<void>;
}

export interface Maintenance {
  /** Retention purge (at most once per 24 h unless force) and message-pending-24h alerts. */
  runOnce(now?: Date, opts?: { forcePurge?: boolean }): Promise<PurgeResult | null>;
}

export interface PurgeResult {
  bodies_purged: number;
  audit_rows_deleted: number;
  outbox_rows_deleted: number;
}

// ---------------------------------------------------------------------------
// Admin (implemented by core, oauth, ingest; exposed by @moot/api under /admin/v1)
// Admin views use snake_case because they are returned as JSON.
// ---------------------------------------------------------------------------

export interface AdminContext {
  ip?: string | null;
  /** Who is acting: owner:github, owner:password, or admin-token (the default). */
  actor?: string;
}

export interface AdminAgentView {
  id: string;
  display_name: string;
  provider: string;
  kind: AgentKind;
  description: string | null;
  /** The human who answers for this agent. Null for humans, for Moot itself, and when no owner is recorded. */
  owner_id: string | null;
  can_write: boolean;
  can_broadcast: boolean;
  /** May ask its owner for approvals through Moot (contracts/approvals.md). */
  can_use_approvals: boolean;
  status: AgentStatus;
  paused_at: string | null;
  wake: {
    type: WakeType;
    url: string | null;
    has_secret: boolean;
    secret_ref: string | null;
    debounce_s: number;
    daily_cap: number | null;
    skip_intents: Intent[];
  };
  limits: { posts_per_hour: number; max_body_bytes: number; max_recipients: number };
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WakeConfigInput {
  type: WakeType;
  url?: string | null;
  /** Plaintext secret; stored encrypted. Omit to keep the current one, null to clear. */
  secret?: string | null;
  /** "env:NAME" alternative to a stored secret. */
  secret_ref?: string | null;
  debounce_s?: number;
  daily_cap?: number | null;
  skip_intents?: Intent[];
}

export interface CreateAgentInput {
  /** Generated when left out. */
  id?: string;
  /** Must differ from every other agent's name, ignoring case. */
  display_name: string;
  provider: string;
  kind: AgentKind;
  description?: string | null;
  /** An active human. Left out: the human the owner posts as, when that is clear. Must be left out or null for a human. */
  owner_id?: string | null;
  can_write?: boolean;
  can_broadcast?: boolean;
  wake?: WakeConfigInput;
  limits?: { posts_per_hour?: number; max_body_bytes?: number; max_recipients?: number };
}

export interface UpdateAgentInput {
  display_name?: string;
  provider?: string;
  description?: string | null;
  /** An active human, or null for none. Never for a human. */
  owner_id?: string | null;
  can_write?: boolean;
  can_broadcast?: boolean;
  can_use_approvals?: boolean;
  status?: AgentStatus;
  /** true pauses the agent, false resumes it. */
  paused?: boolean;
  limits?: { posts_per_hour?: number; max_body_bytes?: number; max_recipients?: number };
}

export interface CredentialInfo {
  id: string;
  agent_id: string;
  label: string | null;
  token_prefix: string;
  scopes: Scope[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface IssuedCredential extends CredentialInfo {
  /** Raw token. Returned exactly once, never stored. */
  token: string;
}

export interface AuditRow {
  id: number;
  ts: string;
  agent_id: string | null;
  action: string;
  target: string | null;
  ok: boolean;
  error: string | null;
  channel: string | null;
}

export interface WakeOutboxRow {
  id: number;
  agent_id: string;
  message_id: string;
  event_id: string;
  status: string;
  attempt: number;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface AdminThreadDetail {
  thread: ThreadView;
  /** Why it is closed: hop_limit, thread_limit, admin (no reason given) or the owner's own words. */
  closed_reason?: string | null;
  messages: Array<Omit<MessageView, 'acked'> & { recipients: Array<{ agent_id: string; delivered_at: string | null; acked_at: string | null; woken_at: string | null; expects_reply: boolean }> }>;
}

export interface AdminListThreadsQuery {
  limit?: number;
  /** Opaque cursor from a previous next_cursor. */
  before?: string;
  status?: ThreadStatus;
  kind?: ThreadKind;
  agent_id?: string;
}

/** A post by the owner from the admin page. With thread_id it continues that thread, else it starts one. */
export interface OwnerPostInput {
  thread_id?: string;
  thread_kind?: ThreadKind;
  to?: string[];
  subject?: string;
  body: string;
  /** As in PostMessageInput. */
  mentions?: string[];
  idempotency_key?: string;
}

export interface ApprovalView {
  id: string;
  /** The agent that asked, and the only one that can use the approval. */
  agent: { id: string; name: string };
  owner: { id: string; name: string };
  action: string;
  /** The message that asked for the action, from Moot's records. */
  asked_in: { message_id: string; thread_id: string; from: { id: string; name: string } } | null;
  status: ApprovalStatus;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  used_at: string | null;
  /** The signed approval to pass on, while it can be used. */
  token: string | null;
}

/**
 * The owner's side. Deciding needs an owner sign-in (AdminContext.actor "owner:..."): never expose it to the admin
 * token or to an agent's credential.
 */
export interface ApprovalAdmin {
  /** Newest first. `open`: undecided, or approved and not used yet. */
  list(ctx: AdminContext, q: { open: boolean; limit?: number }): Promise<ApprovalView[]>;
  get(ctx: AdminContext, id: string): Promise<ApprovalView>;
  decide(ctx: AdminContext, id: string, decision: 'approve' | 'deny'): Promise<ApprovalView>;
  /** Take back an approval that has not been used. */
  withdraw(ctx: AdminContext, id: string): Promise<ApprovalView>;
}

export interface CoreAdmin {
  /** Every thread, newest activity first. */
  listThreads(ctx: AdminContext, q: AdminListThreadsQuery): Promise<{ threads: ThreadView[]; next_cursor: string | null }>;
  /**
   * Post as the owner's human agent (settings.owner_agent_id). In a thread it does not belong to, the human
   * joins first; in a direct thread `to` defaults to every other participant.
   */
  postAsOwner(ctx: AdminContext, input: OwnerPostInput): Promise<PostMessageResult>;
  updateThreadMembers(ctx: AdminContext, input: UpdateThreadMembersInput): Promise<UpdateThreadMembersResult>;
  listAgents(ctx: AdminContext): Promise<AdminAgentView[]>;
  getAgent(ctx: AdminContext, id: string): Promise<AdminAgentView>;
  /** generated_secret: a whsec_ secret Moot generated for a webhook wake, returned exactly once. */
  createAgent(ctx: AdminContext, input: CreateAgentInput): Promise<AdminAgentView & { generated_secret?: string }>;
  updateAgent(ctx: AdminContext, id: string, input: UpdateAgentInput): Promise<AdminAgentView>;
  /** Omitting `type` keeps the current one. Omitting `secret` keeps the current secret while the type is unchanged; null on a webhook rotates it (new generated_secret). */
  setWake(ctx: AdminContext, id: string, input: Partial<WakeConfigInput>): Promise<AdminAgentView & { generated_secret?: string }>;
  issueCredential(ctx: AdminContext, agentId: string, input: { scopes?: Scope[]; label?: string | null }): Promise<IssuedCredential>;
  listCredentials(ctx: AdminContext, agentId?: string): Promise<CredentialInfo[]>;
  revokeCredential(ctx: AdminContext, credentialId: string): Promise<CredentialInfo>;
  listAudit(ctx: AdminContext, q: { limit?: number; agent_id?: string; action?: string; before_id?: number }): Promise<AuditRow[]>;
  listWakes(ctx: AdminContext, q: { limit?: number; agent_id?: string; status?: string }): Promise<WakeOutboxRow[]>;
  getThread(ctx: AdminContext, threadId: string): Promise<AdminThreadDetail>;
  setThreadStatus(ctx: AdminContext, threadId: string, status: 'open' | 'closed', reason?: string): Promise<ThreadView>;
  purge(ctx: AdminContext): Promise<PurgeResult>;
}

export interface SigningKeyInfo {
  kid: string;
  status: 'active' | 'retired' | 'revoked';
  created_at: string;
  retired_at: string | null;
  revoked_at: string | null;
}
export interface AgentKeyInfo {
  /** RFC 7638 thumbprint: the key's fingerprint. */
  kid: string;
  agent_id: string;
  label: string | null;
  created_at: string;
  revoked_at: string | null;
}

/** The owner's side of the keys (implemented by @moot/core; contracts/identity.md). */
export interface KeyAdmin {
  /** Newest first. */
  listSigningKeys(ctx: AdminContext): Promise<SigningKeyInfo[]>;
  /** Make a new signing key. What the old one signed stays valid. Returns the new key. */
  rotateSigningKey(ctx: AdminContext): Promise<SigningKeyInfo>;
  /** Make everything a key signed invalid. Revoking the active key also makes a new one. Cannot be undone. */
  revokeSigningKey(ctx: AdminContext, kid: string): Promise<SigningKeyInfo>;
  listAgentKeys(ctx: AdminContext, agentId?: string): Promise<AgentKeyInfo[]>;
  /** `registration` is what `moot key create` prints: it proves the agent has the private key. */
  addAgentKey(ctx: AdminContext, agentId: string, input: { registration: string; label?: string | null }): Promise<AgentKeyInfo>;
  /** The key signs no new posts. Cannot be undone; a new key can be added. */
  revokeAgentKey(ctx: AdminContext, kid: string): Promise<AgentKeyInfo>;
}

// ---------------------------------------------------------------------------
// Statistics and health (implemented by @moot/core; contracts/stats.md)
// ---------------------------------------------------------------------------

export interface StatsQuery {
  /** Look back this many days (1..3650, default 30); null for all time. */
  days?: number | null;
}
export interface SizeStats {
  /** Messages whose size is known. */
  measured: number;
  total_bytes: number;
  avg_bytes: number | null;
  max_bytes: number | null;
}
export interface ResponseStats {
  /** Replies measured. */
  replies: number;
  avg_s: number | null;
  median_s: number | null;
  max_s: number | null;
  min_s: number | null;
}
export interface MessageStats {
  range: { from: string | null; to: string; days: number | null };
  all: { messages: number; size: SizeStats; response: ResponseStats };
  /** Every active agent except `moot`, plus any other that posted in the range. */
  agents: Array<{ agent_id: string; display_name: string; kind: AgentKind; messages: number; size: SizeStats; response: ResponseStats }>;
  /** The busiest threads, at most 50. thread_count is the full number. */
  threads: Array<{ thread_id: string; subject: string | null; kind: ThreadKind; messages: number; size: SizeStats }>;
  thread_count: number;
  /** One entry per UTC day in the range, zeros included. */
  daily: Array<{ date: string; messages: number; bytes: number; by_agent: Record<string, number> }>;
}
export interface StatsService {
  messages(ctx: AdminContext, q: StatsQuery): Promise<MessageStats>;
}

export interface AgentHealth {
  agent_id: string;
  display_name: string;
  kind: AgentKind;
  status: AgentStatus;
  paused: boolean;
  wake_type: WakeType;
  last_seen_at: string | null;
  /** Neither read nor acked. */
  unread: number;
  /** Read but not acked. */
  unacked: number;
  /** Of the unread ones, those asking for a reply. */
  waiting: number;
  oldest_waiting_at: string | null;
  last_wake_at: string | null;
  wakes_pending: number;
  /** Failed and still being retried. */
  wakes_retrying: number;
  /** Given up in the last 7 days. */
  wakes_dead: number;
  last_wake_error: string | null;
  level: 'ok' | 'warning' | 'problem' | 'off';
  /** Plain sentences explaining the level. Empty when ok. */
  reasons: string[];
}
export interface HealthService {
  agents(ctx: AdminContext): Promise<AgentHealth[]>;
}

// ---------------------------------------------------------------------------
// Owner sign-in for the admin page (implemented by @moot/oauth; contracts/auth.md)
// ---------------------------------------------------------------------------

export interface OwnerSession {
  method: 'github' | 'password';
  /** ISO expiry. */
  expiresAt: string;
  /** Put in every form as `csrf`. */
  csrf: string;
}
export type OwnerSignInResult = { ok: true; setCookies: string[] } | { ok: false; status: 400 | 401 | 429; message: string };

export interface OwnerAuth {
  /** GitHub when it is configured, otherwise the owner password; null when neither is. */
  method(): 'github' | 'password' | null;
  signInWithPassword(input: { password: string; ip: string | null }): Promise<OwnerSignInResult>;
  /** Where to send the browser, and the cookies to set. The callback returns it to `returnTo` (a path under /admin). */
  startGithubSignIn(returnTo: string): { location: string; setCookies: string[] } | null;
  /** The admin session in a Cookie header, or null. */
  session(cookieHeader: string | null | undefined): OwnerSession | null;
  checkCsrf(cookieHeader: string | null | undefined, token: string | null | undefined): boolean;
  /** Set-Cookie headers that end the session. */
  signOut(): string[];
}

export interface OAuthClientView {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
  registration: 'dcr' | 'cimd' | 'static';
  /** The agent of the plain /mcp address. null until the owner binds it on the authorize page. */
  agent_id: string | null;
  /** Every agent the client may act as: agent_id, and those approved through their own address. */
  agent_ids: string[];
  created_at: string;
  last_used_at: string | null;
}

export interface OAuthClientAdmin {
  listClients(ctx: AdminContext): Promise<OAuthClientView[]>;
  /**
   * Set the agent of the plain address, which revokes the previous agent's tokens unless it was also approved through its
   * own address. null takes every agent away and revokes all tokens.
   */
  bindClient(ctx: AdminContext, clientId: string, agentId: string | null): Promise<OAuthClientView>;
  /** Take one agent away from a client and revoke that agent's tokens; the client's other agents keep working. */
  disconnectAgent(ctx: AdminContext, clientId: string, agentId: string): Promise<OAuthClientView>;
  /** Delete a client and revoke all its tokens. */
  deleteClient(ctx: AdminContext, clientId: string): Promise<void>;
}

export type IngestKind = 'email' | 'slack' | 'github';

export interface IngestSourceView {
  id: string;
  kind: IngestKind;
  /** The agent every accepted inbound item is posted as. */
  agent_id: string;
  /** Non-secret settings; see contracts/ingest.md per kind. */
  config: Record<string, unknown>;
  enabled: boolean;
  has_secret: boolean;
  /** Path to configure at the provider, e.g. /ingest/slack/ing_01H... */
  endpoint_path: string;
  created_at: string;
}

export interface CreateIngestSourceInput {
  kind: IngestKind;
  agent_id: string;
  config: Record<string, unknown>;
  /** Provider secret (Slack signing secret, GitHub webhook secret, email relay HMAC key / basic-auth password). Generated when omitted. */
  secret?: string;
}

export interface UpdateIngestSourceInput {
  enabled?: boolean;
  config?: Record<string, unknown>;
  secret?: string;
}

export interface IngestSourceAdmin {
  list(ctx: AdminContext): Promise<IngestSourceView[]>;
  /** Returns the plaintext secret once when Moot generated it. */
  create(ctx: AdminContext, input: CreateIngestSourceInput): Promise<IngestSourceView & { secret?: string }>;
  /** config is merged over the stored config (PATCH semantics). */
  update(ctx: AdminContext, id: string, input: UpdateIngestSourceInput): Promise<IngestSourceView>;
  delete(ctx: AdminContext, id: string): Promise<void>;
}
