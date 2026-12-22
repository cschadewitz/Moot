/**
 * Minimal database interface every component codes against (implemented by @moot/db over node-postgres).
 * Use parameterized SQL only ($1, $2, ...). Never interpolate values into SQL text.
 */
export interface QueryResult<R> {
  rows: R[];
  rowCount: number;
}

export interface Queryable {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>>;
}

export interface Db extends Queryable {
  /** Run fn in a transaction (BEGIN/COMMIT, ROLLBACK on throw). */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /**
   * Postgres LISTEN on a channel. Returns an unsubscribe function.
   * Core NOTIFYs 'moot_message' with the recipient agent id as payload after each post (used by wait_for_messages).
   */
  listen(channel: string, onPayload: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}
