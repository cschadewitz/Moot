/**
 * Email relay helpers, checked against Moot's own email ingest parsing and signature verification so the relay
 * and packages/ingest cannot drift apart.
 */
import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import { checkEmailIdentity, parseJsonEmail } from '../../../packages/ingest/src/email.js';
import { hexMacMatches, hmacSha256, parseMootSignature } from '../../../packages/ingest/src/verify.js';
import { authFailure, buildPayload, extractAuthVerdict, htmlToText, parseAuthResults, readHeaderFields, signatureHeader } from '../src/relay.js';

const CF_AR = 'mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1 header.b=abc; dmarc=pass header.from=example.com; spf=pass (mx.cloudflare.net: domain of dot@example.com designates 192.0.2.1 as permitted sender) smtp.mailfrom=dot@example.com';

function rawMail(headersOnTop: string[], extra: { from?: string; to?: string; body?: string; html?: boolean } = {}): string {
  const lines = [
    ...headersOnTop,
    'Received: from mail.example.com (mail.example.com [192.0.2.1]) by mx.cloudflare.net with ESMTPS id abc',
    'Received: from laptop by mail.example.com with ESMTPSA id def',
    'Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=evil@example.org; dkim=pass header.d=example.com',
    `From: Dot <${extra.from ?? 'dot@example.com'}>`,
    `To: ${extra.to ?? 'Moot <moot@example.net>'}`,
    'Subject: Re: [moot:thr_01J0000000000000000000000] status',
    'Message-ID: <m1@example.com>',
    'Date: Tue, 15 Dec 2026 10:00:00 +0000',
    'MIME-Version: 1.0',
    `Content-Type: ${extra.html ? 'text/html' : 'text/plain'}; charset=utf-8`,
    '',
    extra.body ?? 'All done.\n\nOn Mon, Casey wrote:\n> earlier'
  ];
  return lines.join('\r\n');
}

const fields = (raw: string) => readHeaderFields(new TextEncoder().encode(raw));

describe('parseAuthResults', () => {
  it('reads methods, results and properties, ignoring comments', () => {
    const r = parseAuthResults(CF_AR)!;
    expect(r.authservId).toBe('mx.cloudflare.net');
    expect(r.results.map((x) => `${x.method}=${x.result}`)).toEqual(['dkim=pass', 'dmarc=pass', 'spf=pass']);
    expect(r.results[0]!.props['header.d']).toBe('example.com');
  });

  it('returns null without an authserv-id', () => {
    expect(parseAuthResults('')).toBeNull();
    expect(parseAuthResults('  ;  ')).toBeNull();
  });
});

describe('readHeaderFields', () => {
  it('keeps repeated fields separate and in order, unfolds continuation lines and stops at the body', () => {
    const f = fields(['Authentication-Results: a.example;', '\tspf=pass', 'X-One: 1', 'Authentication-Results: b.example; spf=fail', '', 'Authentication-Results: body'].join('\r\n'));
    expect(f).toEqual([
      { key: 'authentication-results', value: 'a.example; spf=pass' },
      { key: 'x-one', value: '1' },
      { key: 'authentication-results', value: 'b.example; spf=fail' }
    ]);
  });
});

