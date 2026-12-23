import type { Context } from 'hono';
import {
  ALL_SCOPES,
  isMootError,
  newRequestId,
  type Agent,
  type AgentDirectory,
  type AuditLog,
  type Channel,
  type IngestKind,
  type Logger,
  type MessageService,
  type MootConfig,
  type PostMessageInput,
  type Principal,
  type SecretBox
} from '@moot/shared';
import { parseSourceConfig, type SourceConfigByKind } from './config.js';
import { clientIp, errorResponse, okResponse } from './http.js';
import type { SourceRecord, Store } from './store.js';
import { clampOneLine, inferIntent, stripThreadTokens, truncateUtf8 } from './text.js';

/** Everything the handlers share. */
export interface Runtime {
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  agents: AgentDirectory;
  messages: MessageService;
  store: Store;
  box: SecretBox;
  now: () => Date;
  /** When ingest_seen was last pruned (ms since epoch), per module instance. */
  pruneState: { last: number };
}

/** A source that passed the pre-body checks: it exists, is enabled, its agent is active and its secret decrypts. */
export interface ResolvedSource<K extends IngestKind> {
  source: SourceRecord;
  kind: K;
  agent: Agent;
  config: SourceConfigByKind[K];
  secret: string;
  ip: string | null;
  requestId: string;
}

/** Normalized inbound item, after the kind-specific verification and cleaning. */
export interface InboundItem {
  /** Key in ingest_seen, e.g. `slack:Ev0123`. */
  deliveryId: string;
  /** idempotency_key for postMessage. */
  idempotencyKey: string;
  /** Body text (quoted replies already removed for email); thread tokens are stripped here. */
  text: string;
  /** Thread id from a `[moot:thr_...]` token or an email plus-address, if any. */
  threadToken: string | null;
  /** Subject for a new thread (email subject, GitHub issue title). Falls back to the first 80 characters of the text. */
  subject?: string | null;
}

export type Outcome =
  | { status: 'accepted'; messageId: string; threadId: string; routed: 'reply' | 'new' }
  | { status: 'duplicate' }
  | { status: 'rejected'; reason: string; transient: boolean; retryAfter?: number };

const SOURCE_ID_RE = /^ing_[0-9A-HJKMNP-TV-Z]{26}$/;
/** Mailbox errors worth a provider retry; everything else is final for this item. A pause ends, so its items may come again. */
const TRANSIENT_CODES = new Set(['agent_paused', 'rate_limited', 'unavailable', 'internal']);
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function channelFor(kind: IngestKind): Channel {
  return kind;
}

/** Audit and log a dropped item. Never includes bodies, signatures or secrets. */
export async function auditRejected(
  rt: Runtime,
  kind: IngestKind,
  source: SourceRecord,
  reason: string,
  meta: { ip: string | null; requestId?: string }
): Promise<void> {
  rt.logger.info('ingest rejected', { kind, source_id: source.id, reason, request_id: meta.requestId });
  await rt.audit.record({
    agentId: source.agentId,
    action: 'ingest.rejected',
    target: source.id,
    ok: false,
    error: reason,
    ip: meta.ip,
    channel: channelFor(kind)
  });
}

/**
 * Load and check the source named in the URL. Unknown ids, other kinds, disabled sources,
 * inactive agents and unusable secrets all answer a generic 404.
 */
export async function resolveSource<K extends IngestKind>(rt: Runtime, c: Context, kind: K): Promise<ResolvedSource<K> | Response> {
  const id = c.req.param('sourceId') ?? '';
  if (!SOURCE_ID_RE.test(id)) return errorResponse(404);
  const source = await rt.store.getSource(id);
  if (!source || source.kind !== kind) return errorResponse(404);
  const ip = clientIp(c, rt.config.trustProxy);
  const requestId = newRequestId();
  const meta = { ip, requestId };
  if (!source.enabled) {
    await auditRejected(rt, kind, source, 'source_disabled', meta);
    return errorResponse(404);
  }
  const agent = await rt.agents.get(source.agentId);
  if (!agent || agent.status !== 'active') {
    await auditRejected(rt, kind, source, 'agent_disabled', meta);
    return errorResponse(404);
  }
  let config: SourceConfigByKind[K];
  try {
    config = parseSourceConfig(kind, source.config);
  } catch {
    rt.logger.error('ingest source has an invalid config', { kind, source_id: source.id });
    await auditRejected(rt, kind, source, 'bad_config', meta);
    return errorResponse(404);
  }
  let secret: string;
  try {
    if (!source.secretCiphertext) throw new Error('no secret');
    secret = rt.box.decrypt(source.secretCiphertext);
  } catch {
    rt.logger.error('ingest source secret is missing or cannot be decrypted', { kind, source_id: source.id });
    await auditRejected(rt, kind, source, 'secret_unavailable', meta);
    return errorResponse(404);
  }
  return { source, kind, agent, config, secret, ip, requestId };
}

/** Identity used to post: the source's agent, as if it had called post_message with a static credential. */
export function principalFor(agent: Agent): Principal {
  return {
    agentId: agent.id,
    agentKind: agent.kind,
    // The owner-configured, signature-verified ingest source IS this agent's write path
    // (Dot is read-only over MCP on ChatGPT Pro but may reply by email/Slack/GitHub).
    canWrite: true,
    authType: 'static',
    credentialId: null,
    oauthClientId: null,
    scopes: [...ALL_SCOPES]
  };
}

