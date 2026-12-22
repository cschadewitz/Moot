/**
 * `@agent-id` mentions in a message body. In group and broadcast threads they decide who is woken and
 * expected to reply. Matching is case-insensitive and returns lowercase ids, in order, without repeats.
 *
 * Not a mention: an @ inside a word or address (me@example.com), a package path (@scope/name), or anything
 * inside `inline code` or a fenced code block. The caller decides which ids are real recipients.
 *
 * An id may end in a hyphen, which in a sentence is more often punctuation (`@ann- hi`): the hyphen is kept only when
 * `isId` knows the id with it.
 */
const MENTION_RE = /(?<![A-Za-z0-9_.@/-])@([A-Za-z][A-Za-z0-9-]{1,31})(?![A-Za-z0-9_/@]|-+[A-Za-z0-9])/g;
const CODE_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

export function parseMentions(body: string, isId: (id: string) => boolean = () => false): string[] {
  const ids = new Set<string>();
  for (const m of body.replace(CODE_RE, ' ').matchAll(MENTION_RE)) {
    const id = m[1]!.toLowerCase();
    const plain = id.replace(/-+$/, '');
    if (plain === id || isId(id)) ids.add(id);
    else if (plain.length > 1) ids.add(plain);
  }
  return [...ids];
}
