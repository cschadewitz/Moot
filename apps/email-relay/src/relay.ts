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
  /** SPF result from the trusted header ("pass", "fail", ...), or null when there is none. */
  spf: string | null;
  dkim: Array<{ domain: string; result: string }>;
  /** Which header the verdict came from (for logs), or null. */
  source: string | null;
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

/** Parse one Authentication-Results (RFC 8601) or ARC-Authentication-Results (RFC 8617, leading i=N) value. */
export function parseAuthResults(value: string, arc = false): ParsedAuthResults | null {
  const parts = stripComments(value)
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (arc) {
    if (!/^i=\d+$/i.test(parts[0] ?? '')) return null;
    parts.shift();
  }
  const id = parts.shift();
  if (!id) return null;
  const authservId = id.split(/\s+/)[0]!.toLowerCase();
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

/**
 * SPF and DKIM verdicts recorded by Cloudflare's MX.
 *
 * Trust rule: use the topmost Authentication-Results or ARC-Authentication-Results header whose authserv-id is
 * the trusted one, and only if it sits above the second Received header. Cloudflare adds its results when it
 * receives the mail, at the top of the header block; anything the sender wrote sits below the Received line its
 * own outbound server added, so a forged "mx.cloudflare.net; spf=pass" from the sender is never read. When no
 * trusted header is found the verdict is empty and Moot rejects the mail (spf_fail).
 */
export function extractAuthVerdict(headers: readonly HeaderField[], authservId: string = CLOUDFLARE_AUTHSERV_ID): AuthVerdict {
  const trusted = authservId.toLowerCase();
  let received = 0;
  for (const h of headers) {
    if (h.key === 'received') {
      received++;
      if (received >= 2) break;
      continue;
    }
    const arc = h.key === 'arc-authentication-results';
    if (h.key !== 'authentication-results' && !arc) continue;
    const parsed = parseAuthResults(h.value, arc);
    if (!parsed || parsed.authservId !== trusted) continue;
    const spf = parsed.results.find((r) => r.method === 'spf')?.result ?? null;
    const dkim: AuthVerdict['dkim'] = [];
    for (const r of parsed.results) {
      if (r.method !== 'dkim') continue;
      const domain = r.props['header.d'] ?? r.props['header.i']?.replace(/^.*@/, '');
      if (domain) dkim.push({ domain: domain.toLowerCase(), result: r.result });
    }
    return { spf, dkim, source: h.key };
  }
  return { spf: null, dkim: [], source: null };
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
