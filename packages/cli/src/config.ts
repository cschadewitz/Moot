import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { UsageError } from './errors.js';
import { isRecord } from './http.js';

/** `~/.config/moot/config.json` (contracts/config.md, CLI configuration). */
export interface CliConfigFile {
  url?: string;
  token?: string;
  admin_token?: string;
}

export interface CliFlags {
  url?: string;
  token?: string;
  adminToken?: string;
}

export type ConfigSource = 'flag' | 'env' | 'file';

export interface ResolvedConfig {
  url?: string;
  token?: string;
  adminToken?: string;
  /** Where each value came from (for messages; never the values themselves). */
  sources: { url?: ConfigSource; token?: ConfigSource; adminToken?: ConfigSource };
}

export function defaultConfigPath(home: string = homedir()): string {
  return join(home, '.config', 'moot', 'config.json');
}

/**
 * Reads the config file. A missing file is an empty config; an unreadable or malformed one is a UsageError.
 * `warn` receives a warning when the file is readable by other users (it holds tokens).
 */
export function readConfigFile(path: string, warn?: (message: string) => void): CliConfigFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new UsageError(`Cannot read config file ${path}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`Config file ${path} is not valid JSON`);
  }
  if (!isRecord(parsed)) throw new UsageError(`Config file ${path} must contain a JSON object`);
  const out: CliConfigFile = {};
  for (const key of ['url', 'token', 'admin_token'] as const) {
    const v = parsed[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') throw new UsageError(`Config file ${path}: "${key}" must be a string`);
    if (v.trim() !== '') out[key] = v.trim();
  }
  if (warn && process.platform !== 'win32' && (out.token || out.admin_token)) {
    try {
      if ((statSync(path).mode & 0o077) !== 0) {
        warn(`config file ${path} holds tokens but is readable by other users; run: chmod 600 ${path}`);
      }
    } catch {
      // stat failure is not worth an error
    }
  }
  return out;
}

const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.trim() !== '' ? v.trim() : undefined);

/** Precedence: flags, then environment (MOOT_URL, MOOT_TOKEN, MOOT_ADMIN_TOKEN), then the config file. */
export function resolveConfig(flags: CliFlags, env: Record<string, string | undefined>, file: CliConfigFile): ResolvedConfig {
  const resolved: ResolvedConfig = { sources: {} };
  const pick = (
    key: 'url' | 'token' | 'adminToken',
    flag: string | undefined,
    envValue: string | undefined,
    fileValue: string | undefined
  ): void => {
    const candidates: Array<[string | undefined, ConfigSource]> = [
      [nonEmpty(flag), 'flag'],
      [nonEmpty(envValue), 'env'],
      [nonEmpty(fileValue), 'file']
    ];
    for (const [value, source] of candidates) {
      if (value !== undefined) {
        resolved[key] = value;
        resolved.sources[key] = source;
        return;
      }
    }
  };
  pick('url', flags.url, env.MOOT_URL, file.url);
  pick('token', flags.token, env.MOOT_TOKEN, file.token);
  pick('adminToken', flags.adminToken, env.MOOT_ADMIN_TOKEN, file.admin_token);
  return resolved;
}
