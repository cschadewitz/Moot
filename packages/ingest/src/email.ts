import type { Context } from 'hono';
import { sha256Hex } from '@moot/shared';
import { BODY_LIMITS, decodeUtf8, errorResponse, isRecord, parseJsonObject, readRawBody } from './http.js';
import { auditRejected, deliver, outcomeResponse, resolveSource, type Runtime } from './pipeline.js';
import {
  dkimAligned,
  domainOf,
  findThreadToken,
  messageIdFromHeaders,
  normalizeMessageId,
  parseAddressList,
  providerKey,
  splitPlusAddress,
  stripQuotedReply,
  threadIdFromPlusTag
} from './text.js';
import { basicAuthMatches, hexMacMatches, hmacSha256, parseMootSignature, timestampFresh } from './verify.js';

/** Provider-neutral view of an inbound email (both formats normalize to this). */
export interface InboundEmail {
  messageId: string | null;
  /** Raw From header value. */
  from: string;
  /** Raw To / Cc entries (each may be a single address or an address list). */
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  spf: string | null;
  dkim: Array<{ domain: string; result: string }>;
}

const SENDGRID_USER = 'moot';

function stringList(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (typeof v === 'string') return [v];
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[];
  return null;
}

function optString(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? v : undefined;
}

/** json_hmac body → InboundEmail, or null when the shape is wrong. */
export function parseJsonEmail(body: Record<string, unknown>): InboundEmail | null {
  const from = body.from;
  if (typeof from !== 'string') return null;
  const to = stringList(body.to);
  const cc = stringList(body.cc);
  const messageId = optString(body.message_id);
  const subject = optString(body.subject);
  const text = optString(body.text);
  const spf = optString(body.spf);
  if (!to || !cc || messageId === undefined || subject === undefined || text === undefined || spf === undefined) return null;
  const dkim: InboundEmail['dkim'] = [];
  if (body.dkim !== undefined && body.dkim !== null) {
    if (!Array.isArray(body.dkim)) return null;
    for (const d of body.dkim) {
      if (!isRecord(d) || typeof d.domain !== 'string' || typeof d.result !== 'string') return null;
      dkim.push({ domain: d.domain, result: d.result });
    }
  }
  return { messageId, from, to, cc, subject: subject ?? '', text: text ?? '', spf, dkim };
}

/** SendGrid's dkim field: `{@a.example : pass}` or `{@a.example : pass, @b.example : fail}`. */
export function parseSendgridDkim(value: string | null): InboundEmail['dkim'] {
  if (!value) return [];
  const inner = value.trim().replace(/^\{/, '').replace(/\}$/, '');
  const out: InboundEmail['dkim'] = [];
  for (const part of inner.split(',')) {
    const colon = part.lastIndexOf(':');
    if (colon < 0) continue;
    const domain = part.slice(0, colon).trim();
    const result = part.slice(colon + 1).trim();
    if (domain && result) out.push({ domain, result });
  }
  return out;
}

/** SendGrid Inbound Parse multipart form → InboundEmail, or null when it is not a usable form. */
export async function parseSendgridEmail(raw: Uint8Array, contentType: string): Promise<InboundEmail | null> {
  if (!/^multipart\/form-data\s*;/i.test(contentType)) return null;
  let form: FormData;
  try {
    form = await new Response(raw, { headers: { 'content-type': contentType } }).formData();
  } catch {
    return null;
  }
  const field = (name: string): string | null => {
    const v = form.get(name);
    return typeof v === 'string' ? v : null;
  };
  const from = field('from');
  if (from === null) return null;
  const headers = field('headers');
  return {
    messageId: messageIdFromHeaders(headers),
    from,
    to: field('to') !== null ? [field('to')!] : [],
    cc: field('cc') !== null ? [field('cc')!] : [],
    subject: field('subject') ?? '',
    text: field('text') ?? '',
    spf: field('SPF') ?? field('spf'),
    dkim: parseSendgridDkim(field('dkim'))
  };
}

const PASS_RE = /^pass\b/i;

type IdentityResult = { ok: true; plusThread: string | null } | { ok: false; reason: string };

