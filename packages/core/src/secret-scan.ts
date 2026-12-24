/**
 * Secret scanning for message bodies and subjects (contracts/http-api.md, post_message step 4).
 * A hit rejects the post with `secret_detected`; only the pattern name is reported, never the match.
 *
 * Patterns are anchored on distinctive prefixes and simple character classes (no nested ambiguous
 * quantifiers), so scanning is linear in the input length.
 */
import { decodeJws, PROOF_TYPES } from '@moot/shared';

export interface SecretPattern {
  name: string;
  re: RegExp;
}

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  // -----BEGIN PRIVATE KEY-----, RSA/EC/DSA/OPENSSH/ENCRYPTED variants, PGP PRIVATE KEY BLOCK.
  { name: 'private_key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { name: 'aws_access_key_id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  // Anthropic before OpenAI: "sk-ant-" would also match the generic sk- rule.
  { name: 'anthropic_api_key', re: /\bsk-ant-[A-Za-z0-9_-]{10,}/ },
  { name: 'openai_api_key', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { name: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'slack_webhook_url', re: /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{8,}/ },
  { name: 'moot_token', re: /\bmoot_(?:sk|at|rt|ac|cs)_[A-Za-z0-9_-]{16,}/ },
  { name: 'webhook_secret', re: /\bwhsec_[A-Za-z0-9+/=_-]{16,}/ },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\./ },
  { name: 'azure_storage_key', re: /AccountKey=[A-Za-z0-9+/]{20,}/i },
  { name: 'stripe_secret_key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/ }
];

/**
 * Moot's signed statements look like JWTs but open nothing: they are made to be passed on. Only the signature types
 * Moot itself makes are let through. Their claims are readable, so they are scanned like the rest of the text.
 */
function withoutProofs(text: string): string {
  return text.replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, (token) => {
    const d = decodeJws(token);
    return d && (PROOF_TYPES as readonly string[]).includes(d.header.typ) ? ` ${JSON.stringify([d.header, d.claims])} ` : token;
  });
}

/** Name of the first matching pattern, or null when the text looks clean. */
export function scanForSecrets(text: string): string | null {
  const rest = withoutProofs(text);
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(rest)) return p.name;
  }
  return null;
}
