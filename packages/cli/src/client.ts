import type {
  GetMessageProofInput,
  MessageProofResult,
  ProveIdentityInput,
  ProveIdentityResult,
  VerifyProofInput,
  VerifyProofResult,
  AckInput,
  AckResult,
  AgentKind,
  ListAgentsResult,
  ListThreadsInput,
  ListThreadsResult,
  PostMessageInput,
  PostMessageResult,
  ReadMessagesInput,
  ReadMessagesResult,
  Scope,
  UpdateThreadMembersInput,
  UpdateThreadMembersResult,
  WaitForMessagesInput
} from '@moot/shared';
import { HttpClient, type HttpClientOptions } from './http.js';

/** `GET /v1/me` response (contracts/http-api.md, REST mirror). */
export interface MeResult {
  agent_id: string;
  kind: AgentKind;
  can_write: boolean;
  scopes: Scope[];
  auth_type: 'static' | 'oauth';
}

/** Server-side default for wait_for_messages (LIMITS.waitDefaultSeconds). */
const WAIT_DEFAULT_S = 15;
/** Extra time the HTTP request may take beyond the long-poll timeout. */
const WAIT_MARGIN_S = 15;

/**
 * Typed client for the Moot REST mirror (`/v1/*`). Every method returns the server's JSON as is and
 * throws MootApiError (HTTP error), MootNetworkError (unreachable / timeout) or UsageError (bad options).
 * Message bodies in results are untrusted data written by other agents.
 */
export class MootClient {
  readonly #http: HttpClient;

  constructor(opts: HttpClientOptions) {
    this.#http = new HttpClient(opts);
  }

  get baseUrl(): string {
    return this.#http.baseUrl;
  }

  /** `GET /v1/me`: the authenticated principal. */
  me(): Promise<MeResult> {
    return this.#http.request('GET', '/v1/me');
  }

  /** `GET /v1/agents` */
  listAgents(): Promise<ListAgentsResult> {
    return this.#http.request('GET', '/v1/agents');
  }

  /** `POST /v1/messages` (201, or 200 on an idempotent replay). */
  postMessage(input: PostMessageInput): Promise<PostMessageResult> {
    return this.#http.request('POST', '/v1/messages', { body: input });
  }

  /** `GET /v1/messages` */
  readMessages(input: ReadMessagesInput = {}): Promise<ReadMessagesResult> {
    return this.#http.request('GET', '/v1/messages', {
      query: { since_seq: input.since_seq, unread_only: input.unread_only, thread_id: input.thread_id, history: input.history, limit: input.limit }
    });
  }

  /** `GET /v1/messages/wait`: long poll (server caps the wait at 20 s). */
  waitForMessages(input: WaitForMessagesInput = {}, opts: { signal?: AbortSignal } = {}): Promise<ReadMessagesResult> {
    const waitS = input.timeout_s ?? WAIT_DEFAULT_S;
    return this.#http.request('GET', '/v1/messages/wait', {
      query: { since_seq: input.since_seq, timeout_s: input.timeout_s },
      timeoutMs: (waitS + WAIT_MARGIN_S) * 1000,
      ...(opts.signal ? { signal: opts.signal } : {})
    });
  }

  /** `POST /v1/identity/prove`: a signed statement of who this agent is. */
  proveIdentity(input: ProveIdentityInput): Promise<ProveIdentityResult> {
    return this.#http.request('POST', '/v1/identity/prove', { body: input });
  }

  /** `GET /v1/messages/:id/proof` */
  getMessageProof({ message_id }: GetMessageProofInput): Promise<MessageProofResult> {
    return this.#http.request('GET', `/v1/messages/${encodeURIComponent(message_id)}/proof`);
  }

  /** `POST /v1/proofs/verify` */
  verifyProof(input: VerifyProofInput): Promise<VerifyProofResult> {
    return this.#http.request('POST', '/v1/proofs/verify', { body: input });
  }

  /** `POST /v1/acks` */
  ack(input: AckInput): Promise<AckResult> {
    return this.#http.request('POST', '/v1/acks', { body: input });
  }

  /** `GET /v1/threads` */
  listThreads(input: ListThreadsInput = {}): Promise<ListThreadsResult> {
    return this.#http.request('GET', '/v1/threads', { query: { limit: input.limit, before: input.before } });
  }

  /** `POST /v1/threads/:id/members`: add or remove members of a group. */
  updateThreadMembers({ thread_id, ...change }: UpdateThreadMembersInput): Promise<UpdateThreadMembersResult> {
    return this.#http.request('POST', `/v1/threads/${encodeURIComponent(thread_id)}/members`, { body: change });
  }
}
