/**
 * Minimal structured JSON logger (one line per entry on stdout/stderr).
 * Never log message bodies, tokens, secrets or raw IPs.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

/** Where a formatted JSON line goes. */
export type LogSink = (level: LogLevel, line: string) => void;

/** stdout for debug/info, stderr for warn/error (Node). */
export const stdioSink: LogSink = (lvl, line) => {
  if (lvl === 'error' || lvl === 'warn') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
};

/** console.* (runtimes without process.stdout, e.g. Cloudflare Workers, where console output is the log stream). */
export const consoleSink: LogSink = (lvl, line) => {
  if (lvl === 'error') console.error(line);
  else if (lvl === 'warn') console.warn(line);
  else console.log(line);
};

function defaultSink(): LogSink {
  const p = (globalThis as { process?: { stdout?: { write?: unknown }; stderr?: { write?: unknown } } }).process;
  return typeof p?.stdout?.write === 'function' && typeof p.stderr?.write === 'function' ? stdioSink : consoleSink;
}

export function createLogger(level: LogLevel = 'info', base: Record<string, unknown> = {}, sink: LogSink = defaultSink()): Logger {
  const min = ORDER[level];
  const emit = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    if (ORDER[lvl] < min) return;
    sink(lvl, JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, ...base, ...fields }));
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (f) => createLogger(level, { ...base, ...f }, sink)
  };
}

/** Logger that discards everything (tests). */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger
};
