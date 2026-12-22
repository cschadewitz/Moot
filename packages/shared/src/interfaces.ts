/**
 * Service interfaces between Moot components. This file IS the code-level contract.
 * Changing it requires the lead (see contracts/README.md "Changing a contract").
 */
import type {
  AckInput,
  AckResult,
  Agent,
  AuditEntry,
  Intent,
  ListAgentsResult,
  ListThreadsInput,
  ListThreadsResult,
  MessageView,
  NotificationKind,
  PostMessageInput,
  PostMessageResult,
  Principal,
  ReadMessagesInput,
  ReadMessagesResult,
  RequestContext,
  Scope,
  ThreadView,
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
}

export interface AdminAgentView {
  id: string;
  display_name: string;
  provider: string;
  kind: AgentKind;
  description: string | null;
  can_write: boolean;
  status: AgentStatus;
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
  id: string;
  display_name: string;
  provider: string;
  kind: AgentKind;
  description?: string | null;
  can_write?: boolean;
  wake?: WakeConfigInput;
  limits?: { posts_per_hour?: number; max_body_bytes?: number; max_recipients?: number };
}

export interface UpdateAgentInput {
  display_name?: string;
  provider?: string;
  description?: string | null;
  can_write?: boolean;
  status?: AgentStatus;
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
  messages: Array<Omit<MessageView, 'acked'> & { recipients: Array<{ agent_id: string; delivered_at: string | null; acked_at: string | null; woken_at: string | null }> }>;
}

export interface CoreAdmin {
  listAgents(ctx: AdminContext): Promise<AdminAgentView[]>;
  getAgent(ctx: AdminContext, id: string): Promise<AdminAgentView>;
  /** generated_secret: a whsec_ secret Moot generated for a webhook wake, returned exactly once. */
  createAgent(ctx: AdminContext, input: CreateAgentInput): Promise<AdminAgentView & { generated_secret?: string }>;
  updateAgent(ctx: AdminContext, id: string, input: UpdateAgentInput): Promise<AdminAgentView>;
  /** Omitting `secret` keeps the current secret while the type is unchanged; null on a webhook rotates it (new generated_secret). */
  setWake(ctx: AdminContext, id: string, input: WakeConfigInput): Promise<AdminAgentView & { generated_secret?: string }>;
  issueCredential(ctx: AdminContext, agentId: string, input: { scopes?: Scope[]; label?: string | null }): Promise<IssuedCredential>;
  listCredentials(ctx: AdminContext, agentId?: string): Promise<CredentialInfo[]>;
  revokeCredential(ctx: AdminContext, credentialId: string): Promise<CredentialInfo>;
  listAudit(ctx: AdminContext, q: { limit?: number; agent_id?: string; action?: string; before_id?: number }): Promise<AuditRow[]>;
  listWakes(ctx: AdminContext, q: { limit?: number; agent_id?: string; status?: string }): Promise<WakeOutboxRow[]>;
  getThread(ctx: AdminContext, threadId: string): Promise<AdminThreadDetail>;
  setThreadStatus(ctx: AdminContext, threadId: string, status: 'open' | 'closed', reason?: string): Promise<ThreadView>;
  purge(ctx: AdminContext): Promise<PurgeResult>;
}

export interface OAuthClientView {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
  registration: 'dcr' | 'cimd' | 'static';
  /** Agent identity every token for this client maps to. null until the owner binds it on the authorize page. */
  agent_id: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface OAuthClientAdmin {
  listClients(ctx: AdminContext): Promise<OAuthClientView[]>;
  /** Bind (or unbind with null) a client to an agent. Changing the binding revokes the client's tokens. */
  bindClient(ctx: AdminContext, clientId: string, agentId: string | null): Promise<OAuthClientView>;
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