describe('extractAuthVerdict', () => {
  it("reads Cloudflare's first Authentication-Results field", () => {
    expect(extractAuthVerdict(fields(rawMail([`Authentication-Results: ${CF_AR}`])))).toEqual({
      available: true,
      spf: 'pass',
      dmarc: 'pass',
      dkim: [{ domain: 'example.com', result: 'pass' }]
    });
  });

  it('uses only the first field: a forged pass further down never upgrades a failure', () => {
    const v = extractAuthVerdict(fields(rawMail([`Authentication-Results: ${CF_AR.replace('spf=pass', 'spf=softfail')}`])));
    expect(v).toMatchObject({ available: true, spf: 'softfail' });
    expect(authFailure(v)).toBe('spf_not_pass');
  });

  it('is unavailable when the first field names another authserv-id, even if a Cloudflare one follows', () => {
    const v = extractAuthVerdict(fields(rawMail([`Authentication-Results: mx.example.org; spf=pass`, `Authentication-Results: ${CF_AR}`])));
    expect(v).toEqual({ available: false, spf: null, dkim: [], dmarc: null });
    expect(authFailure(v)).toBe('auth_results_unavailable');
  });

  it('is unavailable when the first field does not parse', () => {
    expect(extractAuthVerdict(fields(rawMail(['Authentication-Results: ;', `Authentication-Results: ${CF_AR}`]))).available).toBe(false);
  });

  it('is unavailable when the only Cloudflare-looking field sits below the second Received field', () => {
    expect(extractAuthVerdict(fields(rawMail([]))).available).toBe(false);
  });

  it('does not read ARC-Authentication-Results', () => {
    expect(extractAuthVerdict(fields(rawMail([`ARC-Authentication-Results: i=1; ${CF_AR}`]))).available).toBe(false);
  });

  it('takes the MAIL FROM SPF result, not the HELO one', () => {
    const ar = 'mx.cloudflare.net; spf=none smtp.helo=mail.example.com; spf=pass smtp.mailfrom=dot@example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com';
    expect(extractAuthVerdict(fields(rawMail([`Authentication-Results: ${ar}`]))).spf).toBe('pass');
    const heloOnly = 'mx.cloudflare.net; spf=pass smtp.helo=mail.example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com';
    const v = extractAuthVerdict(fields(rawMail([`Authentication-Results: ${heloOnly}`])));
    expect(v.spf).toBeNull();
    expect(authFailure(v)).toBe('spf_not_pass');
  });

  it('fails closed on missing DMARC or DKIM passes', () => {
    const noDmarc = extractAuthVerdict(fields(rawMail([`Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=dot@example.com; dkim=pass header.d=example.com`])));
    expect(authFailure(noDmarc)).toBe('dmarc_not_pass');
    const dkimFail = extractAuthVerdict(fields(rawMail([`Authentication-Results: ${CF_AR.replace('dkim=pass', 'dkim=fail')}`])));
    expect(authFailure(dkimFail)).toBe('dkim_not_pass');
    expect(authFailure(extractAuthVerdict(fields(rawMail([`Authentication-Results: ${CF_AR}`]))))).toBeNull();
  });
});

describe('payload and signature', () => {
  it("passes Moot's own json_hmac parsing, identity check and signature verification", async () => {
    const raw = rawMail([`Authentication-Results: ${CF_AR}`]);
    const mail = await PostalMime.parse(raw);
    const payload = buildPayload(mail, { from: 'bounce@example.com', to: 'moot@example.net' }, extractAuthVerdict(fields(raw)));
    expect(payload).toMatchObject({ message_id: '<m1@example.com>', from: 'dot@example.com', to: ['moot@example.net'], spf: 'pass' });

    const body = JSON.stringify(payload);
    const header = await signatureHeader('s3cret-ünïcode', body, 1765792800);
    const sig = parseMootSignature(header)!;
    expect(sig.t).toBe(1765792800);
    expect(hexMacMatches(hmacSha256('s3cret-ünïcode', `${sig.tRaw}.`, Buffer.from(body, 'utf8')), sig.v1[0]!)).toBe(true);

    const email = parseJsonEmail(JSON.parse(body) as Record<string, unknown>)!;
    expect(checkEmailIdentity(email, { allowed_from: 'dot@example.com', moot_address: 'moot@example.net' })).toMatchObject({ ok: true });
  });

  it('adds the envelope recipient for Bcc mail and falls back to HTML', async () => {
    const raw = rawMail([`Authentication-Results: ${CF_AR}`], { to: 'someone@example.com', html: true, body: '<p>Hi&nbsp;there</p><p>Line 2</p>' });
    const mail = await PostalMime.parse(raw);
    const payload = buildPayload(mail, { from: 'dot@example.com', to: 'moot@example.net' }, extractAuthVerdict(fields(raw)));
    expect(payload.to).toEqual(['someone@example.com', 'moot@example.net']);
    expect(payload.text).toBe('Hi there\nLine 2');
    expect(htmlToText('<style>x{}</style>a<br>b')).toBe('a\nb');
  });
});
