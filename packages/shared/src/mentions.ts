/**
 * `@Display Name` and `@agent-id` mentions in a message body. In group and broadcast threads they decide who is woken and
 * expected to reply, and show which part of the text is for whom. Matching ignores case, and the longest name or id wins:
 * `@Grok Two` is not a mention of an agent `grok` while there is an agent named "Grok Two".
 *
 * Not a mention: an @ inside a word or address (me@example.com), a package path (@scope/name), or anything
 * inside `inline code` or a fenced code block. The caller decides which agents are real recipients.
 */
// Scripts written without spaces: text may follow a mention directly.
const NO_SPACES = '[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}]';
const CODE = '```[\\s\\S]*?(?:```|$)|`[^`\\n]*`';

export interface MentionAgent {
  id: string;
  name: string;
}

/**
 * Source of a regular expression (flags `giu`) that finds mentions of these names and ids. Group 1 is the name or id;
 * a match without it is code, to be skipped. The admin pages' script uses it too, so both find the same mentions.
 */
export function mentionPattern(terms: readonly string[]): string {
  const any = [...new Set(terms.filter((t) => t !== ''))]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
    .join('|');
  return any === '' ? CODE : `${CODE}|(?<![A-Za-z0-9_.@/-])@(${any})(?!(?!${NO_SPACES})[\\p{L}\\p{N}]|[_/@]|-+[\\p{L}\\p{N}])`;
}

/** Ids of the agents the body mentions, in order, without repeats. `agents` is every agent, recipient or not. */
export function parseMentions(body: string, agents: readonly MentionAgent[]): string[] {
  const byTerm = new Map<string, string>();
  for (const a of agents) byTerm.set(a.name.toLowerCase(), a.id);
  // Ids come last: one agent's name never takes over another agent's id.
  for (const a of agents) byTerm.set(a.id, a.id);
  const ids = new Set<string>();
  for (const m of body.matchAll(new RegExp(mentionPattern([...byTerm.keys()]), 'giu'))) {
    const id = m[1] === undefined ? undefined : byTerm.get(m[1].toLowerCase());
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}
