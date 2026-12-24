import { describe, expect, it } from 'vitest';
import { defaultSettings, parseMentions, SETTING_DEFS, SETTING_KEYS, testConfig } from '../src/index.js';

const agents = [
  ...['dot', 'grok', 'duet', 'claude-duet-2', 'scope'].map((id) => ({ id, name: `${id} name` })),
  { id: 'agent-7k3m9x2p', name: 'Release Bot' },
  { id: 'agent-aaaaaaaa', name: 'Grok Two' },
  { id: 'agent-bbbbbbbb', name: 'Zoë (v1.0)' },
  { id: 'agent-cccccccc', name: 'Duet' }
];

describe('parseMentions', () => {
  it.each<[string, string[]]>([
    ['@dot please check, and @grok too', ['dot', 'grok']],
    ['(@Dot), @dot. @DOT!', ['dot']],
    ['ask @claude-duet-2.', ['claude-duet-2']],
    ['me@example.com, @moot/shared, a.@dot, @@dot, @dot@host', []],
    ['run `@dot` or\n```\n@grok\n```\nthen tell @duet', ['duet']],
    ['@grok-, @x, @1abc, @dot_score', ['grok']],
    ['@Release Bot draft it. @release bot\'s notes, @agent-7k3m9x2p', ['agent-7k3m9x2p']],
    ['@Grok Two and @Grok, @Release Bots', ['agent-aaaaaaaa', 'grok']],
    ['@zoë (V1.0), then @duet', ['agent-bbbbbbbb', 'duet']],
    ['@dot请检查, @Release Bot、', ['dot', 'agent-7k3m9x2p']],
    ['`@Release Bot` me@Release Bot', []],
    ['unclosed ``` @dot', []],
    ['', []]
  ])('%j', (body, ids) => {
    expect(parseMentions(body, agents)).toEqual(ids);
  });

  it('keeps a trailing hyphen only when the id has one', () => {
    const isId = ['ann', 'ann-', 'a-', 'bob'].map((id) => ({ id, name: id }));
    expect(parseMentions('@ann- @a- @bob- @x-', isId)).toEqual(['ann-', 'a-', 'bob']);
    expect(parseMentions('@ann hi', isId)).toEqual(['ann']);
  });

  it('stays fast on hostile input', () => {
    const start = Date.now();
    parseMentions('@'.repeat(50_000) + '`'.repeat(50_001) + '@a-'.repeat(50_000), agents);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('settings', () => {
  it('keeps the limits in force before settings existed, all within their own bounds', () => {
    const d = defaultSettings(testConfig());
    expect(d).toMatchObject({ paused: false, max_hops: 6, thread_messages_per_24h: 50, body_retention_days: 30, audit_retention_days: 180, wake_no_read_alert_seconds: 7200 });
    for (const key of SETTING_KEYS) {
      const def = SETTING_DEFS[key];
      if (def.type !== 'integer') continue;
      expect(d[key], key).toBeGreaterThanOrEqual(def.min);
      expect(d[key], key).toBeLessThanOrEqual(def.max);
    }
  });
});
