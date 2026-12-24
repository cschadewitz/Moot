import type {
  AdminAgentView,
  AdminListThreadsQuery,
  AdminThreadDetail,
  AgentHealth,
  AgentKeyInfo,
  AuditRow,
  CreateAgentInput,
  CreateIngestSourceInput,
  CredentialInfo,
  IngestSourceView,
  IssuedCredential,
  ListThreadsResult,
  MessageStats,
  OAuthClientView,
  PurgeResult,
  Scope,
  SettingsChange,
  SettingView,
  SigningKeyInfo,
  ThreadView,
  UpdateAgentInput,
  WakeConfigInput,
  WakeOutboxRow
} from '@moot/shared';
import { HttpClient, type HttpClientOptions } from './http.js';

/**
 * Agent view returned by create and set-wake. When core generates a webhook secret it returns it once as
 * `generated_secret` (contracts/http-api.md, admin validation rules).
 */
export type AdminAgentWithSecret = AdminAgentView & { generated_secret?: string };

/** Ingest source returned by create; `secret` is present once when Moot generated it. */
export type CreatedIngestSource = IngestSourceView & { secret?: string };

export interface UpdateIngestSourceInput {
  enabled?: boolean;
  config?: Record<string, unknown>;
  secret?: string;
}

export interface AuditQuery {
  limit?: number;
  agent_id?: string;
  action?: string;
  before_id?: number;
}

export interface WakesQuery {
  limit?: number;
  agent_id?: string;
  status?: string;
}

export interface SettingsChangesQuery {
  limit?: number;
  before_id?: number;
  target_type?: 'setting' | 'agent';
  target?: string;
}

const seg = (s: string): string => encodeURIComponent(s);

/**
 * Typed client for the admin API (`/admin/v1/*`, bearer = MOOT_ADMIN_TOKEN). Methods return the server's JSON
 * as is (list endpoints keep their envelope, e.g. `{ agents: [...] }`).
 */
export class MootAdminClient {
  readonly #http: HttpClient;

  constructor(opts: HttpClientOptions) {
    this.#http = new HttpClient(opts);
  }

  get baseUrl(): string {
    return this.#http.baseUrl;
  }

  // Agents ------------------------------------------------------------------

  listAgents(): Promise<{ agents: AdminAgentView[] }> {
    return this.#http.request('GET', '/admin/v1/agents');
  }

  getAgent(id: string): Promise<AdminAgentView> {
    return this.#http.request('GET', `/admin/v1/agents/${seg(id)}`);
  }

  createAgent(input: CreateAgentInput): Promise<AdminAgentWithSecret> {
    return this.#http.request('POST', '/admin/v1/agents', { body: input });
  }

  updateAgent(id: string, input: UpdateAgentInput): Promise<AdminAgentView> {
    return this.#http.request('PATCH', `/admin/v1/agents/${seg(id)}`, { body: input });
  }

  setWake(id: string, input: WakeConfigInput): Promise<AdminAgentWithSecret> {
    return this.#http.request('PUT', `/admin/v1/agents/${seg(id)}/wake`, { body: input });
  }

  // Credentials -------------------------------------------------------------

  issueCredential(agentId: string, input: { scopes?: Scope[]; label?: string | null } = {}): Promise<IssuedCredential> {
    return this.#http.request('POST', `/admin/v1/agents/${seg(agentId)}/credentials`, { body: input });
  }

  listCredentials(agentId?: string): Promise<{ credentials: CredentialInfo[] }> {
    return this.#http.request('GET', '/admin/v1/credentials', { query: { agent_id: agentId } });
  }

  revokeCredential(credentialId: string): Promise<CredentialInfo> {
    return this.#http.request('DELETE', `/admin/v1/credentials/${seg(credentialId)}`);
  }

  // Signing keys -------------------------------------------------------------

  listSigningKeys(): Promise<{ keys: SigningKeyInfo[] }> {
    return this.#http.request('GET', '/admin/v1/signing-keys');
  }

  rotateSigningKey(): Promise<SigningKeyInfo> {
    return this.#http.request('POST', '/admin/v1/signing-keys/rotate', { body: {} });
  }

  revokeSigningKey(kid: string): Promise<SigningKeyInfo> {
    return this.#http.request('DELETE', `/admin/v1/signing-keys/${seg(kid)}`);
  }

  listAgentKeys(agentId?: string): Promise<{ keys: AgentKeyInfo[] }> {
    return this.#http.request('GET', '/admin/v1/agent-keys', { query: { agent_id: agentId } });
  }

  addAgentKey(agentId: string, input: { registration: string; label?: string | null }): Promise<AgentKeyInfo> {
    return this.#http.request('POST', `/admin/v1/agents/${seg(agentId)}/keys`, { body: input });
  }

