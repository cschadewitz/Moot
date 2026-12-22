/**
 * Pure helpers for the email relay: read Cloudflare's SPF/DKIM verdicts from the message headers, build Moot's
 * json_hmac body (contracts/ingest.md) and sign it. Web APIs only (WebCrypto, TextEncoder), so they run in
 * workerd and in Node tests alike.
 */

export interface HeaderField {
  /** Lower-case header name. */
  key: string;
  /** Unfolded value. */
  value: string;
}

export interface AuthVerdict {
  /**
   * True only when the first Authentication-Results field of the message is Cloudflare's (authserv-id
   * mx.cloudflare.net) and parses. When false every other field is empty and the relay rejects the mail.
   */
  available: boolean;
  /** SPF result for the MAIL FROM identity ("pass", "fail", ...), or null when there is none. */
  spf: string | null;
  /** One entry per DKIM signature. */
  dkim: Array<{ domain: string; result: string }>;
  /** DMARC result ("pass", "fail", ...), or null when there is none. */
  dmarc: string | null;
}

export interface JsonHmacEmail {
  message_id: string | null;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  spf: string | null;
  dkim: Array<{ domain: string; result: string }>;
}

/** Cloudflare Email Routing's authserv-id in Authentication-Results. */
export const CLOUDFLARE_AUTHSERV_ID = 'mx.cloudflare.net';

/** Text sent to Moot is cut here (Moot truncates to the agent's max_body_bytes anyway; its JSON limit is 1 MiB). */
export const MAX_TEXT_CHARS = 64 * 1024;

function stripComments(v: string): string {
  let out = v;
  for (let i = 0; i < 5 && /\([^()]*\)/.test(out); i++) out = out.replace(/\([^()]*\)/g, ' ');
  return out;
}

interface ParsedAuthResults {
  authservId: string;
  results: Array<{ method: string; result: string; props: Record<string, string> }>;
}

/** Parse one Authentication-Results (RFC 8601) value. Returns null when it has no authserv-id. */
export function parseAuthResults(value: string): ParsedAuthResults | null {
  const parts = stripComments(value)
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const id = parts.shift();
  if (!id) return null;
  const authservId = id.split(/\s+/)[0]!.toLowerCase();
  if (!/^[a-z0-9_.-]+$/.test(authservId)) return null;
  const results: ParsedAuthResults['results'] = [];
  for (const part of parts) {
    const tokens = part.split(/\s+/);
    const head = /^([a-z0-9_.-]+)=([a-z0-9_-]+)$/i.exec(tokens[0] ?? '');
    if (!head) continue;
    const props: Record<string, string> = {};
    for (const t of tokens.slice(1)) {
      const kv = /^([a-z0-9_.-]+)=(.+)$/i.exec(t);
      if (kv) props[kv[1]!.toLowerCase()] = kv[2]!.replace(/^"|"$/g, '');
    }
    results.push({ method: head[1]!.toLowerCase(), result: head[2]!.toLowerCase(), props });
  }
  return { authservId, results };
}

/** Bytes of the header block read at most (Email Routing's own fields are at the top). */
const MAX_HEADER_BYTES = 256 * 1024;

/**
 * The message's header fields in order, one entry per field, read straight from the raw MIME. Unlike
 * `message.headers` (a Headers object, which joins repeated fields into one string) this keeps each
 * Authentication-Results field separate, so the first one can be told apart from the rest.
 */
