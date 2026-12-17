import { describe, expect, it } from 'vitest';
import { parseSendgridDkim } from '../src/email.js';
import { cleanSlackText } from '../src/slack.js';
import {
  clampOneLine,
  dkimAligned,
  findThreadToken,
  messageIdFromHeaders,
  normalizeMessageId,
  parseAddressList,
  providerKey,
  splitPlusAddress,
  stripQuotedReply,
  stripThreadTokens,
  threadIdFromPlusTag,
  truncateUtf8
} from '../src/text.js';
import { basicAuthMatches, hexMacMatches, hmacSha256, parseMootSignature, timestampFresh } from '../src/verify.js';

const THR = 'thr_01JABCDEFGHJKMNPQRSTVWXYZ0';

describe('thread tokens', () => {
  it('finds, normalizes and strips tokens', () => {
    expect(findThreadToken(`Re: [moot:${THR}] status`)).toBe(THR);
    expect(findThreadToken(`[MOOT:${THR.toLowerCase()}]`)).toBe(THR);
    expect(findThreadToken('[moot:thr_short]')).toBeNull();
    expect(findThreadToken('[moot:thr_01JABCDEFGHJKMNPQRSTVWXYZI]')).toBeNull(); // I is not Crockford
    expect(stripThreadTokens(`a [moot:${THR}] b [moot:${THR}]`)).toBe('a  b ');
    expect(threadIdFromPlusTag(THR.toLowerCase())).toBe(THR);
    expect(threadIdFromPlusTag('news')).toBeNull();
  });
});

describe('quoted replies', () => {
  it('cuts at "On ... wrote:" and drops > lines', () => {
    expect(stripQuotedReply('Hi\n> old\nBye\nOn Tue, Grok wrote:\nquoted tail')).toBe('Hi\nBye');
    expect(stripQuotedReply('Keep\r\n-----Original Message-----\r\nFrom: x')).toBe('Keep');
    expect(stripQuotedReply('Only wrote: this line is fine')).toBe('Only wrote: this line is fine');
  });
});

describe('truncation', () => {
  it('leaves short text alone', () => {
    expect(truncateUtf8('abc', 10)).toEqual({ text: 'abc', truncated: false });
  });
  it('cuts at a UTF-8 boundary and appends the marker within the limit', () => {
    for (const s of ['a'.repeat(500), '日本語'.repeat(100), '🙂'.repeat(100), 'aé🙂'.repeat(60)]) {
      for (const max of [25, 26, 27, 28, 29, 64, 101]) {
        const { text, truncated } = truncateUtf8(s, max);
        expect(truncated).toBe(true);
        expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(max);
        expect(text.endsWith('\n[truncated by Moot]')).toBe(true);
        expect(text).not.toContain('�');
        expect(s.startsWith(text.slice(0, -'\n[truncated by Moot]'.length))).toBe(true);
      }
    }
  });
});

describe('subjects', () => {
  it('collapses whitespace and counts code points', () => {
    expect(clampOneLine('  a\n\nb\tc ', 80)).toBe('a b c');
    expect(clampOneLine('🙂'.repeat(100), 80)).toBe('🙂'.repeat(80));
  });
});

describe('addresses', () => {
  it('parses address lists with names, quotes and comments', () => {
    expect(parseAddressList('"Moot, Relay" <Moot@Example.com>, other@example.com; Bob (work) <bob@x.io>')).toEqual([
      'moot@example.com',
      'other@example.com',
      'bob@x.io'
    ]);
    expect(parseAddressList('undisclosed-recipients:;')).toEqual([]);
    expect(parseAddressList('a@b.c, "Eve <eve@evil.example>" <dot@chatgpt.com>')).toEqual(['a@b.c', 'dot@chatgpt.com']);
  });
  it('splits plus-addresses', () => {
    expect(splitPlusAddress(`moot+${THR}@example.com`)).toEqual({ base: 'moot@example.com', tag: THR });
    expect(splitPlusAddress('moot@example.com')).toEqual({ base: 'moot@example.com', tag: null });
  });
  it('aligns DKIM domains on equality or parent domain only', () => {
    expect(dkimAligned('chatgpt.com', 'chatgpt.com')).toBe(true);
    expect(dkimAligned('@ChatGPT.com.', 'mail.chatgpt.com')).toBe(true);
    expect(dkimAligned('mail.chatgpt.com', 'chatgpt.com')).toBe(false);
    expect(dkimAligned('gpt.com', 'chatgpt.com')).toBe(false);
    expect(dkimAligned('com', 'chatgpt.com')).toBe(false);
  });
  it('reads Message-ID from folded headers and builds bounded keys', () => {
    expect(messageIdFromHeaders('Subject: x\r\nMessage-Id:\r\n  <abc@def>\r\nTo: y')).toBe('<abc@def>');
    expect(normalizeMessageId(' <abc@def> ')).toBe('abc@def');
    expect(normalizeMessageId('<a b>')).toBeNull();
    expect(providerKey('email', 'abc@def')).toBe('email:abc@def');
    expect(providerKey('email', 'x'.repeat(300))).toMatch(/^email:sha256:[0-9a-f]{64}$/);
  });
  it('parses SendGrid dkim strings', () => {
    expect(parseSendgridDkim('{@chatgpt.com : pass, @evil.example : fail}')).toEqual([
      { domain: '@chatgpt.com', result: 'pass' },
      { domain: '@evil.example', result: 'fail' }
    ]);
    expect(parseSendgridDkim('none')).toEqual([]);
  });
});

describe('slack text', () => {
  it('drops leading mentions and unescapes entities', () => {
    expect(cleanSlackText('<@U0BOT> <@U0B2|moot> ? are we &lt;done&gt; &amp;&amp; shipped')).toBe('? are we <done> && shipped');
    expect(cleanSlackText('hi <@U0BOT>')).toBe('hi <@U0BOT>');
  });
});

describe('signature helpers', () => {
  it('compares hex MACs in constant time and rejects malformed input', () => {
    const mac = hmacSha256('k', 'a', Buffer.from('b'));
    expect(hexMacMatches(mac, mac.toString('hex'))).toBe(true);
    expect(hexMacMatches(mac, mac.toString('hex').toUpperCase())).toBe(true);
    expect(hexMacMatches(mac, mac.toString('hex').slice(2))).toBe(false);
    expect(hexMacMatches(mac, 'zz' + mac.toString('hex').slice(2))).toBe(false);
    expect(hmacSha256('k', 'ab').equals(mac)).toBe(true);
  });
  it('parses X-Moot-Signature and checks the window', () => {
    expect(parseMootSignature('t=1700000000,v1=aa,v1=bb')).toEqual({ t: 1700000000, tRaw: '1700000000', v1: ['aa', 'bb'] });
    expect(parseMootSignature('v1=aa')).toBeNull();
    expect(parseMootSignature('t=abc,v1=aa')).toBeNull();
    expect(timestampFresh(1000, 1300 * 1000)).toBe(true);
    expect(timestampFresh(1000, 1301 * 1000)).toBe(false);
    expect(timestampFresh(1301, 1000 * 1000)).toBe(false);
  });
  it('checks basic auth', () => {
    const header = `Basic ${Buffer.from('moot:s3cret').toString('base64')}`;
    expect(basicAuthMatches(header, 'moot', 's3cret')).toBe(true);
    expect(basicAuthMatches(header, 'moot', 's3cre')).toBe(false);
    expect(basicAuthMatches('Bearer x', 'moot', 's3cret')).toBe(false);
    expect(basicAuthMatches(undefined, 'moot', 's3cret')).toBe(false);
  });
});
