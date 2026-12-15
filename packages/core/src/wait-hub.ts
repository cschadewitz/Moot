import type { Db, Logger } from '@moot/shared';

type Callback = () => void;

/**
 * One shared LISTEN moot_message connection per core instance, fanned out to in-process waiters
 * by recipient id. Sharing matters: a LISTEN holds a pool connection, so one per waiting request
 * would exhaust the pool. If LISTEN cannot be set up, callers fall back to polling and the hub
 * retries later.
 */
export class WaitHub {
  private readonly waiters = new Map<string, Set<Callback>>();
  private listening = false;
  private starting: Promise<void> | null = null;
  private retryAt = 0;

  constructor(
    private readonly db: Db,
    private readonly logger: Logger,
    private readonly retryMs = 30_000
  ) {}

  /** Register a callback for notifications about agentId. Returns the unregister function. */
  add(agentId: string, cb: Callback): () => void {
    let set = this.waiters.get(agentId);
    if (!set) {
      set = new Set();
      this.waiters.set(agentId, set);
    }
    set.add(cb);
    return () => {
      const s = this.waiters.get(agentId);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) this.waiters.delete(agentId);
    };
  }

  /** True when the shared LISTEN is active; false means the caller should poll. */
  async ensureListening(): Promise<boolean> {
    if (this.listening) return true;
    if (Date.now() < this.retryAt) return false;
    if (!this.starting) {
      this.starting = this.db
        .listen('moot_message', (payload) => this.fire(payload))
        .then(
          () => {
            this.listening = true;
          },
          (err: unknown) => {
            this.retryAt = Date.now() + this.retryMs;
            this.logger.warn('LISTEN moot_message failed; wait_for_messages falls back to polling', {
              err: err instanceof Error ? err.message : String(err)
            });
          }
        )
        .finally(() => {
          this.starting = null;
        });
    }
    await this.starting;
    return this.listening;
  }

  private fire(agentId: string): void {
    const set = this.waiters.get(agentId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb();
      } catch {
        /* a waiter callback never throws in practice; never let one break the others */
      }
    }
  }
}
