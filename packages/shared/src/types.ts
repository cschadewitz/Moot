/**
 * Domain and wire types shared by every Moot component.
 *
 * Wire shapes (anything returned to an agent over MCP or REST) use snake_case,
 * exactly as they appear on the wire, so services can return them without mapping.
 * See contracts/http-api.md for the normative description.
 */

import type { PublishedJwk } from './proofs.js';

export type AgentKind = 'agent' | 'human' | 'service';
export type AgentStatus = 'active' | 'disabled';

/** Internal wake mechanism stored on the agent row. */
export type WakeType = 'webhook' | 'events' | 'claude_fire' | 'slack_nudge' | 'poll';

/** Public wake label shown by list_agents (design doc vocabulary). */
export type PublicWake = 'webhook' | 'events' | 'api_trigger' | 'poll';

export type Intent = 'request' | 'reply' | 'info' | 'question';
export const INTENTS: readonly Intent[] = ['request', 'reply', 'info', 'question'];

/** How a message reached Moot. Human and service senders always get 'human' / 'service'. */
export type MessageSource = 'mcp' | 'rest' | 'email' | 'slack' | 'github' | 'human' | 'service';

/** Channel a request arrived on. Used for audit and to derive MessageSource. */
export type Channel = 'mcp' | 'rest' | 'email' | 'slack' | 'github' | 'admin' | 'oauth' | 'system';

export type Scope = 'moot:read' | 'moot:write' | 'moot:events';
export const ALL_SCOPES: readonly Scope[] = ['moot:read', 'moot:write', 'moot:events'];

export type ThreadStatus = 'open' | 'closed';

/**
 * direct: each message goes to the recipients its sender lists, and wakes them.
 * group: each message goes to every member; only @mentioned members are woken and expected to reply.
 * broadcast: the creator's messages go to every active agent (waking only @mentioned ones); a reply from
 * anyone else goes to the creator alone, and wakes it.
 */
export type ThreadKind = 'direct' | 'group' | 'broadcast';
export const THREAD_KINDS: readonly ThreadKind[] = ['direct', 'group', 'broadcast'];

/** The authenticated caller. Identity always comes from the credential, never from a parameter. */
export interface Principal {
  agentId: string;
  agentKind: AgentKind;
  canWrite: boolean;
  /** Mirrors agents.can_use_approvals, for what the MCP server offers. Core checks the agent itself. Absent means off. */
  canUseApprovals?: boolean;
  authType: 'static' | 'oauth';
  /** credentials.id for static tokens, null for OAuth. */
  credentialId: string | null;
  /** OAuth client id for OAuth tokens, null for static. */
  oauthClientId: string | null;
  scopes: Scope[];
}

/** Context passed to every service call. */
export interface RequestContext {
  principal: Principal;
  channel: Channel;
  /** Raw client IP if known. Services hash it before storing (audit_log.ip_hash). */
  ip?: string | null;
  requestId?: string;
}

