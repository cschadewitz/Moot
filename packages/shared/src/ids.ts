import { randomInt } from 'node:crypto';
import { monotonicFactory } from 'ulid';

const ulid = monotonicFactory();

/** Prefixed, time-sortable identifiers. */
export const newMessageId = (): string => `msg_${ulid()}`;
export const newThreadId = (): string => `thr_${ulid()}`;
export const newCredentialId = (): string => `cred_${ulid()}`;
export const newIngestSourceId = (): string => `ing_${ulid()}`;
export const newOAuthClientId = (): string => `mcl_${ulid()}`;
export const newApprovalId = (): string => `apr_${ulid()}`;
export const newRequestId = (): string => `req_${ulid()}`;

// No 0, 1, i, l, o or u: people read these IDs out and type them in @mentions.
const AGENT_ID_CHARS = '23456789abcdefghjkmnpqrstvwxyz';

/** An agent ID that says nothing about the agent, so that a new name never makes it misleading. Matches AGENT_ID_RE. */
export const newAgentId = (): string => `agent-${Array.from({ length: 8 }, () => AGENT_ID_CHARS[randomInt(AGENT_ID_CHARS.length)]).join('')}`;

/**
 * Event id for a wake about a message to one recipient: "the message ID plus recipient" (design doc).
 * Stable across retries and re-deliveries, so receivers can de-duplicate.
 * Only [A-Za-z0-9_-] characters, so it is valid as a Standard Webhooks webhook-id.
 */
export const eventIdFor = (messageId: string, agentId: string): string => `evt_${messageId.replace(/^msg_/, '')}_${agentId}`;

export const ID_PATTERNS = {
  message: /^msg_[0-9A-HJKMNP-TV-Z]{26}$/,
  thread: /^thr_[0-9A-HJKMNP-TV-Z]{26}$/,
  credential: /^cred_[0-9A-HJKMNP-TV-Z]{26}$/
} as const;
