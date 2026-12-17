import { AGENT_ID_RE, LIMITS, MootError, type IngestKind } from '@moot/shared';
import { EMAIL_RE } from './text.js';

export const INGEST_KINDS: readonly IngestKind[] = ['email', 'slack', 'github'];

export type EmailFormat = 'json_hmac' | 'sendgrid';

export interface EmailSourceConfig {
  /** Exact sender address, lower-cased. */
  allowed_from: string;
  /** Moot-owned address that must appear in To or Cc (or as a plus-address base), lower-cased. */
  moot_address: string;
  default_to: string[];
  format: EmailFormat;
}

export interface SlackSourceConfig {
  channel_id: string;
  user_id: string;
  default_to: string[];
}

export interface GithubSourceConfig {
  /** owner/name */
  repo: string;
  sender_login: string;
  default_to: string[];
}

export type SourceConfigByKind = {
  email: EmailSourceConfig;
  slack: SlackSourceConfig;
  github: GithubSourceConfig;
};

export type AnySourceConfig = EmailSourceConfig | SlackSourceConfig | GithubSourceConfig;

const SLACK_CHANNEL_RE = /^[CGD][A-Z0-9]{2,30}$/;
const SLACK_USER_RE = /^[UW][A-Z0-9]{2,30}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** GitHub logins: alphanumerics and single hyphens, max 39; GitHub App actors end in "[bot]". */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

function invalid(message: string, details?: Record<string, unknown>): MootError {
  return new MootError('invalid_request', message, details ? { details } : {});
}

function requireString(cfg: Record<string, unknown>, field: string): string {
  const v = cfg[field];
  if (typeof v !== 'string' || v.trim() === '') throw invalid(`config.${field} is required and must be a non-empty string`, { field: `config.${field}` });
  return v.trim();
}

function parseDefaultTo(cfg: Record<string, unknown>): string[] {
  const v = cfg.default_to;
  if (!Array.isArray(v) || v.length === 0) throw invalid('config.default_to must be a non-empty array of agent ids', { field: 'config.default_to' });
  if (v.length > LIMITS.maxRecipients) throw invalid(`config.default_to may name at most ${LIMITS.maxRecipients} agents`, { field: 'config.default_to' });
  const out: string[] = [];
  for (const id of v) {
    if (typeof id !== 'string' || !AGENT_ID_RE.test(id)) throw invalid('config.default_to entries must be agent ids', { field: 'config.default_to' });
    if (id === 'moot') throw invalid('config.default_to may not include the moot system agent', { field: 'config.default_to' });
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function parseEmail(cfg: Record<string, unknown>): EmailSourceConfig {
  const allowedFrom = requireString(cfg, 'allowed_from').toLowerCase();
  if (!EMAIL_RE.test(allowedFrom)) throw invalid('config.allowed_from must be a plain email address', { field: 'config.allowed_from' });
  const mootAddress = requireString(cfg, 'moot_address').toLowerCase();
  if (!EMAIL_RE.test(mootAddress)) throw invalid('config.moot_address must be a plain email address', { field: 'config.moot_address' });
  if (mootAddress.slice(0, mootAddress.lastIndexOf('@')).includes('+')) {
    throw invalid('config.moot_address must not contain "+" (plus-addresses are used for thread routing)', { field: 'config.moot_address' });
  }
  const format = cfg.format;
  if (format !== 'json_hmac' && format !== 'sendgrid') throw invalid('config.format must be "json_hmac" or "sendgrid"', { field: 'config.format' });
  return { allowed_from: allowedFrom, moot_address: mootAddress, default_to: parseDefaultTo(cfg), format };
}

function parseSlack(cfg: Record<string, unknown>): SlackSourceConfig {
  const channelId = requireString(cfg, 'channel_id');
  if (!SLACK_CHANNEL_RE.test(channelId)) throw invalid('config.channel_id must be a Slack channel id such as C0123ABCD', { field: 'config.channel_id' });
  const userId = requireString(cfg, 'user_id');
  if (!SLACK_USER_RE.test(userId)) throw invalid('config.user_id must be a Slack user id such as U0123ABCD', { field: 'config.user_id' });
  return { channel_id: channelId, user_id: userId, default_to: parseDefaultTo(cfg) };
}

function parseGithub(cfg: Record<string, unknown>): GithubSourceConfig {
  const repo = requireString(cfg, 'repo');
  if (!GITHUB_REPO_RE.test(repo)) throw invalid('config.repo must be "owner/name"', { field: 'config.repo' });
  const login = requireString(cfg, 'sender_login');
  if (!GITHUB_LOGIN_RE.test(login)) throw invalid('config.sender_login must be a GitHub login', { field: 'config.sender_login' });
  return { repo, sender_login: login, default_to: parseDefaultTo(cfg) };
}

/**
 * Validate and normalize a source config for its kind (shape only; agent existence is checked by the admin).
 * Unknown fields are dropped. Throws MootError('invalid_request').
 */
export function parseSourceConfig<K extends IngestKind>(kind: K, raw: unknown): SourceConfigByKind[K];
export function parseSourceConfig(kind: IngestKind, raw: unknown): AnySourceConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid('config must be an object', { field: 'config' });
  const cfg = raw as Record<string, unknown>;
  switch (kind) {
    case 'email':
      return parseEmail(cfg);
    case 'slack':
      return parseSlack(cfg);
    case 'github':
      return parseGithub(cfg);
    default:
      throw invalid('kind must be one of email, slack, github', { field: 'kind' });
  }
}

/** Characters allowed in a SendGrid basic-auth password (it is embedded in the Parse URL's userinfo). */
const URL_SAFE_SECRET_RE = /^[A-Za-z0-9._~-]+$/;
const PRINTABLE_SECRET_RE = /^[\x21-\x7e]+$/;
export const SECRET_MIN_CHARS = 16;
export const SECRET_MAX_CHARS = 256;

/** Validate a provider secret supplied by the admin. */
export function validateSecret(secret: unknown, opts: { urlSafe: boolean }): string {
  if (typeof secret !== 'string') throw invalid('secret must be a string', { field: 'secret' });
  if (secret.length < SECRET_MIN_CHARS || secret.length > SECRET_MAX_CHARS) {
    throw invalid(`secret must be ${SECRET_MIN_CHARS}..${SECRET_MAX_CHARS} characters`, { field: 'secret' });
  }
  if (!PRINTABLE_SECRET_RE.test(secret)) throw invalid('secret must be printable ASCII without spaces', { field: 'secret' });
  if (opts.urlSafe && !URL_SAFE_SECRET_RE.test(secret)) {
    throw invalid('secret for a sendgrid email source may only contain A-Z a-z 0-9 . _ ~ - (it is part of the Parse URL)', { field: 'secret' });
  }
  return secret;
}