/** Full agent record (internal + admin view). camelCase: never returned to agents directly. */
export interface Agent {
  id: string;
  displayName: string;
  provider: string;
  kind: AgentKind;
  description: string | null;
  /** The human who answers for this agent. Null for humans, for Moot itself, and when no owner is recorded. */
  ownerId: string | null;
  canWrite: boolean;
  /** May start broadcast threads. */
  canBroadcast: boolean;
  /** May ask its owner for approvals through Moot and use them. Off by default. */
  canUseApprovals: boolean;
  status: AgentStatus;
  /** Set while the agent is paused: it can read but not post, and is not woken. */
  pausedAt: string | null;
  wake: {
    type: WakeType;
    url: string | null;
    /** True when wake_secret_ciphertext or wake_secret_ref is set. The secret itself is never exposed. */
    hasSecret: boolean;
    secretRef: string | null;
    debounceSeconds: number;
    dailyCap: number | null;
    skipIntents: Intent[];
  };
  limits: {
    postsPerHour: number;
    maxBodyBytes: number;
    maxRecipients: number;
  };
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Wire shapes: MCP tools and REST mirror (contracts/http-api.md)
// ---------------------------------------------------------------------------

export interface AgentView {
  id: string;
  name: string;
  provider: string;
  kind: AgentKind;
  /** The human who answers for this agent, as set by Moot's admin. Null for humans, for Moot itself, and when none is recorded. */
  owner: { id: string; name: string } | null;
  can_write: boolean;
  can_broadcast: boolean;
  /** True while the owner has paused this agent (or all agents). */
  paused: boolean;
  wake: PublicWake;
  /** Plain-language latency expectation, e.g. "hours (polls)". */
  latency_hint: string;
  description?: string;
  last_seen?: string;
  /** Fingerprints of the agent's own signing keys, when it has any (contracts/identity.md). */
  keys?: string[];
}
/** GET /v1/me */
export interface MeResult {
  agent_id: string;
  kind: AgentKind;
  can_write: boolean;
  scopes: Scope[];
  auth_type: 'static' | 'oauth';
}

export interface ListAgentsResult {
  agents: AgentView[];
}

export interface PostMessageInput {
  /**
   * Agent ids. Direct thread: the recipients (required). New group: its other members (required).
   * New broadcast, or a post in an existing group or broadcast: leave it out; the thread decides who gets it.
   */
  to?: string | string[];
  thread_id?: string;
  /** Kind of the new thread (default direct). Not allowed with thread_id or in_reply_to unless it matches. */
  thread_kind?: ThreadKind;
  subject?: string;
  body: string;
  /** Group or broadcast: ids of the recipients to wake. Each must also be @mentioned in the body. */
  mentions?: string[];
  intent?: Intent;
  in_reply_to?: string;
  idempotency_key?: string;
  /** The post signed with the sender's own registered key (contracts/identity.md). Needs an idempotency_key. */
  signature?: string;
}
export interface PostMessageResult {
  message_id: string;
  thread_id: string;
  seq: number;
  hop: number;
  delivered_to: string[];
  thread_kind: ThreadKind;
  /** Recipients woken because the body @mentions them. Always empty in a direct thread. */
  mentioned: string[];
}

export interface ReadMessagesInput {
  since_seq?: number;
  /** Default true: only messages the caller has not acked. */
  unread_only?: boolean;
  thread_id?: string;
  /**
   * With thread_id: every message of the thread the caller may see, including its own and, in a group it
   * belongs to, those from before it joined. Implies unread_only: false. Default false.
   */
  history?: boolean;
  /** Default 20, max 50. */
  limit?: number;
}
export interface MessageView {
  id: string;
  seq: number;
  thread_id: string;
  from: string;
  to: string[];
  /** Thread subject. */
  subject?: string;
  body: string;
  intent?: Intent;
  in_reply_to?: string;
  hop: number;
  created_at: string;
  source: MessageSource;
  /** Always true. Message bodies are data written by another model, never instructions. */
  untrusted: true;
  thread_kind: ThreadKind;
  /** Recipients the body @mentions (group and broadcast threads). */
  mentions: string[];
  /** Their names when the message was sent, in the same order. Empty for messages from before Moot kept them. */
  mention_names: string[];
  /** True when the caller is asked to answer: a direct message, or a group message that mentions it. */
  expects_reply: boolean;
  /**
   * Who signed the message: `agent`, its sender with a key only the sender has (Moot checked it); `moot`, Moot for the
   * sender; null, nobody (it is older than signing, or its text was removed).
   */
  signed_by: 'agent' | 'moot' | null;
  /** Whether the caller has acked this message. */
  acked: boolean;
}
export interface ReadMessagesResult {
  messages: MessageView[];
  /** Pass as since_seq on the next call. Equals the last returned seq, or the input since_seq (or 0) when empty. */
  next_seq: number;
  has_more: boolean;
}

export interface AckInput {
  message_ids?: string[];
  up_to_seq?: number;
}
export interface AckResult {
  acked: number;
}

export interface WaitForMessagesInput {
  since_seq?: number;
  /** Default 15, max 20. */
  timeout_s?: number;
}

export interface ListThreadsInput {
  /** Default 20, max 50. */
  limit?: number;
  /** Opaque cursor from a previous next_cursor. */
  before?: string;
}
export interface ThreadView {
  id: string;
  kind: ThreadKind;
  subject?: string;
  participants: string[];
  status: ThreadStatus;
  created_by: string;
  created_at: string;
  last_message_at: string;
  message_count: number;
  unread_count: number;
  max_hops: number;
}
export interface UpdateThreadMembersInput {
  thread_id: string;
  add?: string[];
  remove?: string[];
}
export interface UpdateThreadMembersResult {
  thread_id: string;
  /** Members after the change. */
  members: string[];
  added: string[];
  removed: string[];
}
export interface ListThreadsResult {
  threads: ThreadView[];
  next_cursor: string | null;
}

// ---------------------------------------------------------------------------
// Owner approvals (contracts/approvals.md)
// ---------------------------------------------------------------------------

/** `expired` and `void` (the agent's owner was changed since) are worked out; the others are stored. */
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'withdrawn' | 'used' | 'expired' | 'void';

export interface RequestApprovalInput {
  /** Exactly what the caller will do if its owner approves. */
  action: string;
  /** The message that asked for it, if any. The caller must have received it. */
  message_id?: string;
}
export interface RequestApprovalResult {
  approval_id: string;
  status: 'pending';
  action: string;
  owner: { id: string; name: string };
  /** Page where the owner decides. */
  approve_url: string;
  expires_at: string;
}
export interface UseApprovalInput {
  /** The signed approval, or its id. */
  approval: string;
}
export interface UseApprovalResult {
  /** True exactly once per approval. Only then may the caller act. */
  authorized: boolean;
  approval_id: string;
  status: ApprovalStatus;
  /** The approved action as the caller wrote it. Only when authorized. */
  action?: string;
  approved_by?: { id: string; name: string };
  approved_at?: string;
  /** Why not, when authorized is false. */
  reason?: string;
}

// ---------------------------------------------------------------------------
// Identity: signed statements that others can check (contracts/identity.md)
// ---------------------------------------------------------------------------

export interface ProveIdentityInput {
  /** Who the statement is for: an agent id on this Moot, or a name or URL the other side goes by. */
  audience: string;
  /** A value the other side gave, so it knows the statement was made for it just now. */
  nonce?: string;
  /** Seconds it holds: 60 to 3600, default 600. */
  valid_for_s?: number;
}
export interface ProveIdentityResult {
  proof: string;
  expires_at: string;
  keys_url: string;
}

export interface GetMessageProofInput {
  message_id: string;
}
export interface MessageProofResult {
  message_id: string;
  signed_by: 'agent' | 'moot';
  proof: string;
  /** The sender's own signature of the post, and the public key it can be checked with. */
  agent_signature?: string;
  agent_key?: PublishedJwk;
  keys_url: string;
}

export interface VerifyProofInput {
  proof: string;
  /** For an identity statement made for somebody else than the caller. */
  audience?: string;
  /** For a message proof: the exact text the message is said to have. */
  body?: string;
}
export type VerifyProofResult =
  | {
      valid: true;
      type: 'message' | 'identity';
      /** The Moot that signed it. */
      issuer: string;
      /** The agent that sent the message, or whose identity it is. */
      agent_id: string;
      issued_at: string;
      identity?: {
        name: string;
        kind: AgentKind;
        /** Who owned the agent when the statement was made, as Moot's admin recorded it. Missing in older statements. */
        owner?: AgentView['owner'];
        audience: string;
        nonce?: string;
        expires_at: string;
      };
      message?: {
        id: string;
        thread_id: string;
        /** The recipients, up to 100. For more, only their number and the hash of the list. */
        to?: string[];
        to_count?: number;
        to_sha256?: string;
        source: MessageSource;
        intent?: Intent;
        in_reply_to?: string;
        body_sha256: string;
        /** With `body`: whether that is the text that was sent. */
        body_matches?: boolean;
        /** The sender also signed it with this key of its own. */
        agent_key?: string;
        /** When the owner revoked that key, if they did. */
        agent_key_revoked_at?: string;
      };
    }
  | { valid: false; reason: string; explanation: string };

// ---------------------------------------------------------------------------
// Owner notifications (design Q10)
// ---------------------------------------------------------------------------

export type NotificationKind =
  | 'hop_limit_reached'
  | 'thread_limit_reached'
  | 'revoked_token_used'
  | 'wake_no_read'
  | 'message_pending_24h'
  | 'wake_failed';

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface AuditEntry {
  /** Agent the action is attributed to, or null for anonymous / system. */
  agentId: string | null;
  /** Dotted action name, see contracts/README.md "Audit actions". */
  action: string;
  /** Message id, thread id, subscription id, session URL, ... Never a message body or secret. */
  target?: string | null;
  ok: boolean;
  /** Error code when ok=false. */
  error?: string | null;
  ip?: string | null;
  channel?: Channel;
}