export function readHeaderFields(raw: Uint8Array): HeaderField[] {
  const head = new TextDecoder().decode(raw.subarray(0, Math.min(raw.length, MAX_HEADER_BYTES)));
  const endMatch = /\r?\n\r?\n/.exec(head);
  const block = endMatch ? head.slice(0, endMatch.index) : head;
  const fields: HeaderField[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      // Folded continuation of the previous field.
      const last = fields[fields.length - 1];
      if (last) last.value += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    fields.push({ key: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
  }
  return fields;
}

function unavailable(): AuthVerdict {
  return { available: false, spf: null, dkim: [], dmarc: null };
}

/**
 * SPF, DKIM and DMARC results recorded by Cloudflare's MX, following Cloudflare's Email Workers guidance:
 * read only the first Authentication-Results field of the raw message and use it only when its authserv-id is
 * mx.cloudflare.net. If that field is missing, does not parse, names another authserv-id, or sits below the
 * second Received field, the results are unavailable and later fields are never searched. ARC fields are not
 * read. The caller rejects mail whose results are unavailable.
 */
export function extractAuthVerdict(fields: readonly HeaderField[]): AuthVerdict {
  let received = 0;
  let first: HeaderField | undefined;
  for (const f of fields) {
    if (f.key === 'received') {
      received++;
      if (received >= 2) break;
      continue;
    }
    if (f.key === 'authentication-results') {
      first = f;
      break;
    }
  }
  if (!first) return unavailable();
  const parsed = parseAuthResults(first.value);
  if (!parsed || parsed.authservId !== CLOUDFLARE_AUTHSERV_ID) return unavailable();

  // SPF can be reported for both HELO and MAIL FROM; only the MAIL FROM result counts.
  const spfResults = parsed.results.filter((r) => r.method === 'spf');
  const spf = (spfResults.find((r) => r.props['smtp.mailfrom'] !== undefined) ?? spfResults.find((r) => r.props['smtp.helo'] === undefined))?.result ?? null;
  const dkim: AuthVerdict['dkim'] = [];
  for (const r of parsed.results) {
    if (r.method !== 'dkim') continue;
    const domain = r.props['header.d'] ?? r.props['header.i']?.replace(/^.*@/, '');
    if (domain) dkim.push({ domain: domain.toLowerCase(), result: r.result });
  }
  const dmarc = parsed.results.find((r) => r.method === 'dmarc')?.result ?? null;
  return { available: true, spf, dkim, dmarc };
}

/**
 * The relay's own gate, applied before anything is sent to Moot: Cloudflare's results must be available, SPF
 * (MAIL FROM) and DMARC must pass and at least one DKIM signature must pass. Moot repeats the SPF and DKIM
 * alignment checks against the source's allowed sender. Returns a reason when the mail must be rejected.
 */
export function authFailure(auth: AuthVerdict): string | null {
  if (!auth.available) return 'auth_results_unavailable';
  if (auth.spf !== 'pass') return 'spf_not_pass';
  if (auth.dmarc !== 'pass') return 'dmarc_not_pass';
  if (!auth.dkim.some((d) => d.result === 'pass')) return 'dkim_not_pass';
  return null;
}

/** Very small HTML to text fallback for mail without a text/plain part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ParsedMail {
  messageId?: string | undefined;
  from?: { address?: string | undefined } | undefined;
  to?: Array<{ address?: string | undefined; group?: Array<{ address: string }> | undefined }> | undefined;
  cc?: Array<{ address?: string | undefined; group?: Array<{ address: string }> | undefined }> | undefined;
  subject?: string | undefined;
  text?: string | undefined;
  html?: string | undefined;
}

function addresses(list: ParsedMail['to']): string[] {
  const out: string[] = [];
  for (const a of list ?? []) {
    if (a.address) out.push(a.address);
    for (const m of a.group ?? []) out.push(m.address);
  }
  return out;
}

/**
 * Moot's json_hmac body. The envelope recipient (the routed address) is added to `to` when the headers do not
 * name it (Bcc), since Email Routing only hands the relay mail addressed to it.
 */
export function buildPayload(mail: ParsedMail, envelope: { from: string; to: string }, auth: AuthVerdict): JsonHmacEmail {
  const to = addresses(mail.to);
  const cc = addresses(mail.cc);
  const all = [...to, ...cc].map((a) => a.toLowerCase());
  if (!all.includes(envelope.to.toLowerCase())) to.push(envelope.to);
  const text = (mail.text ?? (mail.html ? htmlToText(mail.html) : '')).slice(0, MAX_TEXT_CHARS);
  return {
    message_id: mail.messageId ?? null,
    from: mail.from?.address ?? envelope.from,
    to,
    cc,
    subject: mail.subject ?? '',
    text,
    spf: auth.spf,
    dkim: auth.dkim
  };
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `X-Moot-Signature` value: t=<unix seconds>,v1=<hex HMAC-SHA256(UTF-8 secret, "<t>." + body)>. */
export async function signatureHeader(secret: string, body: string, nowSeconds: number = Math.floor(Date.now() / 1000)): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${nowSeconds}.${body}`));
  return `t=${nowSeconds},v1=${hex(mac)}`;
}
