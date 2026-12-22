import type { Context } from 'hono';
import { BODY_LIMITS, decodeUtf8, errorResponse, isRecord, jsonResponse, okResponse, parseJsonObject, readRawBody } from './http.js';
import { auditRejected, deliver, outcomeResponse, resolveSource, type Runtime } from './pipeline.js';
import { findThreadToken, providerKey } from './text.js';
import { hexMacMatches, hmacSha256, parseUnixSeconds, timestampFresh } from './verify.js';

const EVENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SLACK_TS_RE = /^\d{1,12}\.\d{1,9}$/;

/**
 * Slack message text → plain text: drop leading @-mentions (app_mention text starts with the bot's
 * mention) and undo Slack's escaping of &, < and >.
 */
export function cleanSlackText(text: string): string {
  return text
    .replace(/^(?:\s*<@[A-Z0-9]+(?:\|[^>]*)?>)+\s*/, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export async function handleSlack(rt: Runtime, c: Context): Promise<Response> {
  const src = await resolveSource(rt, c, 'slack');
  if (src instanceof Response) return src;
  const meta = { ip: src.ip, requestId: src.requestId };
  const reject = async (reason: string, status: 400 | 401 | 413): Promise<Response> => {
    await auditRejected(rt, 'slack', src.source, reason, meta);
    return errorResponse(status);
  };

  // 1. Signature: v0=HMAC-SHA256(secret, "v0:<timestamp>:<raw body>"), timestamp within 5 minutes.
  const tsHeader = c.req.header('x-slack-request-timestamp');
  const sigHeader = c.req.header('x-slack-signature');
  if (!tsHeader || !sigHeader) return reject('missing_signature', 401);
  const ts = parseUnixSeconds(tsHeader);
  if (ts === null || !timestampFresh(ts, rt.now().getTime())) return reject('stale_timestamp', 401);
  const raw = await readRawBody(c.req.raw, BODY_LIMITS.json);
  if (raw === 'too_large') return reject('too_large', 413);
  const expected = hmacSha256(src.secret, `v0:${tsHeader}:`, raw);
  if (!sigHeader.startsWith('v0=') || !hexMacMatches(expected, sigHeader.slice(3))) return reject('bad_signature', 401);

  // 2. Envelope.
  const body = parseJsonObject(decodeUtf8(raw));
  if (!body) return reject('malformed', 400);
  if (body.type === 'url_verification') {
    if (typeof body.challenge !== 'string' || body.challenge.length > 1024) return reject('malformed', 400);
    return jsonResponse({ challenge: body.challenge });
  }
  if (body.type !== 'event_callback') return okResponse(true);
  const event = body.event;
  if (!isRecord(event)) return reject('malformed', 400);
  if (event.type !== 'message' && event.type !== 'app_mention') return okResponse(true);
  // Edits, deletions, joins and bot messages (including Moot's own nudges) are ignored silently.
  if ((event.subtype !== undefined && event.subtype !== null) || (event.bot_id !== undefined && event.bot_id !== null)) {
    return okResponse(true);
  }
  const eventId = body.event_id;
  if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId)) return reject('malformed', 400);

  // 3. Exactly one channel and one user (design Q18). Slack always gets a 200 here so it does not retry.
  if (event.channel !== src.config.channel_id) {
    await auditRejected(rt, 'slack', src.source, 'wrong_channel', meta);
    return okResponse(false);
  }
  if (event.user !== src.config.user_id) {
    await auditRejected(rt, 'slack', src.source, 'wrong_user', meta);
    return okResponse(false);
  }

  const text = typeof event.text === 'string' ? cleanSlackText(event.text) : '';
  const deliveryId = providerKey('slack', eventId);
  // A message that mentions the app arrives twice (message + app_mention, two event ids) when the app
  // subscribes to both; keying the post on channel + message ts makes those collapse into one message.
  const idempotencyKey =
    typeof event.ts === 'string' && SLACK_TS_RE.test(event.ts) ? providerKey('slack', `${src.config.channel_id}:${event.ts}`) : deliveryId;
  const outcome = await deliver(rt, src, { deliveryId, idempotencyKey, text, threadToken: findThreadToken(text), subject: null });
  return outcomeResponse(outcome, { slack: true });
}
