import type { Context } from 'hono';
import { BODY_LIMITS, decodeUtf8, errorResponse, isRecord, okResponse, parseJsonObject, readRawBody } from './http.js';
import { auditRejected, deliver, outcomeResponse, resolveSource, type Runtime } from './pipeline.js';
import { findThreadToken, providerKey } from './text.js';
import { hexMacMatches, hmacSha256 } from './verify.js';

const DELIVERY_RE = /^[A-Za-z0-9-]{1,128}$/;

/** Webhook payload: JSON, or `payload=<json>` when the hook uses application/x-www-form-urlencoded. */
export function parseGithubPayload(text: string, contentType: string): Record<string, unknown> | null {
  if (/^application\/x-www-form-urlencoded/i.test(contentType)) {
    const payload = new URLSearchParams(text).get('payload');
    return payload === null ? null : parseJsonObject(payload);
  }
  return parseJsonObject(text);
}

export async function handleGithub(rt: Runtime, c: Context): Promise<Response> {
  const src = await resolveSource(rt, c, 'github');
  if (src instanceof Response) return src;
  const meta = { ip: src.ip, requestId: src.requestId };
  const reject = async (reason: string, status: 400 | 401 | 403 | 413): Promise<Response> => {
    await auditRejected(rt, 'github', src.source, reason, meta);
    return errorResponse(status);
  };

  // 1. Signature over the raw body: sha256=HMAC-SHA256(secret, body).
  const sigHeader = c.req.header('x-hub-signature-256');
  if (!sigHeader) return reject('missing_signature', 401);
  const raw = await readRawBody(c.req.raw, BODY_LIMITS.json);
  if (raw === 'too_large') return reject('too_large', 413);
  const expected = hmacSha256(src.secret, raw);
  if (!sigHeader.startsWith('sha256=') || !hexMacMatches(expected, sigHeader.slice(7))) return reject('bad_signature', 401);

  // 2. Event filter: ping and anything other than new comments and new issues are acknowledged and ignored.
  const event = c.req.header('x-github-event') ?? '';
  if (event !== 'issue_comment' && event !== 'issues') return okResponse(true);
  const payload = parseGithubPayload(decodeUtf8(raw), c.req.header('content-type') ?? '');
  if (!payload) return reject('malformed', 400);
  const action = payload.action;
  if (!((event === 'issue_comment' && action === 'created') || (event === 'issues' && action === 'opened'))) return okResponse(true);

  const delivery = c.req.header('x-github-delivery');
  if (!delivery || !DELIVERY_RE.test(delivery)) return reject('malformed', 400);
  const repo = isRecord(payload.repository) ? payload.repository.full_name : undefined;
  const login = isRecord(payload.sender) ? payload.sender.login : undefined;
  const issue = isRecord(payload.issue) ? payload.issue : null;
  if (!issue) return reject('malformed', 400);

  // 3. Exactly one repository and one login (design Q18), compared case-insensitively.
  if (typeof repo !== 'string' || repo.toLowerCase() !== src.config.repo.toLowerCase()) return reject('wrong_repo', 403);
  if (typeof login !== 'string' || login.toLowerCase() !== src.config.sender_login.toLowerCase()) return reject('wrong_login', 403);

  const title = typeof issue.title === 'string' ? issue.title : '';
  let text: string;
  // X-GitHub-Delivery is not covered by the signature, so the post is keyed on the signed comment / issue id:
  // a captured payload replayed under a fresh delivery id still cannot post twice.
  let contentKey: string | null = null;
  if (event === 'issue_comment') {
    const comment = isRecord(payload.comment) ? payload.comment : null;
    if (!comment) return reject('malformed', 400);
    text = typeof comment.body === 'string' ? comment.body : '';
    if (typeof comment.id === 'number' && Number.isSafeInteger(comment.id)) contentKey = `comment:${comment.id}`;
  } else {
    const body = typeof issue.body === 'string' ? issue.body : '';
    text = body ? `${title}\n\n${body}` : title;
    if (typeof issue.id === 'number' && Number.isSafeInteger(issue.id)) contentKey = `issue:${issue.id}`;
  }

  // Token in the text; for a comment, the issue title's token (set when the issue opened a Moot thread) also routes.
  const threadToken = findThreadToken(text) ?? (event === 'issue_comment' ? findThreadToken(title) : null);
  const deliveryId = providerKey('github', delivery);
  const idempotencyKey = contentKey ? providerKey('github', contentKey) : deliveryId;
  const outcome = await deliver(rt, src, { deliveryId, idempotencyKey, text, threadToken, subject: title });
  return outcomeResponse(outcome);
}
