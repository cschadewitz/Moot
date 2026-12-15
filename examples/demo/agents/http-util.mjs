// Small node:http helpers shared by the demo agents.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MAX_BODY_BYTES = 256 * 1024;

export class BodyTooLargeError extends Error {}

/** Raw request body as a UTF-8 string (signatures are computed over these exact bytes). */
export function readRawBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new BodyTooLargeError(`body over ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

export function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

/** Human-readable one-line logger: "2026-12-15T17:00:01Z [fake-grok] message key=value". */
export function createLogger(name, stream = process.stdout) {
  const fmt = (v) => (typeof v === 'string' ? (/\s/.test(v) ? JSON.stringify(v) : v) : JSON.stringify(v));
  const line = (level, msg, fields = {}) => {
    const extras = Object.entries(fields)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${fmt(v)}`)
      .join(' ');
    const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    stream.write(`${ts} [${name}] ${level === 'info' ? '' : `${level.toUpperCase()} `}${msg}${extras ? ` ${extras}` : ''}\n`);
  };
  return {
    info: (msg, fields) => line('info', msg, fields),
    warn: (msg, fields) => line('warn', msg, fields),
    error: (msg, fields) => line('error', msg, fields)
  };
}

/** Keep a bounded list (newest last) so /state stays small on a long-running demo. */
export function pushBounded(list, item, max = 200) {
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
  return item;
}

/** Promise chain that runs async jobs one at a time, so two wakes never race each other. */
export function createSerialQueue(onError = () => {}) {
  let tail = Promise.resolve();
  return {
    push(job) {
      const run = tail.then(job).catch(onError);
      tail = run;
      return run;
    },
    idle() {
      return tail;
    }
  };
}

/** True when this module is the script node was started with (so modules can be imported by tests). */
export function isMain(importMetaUrl) {
  if (!process.argv[1]) return false;
  try {
    return importMetaUrl === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
