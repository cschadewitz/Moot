// The provider-neutral "json_hmac" email relay format from contracts/ingest.md.
//
// A relay (Cloudflare Email Worker, Azure Logic App, Mailgun route, ...) parses an inbound
// email and POSTs it as JSON to /ingest/email/<sourceId> with
//   X-Moot-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + rawBody)>
// The secret is the ingest source's HMAC key, used as UTF-8 bytes.

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'X-Moot-Signature';

export function signRelayBody(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const mac = createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

/** Receiver side (used by the tests' mock Moot). Returns true when the header matches and t is within tolerance. */
export function verifyRelaySignature(secret, header, rawBody, opts = {}) {
  if (typeof header !== 'string') return false;
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return i < 0 ? [p.trim(), ''] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    })
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return false;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > (opts.toleranceSeconds ?? 300)) return false;
  const expected = createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(parts.v1, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The domain part of an email address ("dot@mail.example.com" -> "mail.example.com"). */
export function emailDomain(address) {
  const at = String(address).lastIndexOf('@');
  return at < 0 ? '' : String(address).slice(at + 1).toLowerCase();
}

/**
 * Build the relay JSON for a reply that should land in an existing Moot thread.
 * The subject carries the thread token [moot:thr_...]; SPF and DKIM pass as a real
 * relay would report for a correctly authenticated sender.
 */
export function buildReplyEmail({ messageId, from, mootAddress, threadId, subject, text }) {
  const cleanSubject = String(subject ?? 'Moot message').replace(/\[moot:thr_[0-9A-Za-z]+\]\s*/g, '').replace(/^(re:\s*)+/i, '');
  return {
    message_id: messageId,
    from,
    to: [mootAddress],
    cc: [],
    subject: `Re: [moot:${threadId}] ${cleanSubject}`.trim(),
    text,
    spf: 'pass',
    dkim: [{ domain: emailDomain(from), result: 'pass' }]
  };
}