  revokeAgentKey(kid: string): Promise<AgentKeyInfo> {
    return this.#http.request('DELETE', `/admin/v1/agent-keys/${seg(kid)}`);
  }

  // Settings, statistics, health --------------------------------------------

  listSettings(): Promise<{ settings: SettingView[] }> {
    return this.#http.request('GET', '/admin/v1/settings');
  }

  /** Change some settings; null resets a key to its default. Returns every setting. */
  updateSettings(patch: Record<string, unknown>): Promise<{ settings: SettingView[] }> {
    return this.#http.request('PATCH', '/admin/v1/settings', { body: patch });
  }

  listSettingsChanges(q: SettingsChangesQuery = {}): Promise<{ changes: SettingsChange[] }> {
    return this.#http.request('GET', '/admin/v1/settings/changes', {
      query: { limit: q.limit, before_id: q.before_id, target_type: q.target_type, target: q.target }
    });
  }

  /** `days`: a number of days, or 'all' for all time (server default 30). */
  getStats(days?: number | 'all'): Promise<MessageStats> {
    return this.#http.request('GET', '/admin/v1/stats', { query: { days } });
  }

  listAgentHealth(): Promise<{ agents: AgentHealth[] }> {
    return this.#http.request('GET', '/admin/v1/health/agents');
  }

  // Audit, wakes, threads, purge ---------------------------------------------

  listAudit(q: AuditQuery = {}): Promise<{ entries: AuditRow[] }> {
    return this.#http.request('GET', '/admin/v1/audit', {
      query: { limit: q.limit, agent_id: q.agent_id, action: q.action, before_id: q.before_id }
    });
  }

  listWakes(q: WakesQuery = {}): Promise<{ wakes: WakeOutboxRow[] }> {
    return this.#http.request('GET', '/admin/v1/wakes', { query: { limit: q.limit, agent_id: q.agent_id, status: q.status } });
  }

  listThreads(q: AdminListThreadsQuery = {}): Promise<ListThreadsResult> {
    return this.#http.request('GET', '/admin/v1/threads', {
      query: { limit: q.limit, before: q.before, status: q.status, kind: q.kind, agent_id: q.agent_id }
    });
  }

  getThread(threadId: string): Promise<AdminThreadDetail> {
    return this.#http.request('GET', `/admin/v1/threads/${seg(threadId)}`);
  }

  closeThread(threadId: string, reason?: string): Promise<ThreadView> {
    return this.#http.request('POST', `/admin/v1/threads/${seg(threadId)}/close`, { body: reason === undefined ? {} : { reason } });
  }

  reopenThread(threadId: string): Promise<ThreadView> {
    return this.#http.request('POST', `/admin/v1/threads/${seg(threadId)}/reopen`, { body: {} });
  }

  purge(): Promise<PurgeResult> {
    return this.#http.request('POST', '/admin/v1/purge', { body: {} });
  }

  // OAuth clients -----------------------------------------------------------

  listOAuthClients(): Promise<{ clients: OAuthClientView[] }> {
    return this.#http.request('GET', '/admin/v1/oauth/clients');
  }

  /** Bind a client to an agent, or unbind it with null. */
  bindOAuthClient(clientId: string, agentId: string | null): Promise<OAuthClientView> {
    return this.#http.request('PUT', `/admin/v1/oauth/clients/${seg(clientId)}/agent`, { body: { agent_id: agentId } });
  }

  /** Take one agent away from a client; its other agents keep working. */
  disconnectOAuthClient(clientId: string, agentId: string): Promise<OAuthClientView> {
    return this.#http.request('DELETE', `/admin/v1/oauth/clients/${seg(clientId)}/agents/${seg(agentId)}`);
  }

  async deleteOAuthClient(clientId: string): Promise<void> {
    await this.#http.request('DELETE', `/admin/v1/oauth/clients/${seg(clientId)}`);
  }

  // Ingest sources ----------------------------------------------------------

  listIngestSources(): Promise<{ sources: IngestSourceView[] }> {
    return this.#http.request('GET', '/admin/v1/ingest-sources');
  }

  createIngestSource(input: CreateIngestSourceInput): Promise<CreatedIngestSource> {
    return this.#http.request('POST', '/admin/v1/ingest-sources', { body: input });
  }

  updateIngestSource(id: string, input: UpdateIngestSourceInput): Promise<IngestSourceView> {
    return this.#http.request('PATCH', `/admin/v1/ingest-sources/${seg(id)}`, { body: input });
  }

  async deleteIngestSource(id: string): Promise<void> {
    await this.#http.request('DELETE', `/admin/v1/ingest-sources/${seg(id)}`);
  }
}
