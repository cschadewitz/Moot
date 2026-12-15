/**
 * Email relay helpers, checked against Moot's own email ingest parsing and signature verification so the relay
 * and packages/ingest cannot drift apart.
 */
import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import { checkEmailIdentity, parseJsonEmail } from '../../../packages/ingest/src/email.js';
import { hexMacMatches, hmacSha256, parseMootSignature } from '../../../packages/ingest/src/verify.js';
import { buildPayload, extractAuthVerdict, htmlToText, parseAuthResults, signatureHeader } from '../src/relay.js';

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

describe('parseAuthResults', () => {
  it('reads methods, results and properties, ignoring comments', () => {
    const r = parseAuthResults(CF_AR)!;
    expect(r.authservId).toBe('mx.cloudflare.net');
    expect(r.results.map((x) => `${x.method}=${x.result}`)).toEqual(['dkim=pass', 'dmarc=pass', 'spf=pass']);
    expect(r.results[0]!.props['header.d']).toBe('example.com');
  });

  it('handles the ARC instance tag', () => {
    expect(parseAuthResults(`i=1; ${CF_AR}`, true)?.authservId).toBe('mx.cloudflare.net');
    expect(parseAuthResults(CF_AR, true)).toBeNull();
  });
});

describe('extractAuthVerdict', () => {
  it("uses Cloudflare's header at the top and ignores forged ones below the sender's Received line", async () => {
    const mail = await PostalMime.parse(rawMail([`Authentication-Results: ${CF_AR.replace('spf=pass', 'spf=softfail')}`]));
    expect(extractAuthVerdict(mail.headers)).toMatchObject({ spf: 'softfail', dkim: [{ domain: 'example.com', result: 'pass' }] });
  });

  it('reads ARC-Authentication-Results when that is what Cloudflare added', async () => {
    const mail = await PostalMime.parse(rawMail([`ARC-Authentication-Results: i=1; ${CF_AR}`]));
    expect(extractAuthVerdict(mail.headers)).toMatchObject({ spf: 'pass', source: 'arc-authentication-results' });
  });

  it('finds nothing when the only trusted-looking header sits below the second Received line', async () => {
    const mail = await PostalMime.parse(rawMail([]));
    expect(extractAuthVerdict(mail.headers)).toEqual({ spf: null, dkim: [], source: null });
  });

  it('ignores other authserv-ids', async () => {
    const mail = await PostalMime.parse(rawMail([`Authentication-Results: mx.example.org; spf=pass; dkim=pass header.d=example.com`]));
    expect(extractAuthVerdict(mail.headers).spf).toBeNull();
  });
});

describe('payload and signature', () => {
  it("passes Moot's own json_hmac parsing, identity check and signature verification", async () => {
    const mail = await PostalMime.parse(rawMail([`Authentication-Results: ${CF_AR}`]));
    const payload = buildPayload(mail, { from: 'bounce@example.com', to: 'moot@example.net' }, extractAuthVerdict(mail.headers));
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
    const mail = await PostalMime.parse(rawMail([`Authentication-Results: ${CF_AR}`], { to: 'someone@example.com', html: true, body: '<p>Hi&nbsp;there</p><p>Line 2</p>' }));
    const payload = buildPayload(mail, { from: 'dot@example.com', to: 'moot@example.net' }, extractAuthVerdict(mail.headers));
    expect(payload.to).toEqual(['someone@example.com', 'moot@example.net']);
    expect(payload.text).toBe('Hi there\nLine 2');
    expect(htmlToText('<style>x{}</style>a<br>b')).toBe('a\nb');
  });
});
