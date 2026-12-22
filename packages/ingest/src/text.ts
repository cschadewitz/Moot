import { sha256Hex, type Intent } from '@moot/shared';

/** Crockford base32 as used by ULIDs (no I, L, O, U). Matched case-insensitively, normalized to upper case. */
const ULID_CHARS = '[0-9A-HJKMNP-TV-Z]{26}';
const TOKEN_RE = new RegExp(`\\[moot:(thr_${ULID_CHARS})\\]`, 'i');
const TOKEN_RE_GLOBAL = new RegExp(`\\[moot:thr_${ULID_CHARS}\\]`, 'gi');
const PLUS_TAG_RE = new RegExp(`^thr_${ULID_CHARS}$`, 'i');

function normalizeThreadId(id: string): string {
  return `thr_${id.slice(4).toUpperCase()}`;
}

/** First `[moot:thr_<ULID>]` token in the text, as a thread id. */
export function findThreadToken(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = TOKEN_RE.exec(text);
  return m ? normalizeThreadId(m[1]!) : null;
}

/** Remove every thread token from the text. */
export function stripThreadTokens(text: string): string {
  return text.replace(TOKEN_RE_GLOBAL, '');
}

/** Thread id from a plus-address tag (`thr_<ULID>`), or null. */
export function threadIdFromPlusTag(tag: string | null): string | null {
  return tag && PLUS_TAG_RE.test(tag) ? normalizeThreadId(tag) : null;
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

const QUOTE_HEADER_RES = [/^On .+ wrote:$/, /^-----Original Message-----/];

/**
 * Remove quoted reply text from an email body: everything from the first "On ... wrote:" or
 * "-----Original Message-----" line onward, and every line starting with ">".
 */
export function stripQuotedReply(text: string): string {
  const lines = normalizeNewlines(text).split('\n');
  const cut = lines.findIndex((line) => QUOTE_HEADER_RES.some((re) => re.test(line.trimEnd())));
  const kept = cut >= 0 ? lines.slice(0, cut) : lines;
  return kept.filter((line) => !/^[ \t]*>/.test(line)).join('\n');
}

export const TRUNCATION_SUFFIX = '\n[truncated by Moot]';

/**
 * Keep the body within maxBytes UTF-8 bytes: cut at a character boundary and append the
 * truncation marker. The result (marker included) never exceeds maxBytes.
 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  const suffix = Buffer.from(TRUNCATION_SUFFIX, 'utf8');
  let end = Math.max(0, maxBytes - suffix.length);
  // buf[end] is the first byte dropped; if it continues a multi-byte character, drop that character too.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  const head = buf.subarray(0, end).toString('utf8');
  const out = head + TRUNCATION_SUFFIX;
  // Pathological limits smaller than the marker itself: fall back to a hard cut.
  if (Buffer.byteLength(out, 'utf8') > maxBytes) return { text: head, truncated: true };
  return { text: out, truncated: true };
}

/** Collapse whitespace and keep at most `max` characters (code points). */
export function clampOneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : chars.slice(0, max).join('').trimEnd();
}

/** New-thread intent: `question` when the text starts with "?", otherwise `info`. */
export function inferIntent(text: string): Intent {
  return text.startsWith('?') ? 'question' : 'info';
}

// ---------------------------------------------------------------------------
// Email addresses
// ---------------------------------------------------------------------------

/** Conservative address shape: local@domain with at least one dot in the domain. */
export const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** Split an address list on commas that are not inside quotes, comments or angle brackets. */
function splitAddressList(list: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inQuote = false;
  let angle = 0;
  let paren = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]!;
    if (inQuote) {
      cur += ch;
      if (ch === '\\' && i + 1 < list.length) cur += list[++i]!;
      else if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') inQuote = true;
    else if (ch === '<') angle++;
    else if (ch === '>') angle = Math.max(0, angle - 1);
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if ((ch === ',' || ch === ';') && angle === 0 && paren === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/**
 * Bare, lower-cased addresses from an RFC 5322-ish address list ("Name <a@b.c>, d@e.f").
 * Entries that do not look like an address are dropped.
 */
export function parseAddressList(list: string | null | undefined): string[] {
  if (!list) return [];
  const out: string[] = [];
  for (const part of splitAddressList(list)) {
    const angle = /<([^<>]*)>\s*(?:\([^)]*\))?\s*$/.exec(part);
    let addr = angle ? angle[1]! : part.replace(/\([^)]*\)/g, '');
    addr = addr.trim().replace(/^"+|"+$/g, '').trim();
    if (EMAIL_RE.test(addr)) out.push(addr.toLowerCase());
  }
  return out;
}

/** `local+tag@domain` → base `local@domain` and tag; addresses without "+" have tag null. */
export function splitPlusAddress(address: string): { base: string; tag: string | null } {
  const at = address.lastIndexOf('@');
  if (at < 0) return { base: address, tag: null };
  const local = address.slice(0, at);
  const domain = address.slice(at);
  const plus = local.indexOf('+');
  if (plus < 0) return { base: address, tag: null };
  return { base: local.slice(0, plus) + domain, tag: local.slice(plus + 1) };
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

/** Normalize a DKIM / SPF domain: lower case, no leading "@", no trailing dot. */
export function normalizeDomain(d: string): string {
  return d.trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, '');
}

/**
 * DKIM alignment (relaxed, DMARC style): the signing domain equals the From domain or is a parent of it.
 * Single-label domains (a bare TLD) never align.
 */
export function dkimAligned(signingDomain: string, fromDomain: string): boolean {
  const d = normalizeDomain(signingDomain);
  const f = normalizeDomain(fromDomain);
  if (!d.includes('.') || !f) return false;
  return f === d || f.endsWith(`.${d}`);
}

/** Message-ID from a raw header block (folded lines allowed). */
export function messageIdFromHeaders(headers: string | null | undefined): string | null {
  if (!headers) return null;
  const unfolded = normalizeNewlines(headers).replace(/\n[ \t]+/g, ' ');
  const m = /^message-id:[ \t]*(.+)$/im.exec(unfolded);
  return m ? m[1]!.trim() : null;
}

/** Strip angle brackets and whitespace from a Message-ID; null if empty or containing control characters. */
export function normalizeMessageId(id: string | null | undefined): string | null {
  if (!id) return null;
  const v = id.trim().replace(/^<+/, '').replace(/>+$/, '').trim();
  // eslint-disable-next-line no-control-regex
  if (!v || /[\u0000-\u001f\u007f\s]/.test(v)) return null;
  return v;
}

/** Idempotency / dedupe key `<prefix>:<id>`, hashed when it would exceed the 200-character idempotency limit. */
export function providerKey(prefix: string, id: string): string {
  const key = `${prefix}:${id}`;
  return key.length <= 200 ? key : `${prefix}:sha256:${sha256Hex(id)}`;
}