/**
 * Sender checks (design Q18): exact From, SPF pass, an aligned DKIM pass, and Moot's address in To/Cc
 * (directly or as a plus-address base).
 */
export function checkEmailIdentity(email: InboundEmail, cfg: { allowed_from: string; moot_address: string }): IdentityResult {
  const fromAddrs = parseAddressList(email.from);
  if (fromAddrs.length !== 1 || fromAddrs[0] !== cfg.allowed_from) return { ok: false, reason: 'wrong_sender' };
  if (!email.spf || !PASS_RE.test(email.spf.trim())) return { ok: false, reason: 'spf_fail' };
  const fromDomain = domainOf(fromAddrs[0]);
  if (!email.dkim.some((d) => PASS_RE.test(d.result.trim()) && dkimAligned(d.domain, fromDomain))) return { ok: false, reason: 'dkim_fail' };
  let addressed = false;
  let plusThread: string | null = null;
  for (const addr of [...email.to, ...email.cc].flatMap((x) => parseAddressList(x))) {
    if (addr === cfg.moot_address) {
      addressed = true;
      continue;
    }
    const { base, tag } = splitPlusAddress(addr);
    if (base === cfg.moot_address) {
      addressed = true;
      plusThread ??= threadIdFromPlusTag(tag);
    }
  }
  if (!addressed) return { ok: false, reason: 'wrong_recipient' };
  return { ok: true, plusThread };
}

function deliveryKeyFor(email: InboundEmail): string {
  const id = normalizeMessageId(email.messageId);
  if (id) return providerKey('email', id);
  // No Message-ID: derive a stable key from the content so relay retries still de-duplicate.
  const digest = sha256Hex([email.from, email.to.join(','), email.cc.join(','), email.subject, email.text].join('\n'));
  return providerKey('email', `sha256:${digest}`);
}

export async function handleEmail(rt: Runtime, c: Context): Promise<Response> {
  const src = await resolveSource(rt, c, 'email');
  if (src instanceof Response) return src;
  const meta = { ip: src.ip, requestId: src.requestId };
  const reject = async (reason: string, status: 400 | 401 | 403 | 413): Promise<Response> => {
    await auditRejected(rt, 'email', src.source, reason, meta);
    return errorResponse(status);
  };

  let email: InboundEmail | null;
  if (src.config.format === 'json_hmac') {
    const sigHeader = c.req.header('x-moot-signature');
    if (!sigHeader) return reject('missing_signature', 401);
    const sig = parseMootSignature(sigHeader);
    if (!sig) return reject('bad_signature', 401);
    if (!timestampFresh(sig.t, rt.now().getTime())) return reject('stale_timestamp', 401);
    const raw = await readRawBody(c.req.raw, BODY_LIMITS.json);
    if (raw === 'too_large') return reject('too_large', 413);
    const expected = hmacSha256(src.secret, `${sig.tRaw}.`, raw);
    // Evaluate every candidate so timing does not depend on which one matched.
    const matched = sig.v1.map((v) => hexMacMatches(expected, v)).includes(true);
    if (!matched) return reject('bad_signature', 401);
    const body = parseJsonObject(decodeUtf8(raw));
    email = body ? parseJsonEmail(body) : null;
  } else {
    if (!basicAuthMatches(c.req.header('authorization'), SENDGRID_USER, src.secret)) return reject('bad_auth', 401);
    const raw = await readRawBody(c.req.raw, BODY_LIMITS.sendgrid);
    if (raw === 'too_large') return reject('too_large', 413);
    email = await parseSendgridEmail(raw, c.req.header('content-type') ?? '');
  }
  if (!email) return reject('malformed', 400);

  const identity = checkEmailIdentity(email, src.config);
  if (!identity.ok) return reject(identity.reason, 403);

  const deliveryId = deliveryKeyFor(email);
  const text = stripQuotedReply(email.text);
  // Routing token: subject first (contract), then the plus-address, then the sender's own (unquoted) text.
  const threadToken = findThreadToken(email.subject) ?? identity.plusThread ?? findThreadToken(text);
  const outcome = await deliver(rt, src, { deliveryId, idempotencyKey: deliveryId, text, threadToken, subject: email.subject });
  return outcomeResponse(outcome);
}
