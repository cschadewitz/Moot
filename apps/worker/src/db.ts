/**
 * Db for Cloudflare Workers.
 *
 * A Worker may not use an I/O object (a socket) created by another request, so nothing here outlives one call:
 * query() and transaction() each open a pg Client on the Hyperdrive connection string, run, and close it.
 * Hyperdrive keeps the real connection pool to Postgres on Cloudflare's side, so a connect is cheap.
 *
 * LISTEN needs a long-lived connection, which a Worker cannot keep across requests, so listen() rejects.
 * Core's wait_for_messages then polls every second (its documented fallback) and still caps at 20 s.
 *
 * pg picks its Cloudflare socket (pg-cloudflare, `cloudflare:sockets`) when it runs in workerd; under Node
 * (this package's tests) the same code uses node:net.
 */
import pg from 'pg';
import type { Db, Queryable, QueryResult } from '@moot/shared';

// Same as @moot/db: bigint (int8) columns come back as JS numbers.
pg.types.setTypeParser(20, (v: string) => Number(v));

export const LISTEN_UNAVAILABLE = 'LISTEN is not available on Cloudflare Workers; wait_for_messages polls instead';

export interface WorkerDbOptions {
  /** Give up connecting after this many ms (default 10 000). */
  connectTimeoutMs?: number;
}

function wrap(client: pg.Client): Queryable {
  return {
    async query<R>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      const res = await client.query(text, params as unknown[] | undefined);
      return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
    }
  };
}

/** connectionString is read on every call, so pass a function to follow a binding. */
export function createWorkerDb(connectionString: string | (() => string), opts: WorkerDbOptions = {}): Db {
  const url = typeof connectionString === 'function' ? connectionString : () => connectionString;

  async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url(), connectionTimeoutMillis: opts.connectTimeoutMs ?? 10_000 });
    // A socket error after the query finished must not become an unhandled 'error' event.
    client.on('error', () => {});
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  return {
    query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      return withClient((client) => wrap(client).query<R>(text, params));
    },
    transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      return withClient(async (client) => {
        await client.query('BEGIN');
        try {
          const result = await fn(wrap(client));
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        }
      });
    },
    listen(): Promise<() => Promise<void>> {
      return Promise.reject(new Error(LISTEN_UNAVAILABLE));
    },
    async close(): Promise<void> {
      /* nothing is pooled in the Worker */
    }
  };
}
