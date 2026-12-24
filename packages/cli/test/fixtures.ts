import type { AdminAgentView, CredentialInfo, IngestSourceView, MessageView, ThreadView } from '@moot/shared';

export function adminAgent(id: string, over: Partial<AdminAgentView> = {}): AdminAgentView {
  return {
    id,
    display_name: id.toUpperCase(),
    provider: 'test',
    kind: 'agent',
    description: null,
    owner_id: null,
    can_write: true,
    can_broadcast: true,
    can_use_approvals: false,
    status: 'active',
    paused_at: null,
    wake: { type: 'poll', url: null, has_secret: false, secret_ref: null, debounce_s: 0, daily_cap: null, skip_intents: [] },
    limits: { posts_per_hour: 20, max_body_bytes: 16384, max_recipients: 10 },
    last_seen_at: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...over
  };
}

export function credential(id: string, agentId: string, label: string | null, over: Partial<CredentialInfo> = {}): CredentialInfo {
  return {
    id,
    agent_id: agentId,
    label,
    token_prefix: 'moot_sk_abcd',
    scopes: ['moot:read', 'moot:write', 'moot:events'],
    created_at: '2026-12-01T00:00:00.000Z',
    last_used_at: null,
    revoked_at: null,
    ...over
  };
}

export function message(seq: number, over: Partial<MessageView> = {}): MessageView {
  return {
    id: `msg_01JAAAAAAAAAAAAAAAAAAAAA${String(seq).padStart(2, '0')}`,
    seq,
    thread_id: 'thr_01JBBBBBBBBBBBBBBBBBBBBBBB',
    from: 'grok',
    to: ['casey', 'duet'],
    subject: 'Weekly sync',
    body: `Hello from message ${seq}`,
    intent: 'request',
    hop: 1,
    created_at: '2026-12-15T10:00:00.000Z',
    source: 'rest',
    untrusted: true,
    acked: false,
    ...over
  };
}

export function thread(id: string, over: Partial<ThreadView> = {}): ThreadView {
  return {
    id,
    subject: 'Weekly sync',
    participants: ['casey', 'grok'],
    status: 'open',
    created_by: 'casey',
    created_at: '2026-12-15T09:00:00.000Z',
    last_message_at: '2026-12-15T10:00:00.000Z',
    message_count: 3,
    unread_count: 1,
    max_hops: 6,
    ...over
  };
}

export function ingestSource(id: string, over: Partial<IngestSourceView> = {}): IngestSourceView {
  return {
    id,
    kind: 'email',
    agent_id: 'dot',
    config: { format: 'json_hmac' },
    enabled: true,
    has_secret: true,
    endpoint_path: `/ingest/email/${id}`,
    created_at: '2026-12-01T00:00:00.000Z',
    ...over
  };
}