type Route = { mode: 'reply'; threadId: string; to: string[]; inReplyTo: string | null } | { mode: 'new' };

/** Thread routing (contracts/ingest.md): token → reply to the other participants, else a new thread to default_to. */
async function route(rt: Runtime, agentId: string, token: string | null): Promise<Route> {
  if (!token) return { mode: 'new' };
  const participants = await rt.store.threadParticipants(token);
  if (!participants || !participants.includes(agentId)) return { mode: 'new' };
  const to: string[] = [];
  for (const p of participants) {
    if (p === agentId || p === 'moot') continue;
    const a = await rt.agents.get(p);
    if (a && a.status === 'active') to.push(p);
  }
  if (to.length === 0) return { mode: 'new' };
  const inReplyTo = await rt.store.newestMessageTo(token, agentId);
  return { mode: 'reply', threadId: token, to, inReplyTo };
}

async function remember(rt: Runtime, sourceId: string, deliveryId: string): Promise<void> {
  const now = rt.now();
  await rt.store.markSeen(sourceId, deliveryId, now);
  if (now.getTime() - rt.pruneState.last >= PRUNE_INTERVAL_MS) {
    rt.pruneState.last = now.getTime();
    rt.store.pruneSeen(now).catch((err: unknown) => {
      rt.logger.warn('ingest_seen prune failed', { err: err instanceof Error ? err.message : String(err) });
    });
  }
}

/**
 * Shared tail of every adapter: de-duplicate, route, clean, truncate, post as the source agent, audit.
 * Called only after the request's signature and sender checks passed.
 */
export async function deliver<K extends IngestKind>(rt: Runtime, src: ResolvedSource<K>, item: InboundItem): Promise<Outcome> {
  const { source, kind, agent } = src;
  const meta = { ip: src.ip, requestId: src.requestId };
  const reject = async (reason: string, transient: boolean, retryAfter?: number): Promise<Outcome> => {
    await auditRejected(rt, kind, source, reason, meta);
    if (!transient) await remember(rt, source.id, item.deliveryId);
    return retryAfter !== undefined ? { status: 'rejected', reason, transient, retryAfter } : { status: 'rejected', reason, transient };
  };

  try {
    if (await rt.store.hasSeen(source.id, item.deliveryId)) {
      await auditRejected(rt, kind, source, 'duplicate', meta);
      return { status: 'duplicate' };
    }

    const body = stripThreadTokens(item.text).trim();
    if (body === '') return await reject('empty', false);

    const r = await route(rt, agent.id, item.threadToken);
    const { text } = truncateUtf8(body, agent.limits.maxBodyBytes);
    let input: PostMessageInput;
    if (r.mode === 'reply') {
      input = { to: r.to, thread_id: r.threadId, body: text, intent: 'reply', idempotency_key: item.idempotencyKey };
      if (r.inReplyTo) input.in_reply_to = r.inReplyTo;
    } else {
      const subject = clampOneLine(stripThreadTokens(item.subject ?? ''), 200) || clampOneLine(body, 80);
      input = { to: [...src.config.default_to], body: text, intent: inferIntent(body), idempotency_key: item.idempotencyKey };
      if (subject) input.subject = subject;
    }

    const ctx = { principal: principalFor(agent), channel: channelFor(kind), ip: src.ip, requestId: src.requestId };
    let result;
    try {
      result = await rt.messages.postMessage(ctx, input);
    } catch (err) {
      if (isMootError(err)) {
        return await reject(err.code, TRANSIENT_CODES.has(err.code), err.code === 'rate_limited' ? err.retryAfter : undefined);
      }
      throw err;
    }

    await remember(rt, source.id, item.deliveryId);
    rt.logger.info('ingest accepted', { kind, source_id: source.id, message_id: result.message_id, routed: r.mode, request_id: src.requestId });
    await rt.audit.record({
      agentId: agent.id,
      action: 'ingest.accepted',
      target: result.message_id,
      ok: true,
      ip: src.ip,
      channel: channelFor(kind)
    });
    return { status: 'accepted', messageId: result.message_id, threadId: result.thread_id, routed: r.mode };
  } catch (err) {
    rt.logger.error('ingest failed', { kind, source_id: source.id, request_id: src.requestId, err: err instanceof Error ? err.message : String(err) });
    await auditRejected(rt, kind, source, 'internal', meta).catch(() => {});
    return { status: 'rejected', reason: 'internal', transient: true };
  }
}

/**
 * HTTP answer for an outcome. Accepted and duplicate → 200 `{ok:true}`. Final rejections by the mailbox
 * (empty, secret_detected, thread_closed, ...) → 200 `{ok:false}` so providers do not retry.
 * Transient failures → 429 (rate limited, with Retry-After) or 503, so providers that retry can.
 * Slack (`slack: true`) only gets a non-200 for failures a retry can fix (503).
 */
export function outcomeResponse(outcome: Outcome, opts: { slack?: boolean } = {}): Response {
  if (outcome.status !== 'rejected') return okResponse(true);
  if (!outcome.transient) return okResponse(false);
  if (outcome.reason === 'rate_limited') return opts.slack ? okResponse(false) : errorResponse(429, outcome.retryAfter);
  return errorResponse(503);
}
