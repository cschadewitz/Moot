/** Test helpers: a recording node:http fake of the Moot server, and a runCli wrapper that captures output. */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runCli } from '@moot/cli';

export interface RecordedRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  rawBody: string;
  /** Parsed JSON body, or undefined when there was none. */
  body: unknown;
  /** Values of `:name` segments in the matched route. */
  params: Record<string, string>;
}

export interface Canned {
  status?: number;
  /** JSON body. */
  body?: unknown;
  /** Raw body (instead of JSON). */
  raw?: string;
  headers?: Record<string, string>;
}

type Handler = Canned | ((req: RecordedRequest) => Canned);

export class FakeServer {
  readonly requests: RecordedRequest[] = [];
  readonly #routes = new Map<string, Handler[]>();
  #server: Server | undefined;
  url = '';

  /** Queue responses for `METHOD /path` (`:name` segments match one path segment). The last one repeats. */
  on(method: string, path: string, ...responses: Handler[]): this {
    this.#routes.set(`${method} ${path}`, responses);
    return this;
  }

  #match(method: string, path: string): { queue: Handler[]; params: Record<string, string> } | undefined {
    const exact = this.#routes.get(`${method} ${path}`);
    if (exact) return { queue: exact, params: {} };
    for (const [key, queue] of this.#routes) {
      const [m, pattern] = key.split(' ') as [string, string];
      if (m !== method || !pattern.includes(':')) continue;
      const names: string[] = [];
      const re = new RegExp(
        '^' + pattern.replace(/:([A-Za-z_]+)/g, (_x, name: string) => (names.push(name), '([^/]+)')) + '$'
      );
      const hit = re.exec(path);
      if (hit) return { queue, params: Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(hit[i + 1]!)])) };
    }
    return undefined;
  }

  /** Requests other than GETs (the writes). */
  writes(): RecordedRequest[] {
    return this.requests.filter((r) => r.method !== 'GET');
  }

  calls(): string[] {
    return this.requests.map((r) => `${r.method} ${r.path}`);
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const u = new URL(req.url ?? '/', 'http://fake');
        let body: unknown;
        try {
          body = rawBody === '' ? undefined : JSON.parse(rawBody);
        } catch {
          body = undefined;
        }
        const rec: RecordedRequest = {
          method: req.method ?? 'GET',
          path: u.pathname,
          query: Object.fromEntries(u.searchParams),
          headers: req.headers,
          rawBody,
          body,
          params: {}
        };
        this.requests.push(rec);
        const route = this.#match(rec.method, rec.path);
        let handler: Handler | undefined;
        if (route) {
          rec.params = route.params;
          if (route.queue.length > 0) handler = route.queue.length > 1 ? route.queue.shift() : route.queue[0];
        }
        const canned: Canned = handler === undefined
          ? { status: 404, body: { error: { code: 'not_found', message: `no fake route for ${rec.method} ${rec.path}` } } }
          : typeof handler === 'function'
            ? handler(rec)
            : handler;
        const status = canned.status ?? 200;
        const headers: Record<string, string> = { ...(canned.headers ?? {}) };
        let payload = '';
        if (canned.raw !== undefined) payload = canned.raw;
        else if (canned.body !== undefined) {
          payload = JSON.stringify(canned.body);
          headers['content-type'] ??= 'application/json';
        }
        res.writeHead(status, headers);
        res.end(payload);
      });
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    if (!this.#server) return;
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
  }
}

/** A URL on which nothing listens. */
export async function closedPortUrl(): Promise<string> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

export interface RunOptions {
  env?: Record<string, string | undefined>;
  stdin?: string;
  configPath?: string;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  stdinReads: number;
}

export async function run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  let stdout = '';
  let stderr = '';
  let stdinReads = 0;
  const code = await runCli(argv, {
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
    env: opts.env ?? {},
    configPath: opts.configPath ?? '/nonexistent/moot/config.json',
    readStdin: async () => {
      stdinReads++;
      if (opts.stdin === undefined) throw new Error('test did not provide stdin');
      return opts.stdin;
    }
  });
  return { code, stdout, stderr, stdinReads };
}

export const TOKEN = 'moot_sk_participant_test_token_0123456789';
export const ADMIN_TOKEN = 'admin_test_token_abcdefghijklmnopqrstuvwxyz';

/** Env pointing the CLI at a fake server with both tokens set. */
export function envFor(server: FakeServer, extra: Record<string, string> = {}): Record<string, string> {
  return { MOOT_URL: server.url, MOOT_TOKEN: TOKEN, MOOT_ADMIN_TOKEN: ADMIN_TOKEN, ...extra };
}
