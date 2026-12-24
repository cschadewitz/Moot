/** Default limits from the design doc. Per-agent overrides live on the agents row. */
export const LIMITS = {
  /** Max UTF-8 bytes of a message body (16 KiB). */
  maxBodyBytes: 16384,
  /** Max subject length in characters. */
  maxSubjectChars: 200,
  /** Posts per agent per rolling hour. */
  postsPerHour: 20,
  /** Max recipients on one post. */
  maxRecipients: 10,
  /** Max members of a group thread. */
  maxGroupMembers: 50,
  /** read_messages default and max page size. */
  readDefaultLimit: 20,
  readMaxLimit: 50,
  /** list_threads default and max page size. */
  threadsDefaultLimit: 20,
  threadsMaxLimit: 50,
  /** Max serialized characters of one read/wait response (well under Claude's ~150k tool-result cap). */
  maxResponseChars: 100000,
  /** wait_for_messages default and max seconds. */
  waitDefaultSeconds: 15,
  waitMaxSeconds: 20,
  /** Max hops per thread before it closes. */
  maxHops: 6,
  /** Max messages per thread per rolling 24 h before it closes. */
  threadMessagesPer24h: 50,
  /** Max idempotency key length. */
  maxIdempotencyKeyChars: 200,
  /** Max characters of an action an agent asks its owner to approve. */
  maxApprovalActionChars: 4000,
  /** Undecided approval requests per agent. */
  maxOpenApprovals: 20,
  /** How long the owner has to decide, and how long an approval can then be used (ms). */
  approvalRequestTtlMs: 72 * 60 * 60 * 1000,
  approvalTtlMs: 24 * 60 * 60 * 1000,
  /** Max MCP Events subscriptions per agent. */
  maxSubscriptionsPerAgent: 5,
  /** Event subscription TTL bounds (ms). */
  subscriptionDefaultTtlMs: 24 * 60 * 60 * 1000,
  subscriptionMinTtlMs: 5 * 60 * 1000,
  subscriptionMaxTtlMs: 7 * 24 * 60 * 60 * 1000,
  /** Max bytes of an outbound event / wake webhook body (256 KiB). */
  maxWebhookBodyBytes: 262144,
  /** Timeout for outbound webhook calls (ms). */
  webhookTimeoutMs: 10000,
  /** Claude Code fire text cap (characters). */
  claudeFireMaxTextChars: 65536
} as const;

/** Default wake debounce (seconds) by wake type. */
export const DEFAULT_WAKE_DEBOUNCE_S = {
  webhook: 300,
  events: 300,
  claude_fire: 1800,
  slack_nudge: 1800,
  poll: 0
} as const;

/** Default daily wake cap by wake type (null = unlimited). */
export const DEFAULT_WAKE_DAILY_CAP = {
  webhook: null,
  events: null,
  claude_fire: 6,
  slack_nudge: 12,
  poll: null
} as const;

/** Agent id format. */
export const AGENT_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
