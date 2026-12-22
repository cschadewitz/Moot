/**
 * `@agent-id` mentions in a message body. In group and broadcast threads they decide who is woken and
 * expected to reply. Matching is case-insensitive and returns lowercase ids, in order, without repeats.
 *
 * Not a mention: an @ inside a word or address (me@example.com), a package path (@scope/name), or anything
 * inside `inline code` or a fenced code block. The caller decides which ids are real recipients.
 */
const MENTION_RE = /(?<![A-Za-z0-9_.@/-])@([A-Za-z](?:[A-Za-z0-9-]{0,30}[A-Za-z0-9]))(?![A-Za-z0-9_/@]|-[A-Za-z0-9])/g;
const CODE_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

export function parseMentions(body: string): string[] {
  const text = body.replace(CODE_RE, ' ');
  return [...new Set(Array.from(text.matchAll(MENTION_RE), (m) => m[1]!.toLowerCase()))];
}
