/**
 * Per-IP authentication failure limiter (contracts/http-api.md "Authentication", step 4):
 * more than 30 failures from one IP within 5 minutes blocks that IP for 5 minutes. In memory, per process.
 */

export interface AuthFailureLimiterOptions {
  /** Failures allowed inside the window; one more blocks the IP. Default 30. */
  maxFailures?: number;
  /** Sliding window (ms). Default 5 minutes. */
  windowMs?: number;
  /** Block duration (ms). Default 5 minutes. */
  blockMs?: number;
  /** Upper bound on tracked IPs, to keep memory bounded. Default 10,000. */
  maxEntries?: number;
  /** Clock (ms since epoch). Default Date.now. */
  now?: () => number;
}

interface Entry {
  failures: number[];
  blockedUntil: number;
}

/** Key used when the client IP is unknown. */
const UNKNOWN_IP = 'unknown';

export class AuthFailureLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly blockMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();

  constructor(opts: AuthFailureLimiterOptions = {}) {
    this.maxFailures = opts.maxFailures ?? 30;
    this.windowMs = opts.windowMs ?? 5 * 60 * 1000;
    this.blockMs = opts.blockMs ?? 5 * 60 * 1000;
    this.maxEntries = opts.maxEntries ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  /** Seconds until this IP may authenticate again, or 0 when it is not blocked. */
  retryAfter(ip: string | null | undefined): number {
    const key = ip || UNKNOWN_IP;
    const entry = this.entries.get(key);
    if (!entry) return 0;
    const now = this.now();
    if (entry.blockedUntil > now) return Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000));
    if (entry.blockedUntil !== 0) {
      entry.blockedUntil = 0;
      this.prune(entry, now);
      if (entry.failures.length === 0) this.entries.delete(key);
    }
    return 0;
  }

  /** Records one failure. Returns the seconds the IP is now blocked for, or 0 when it is not blocked. */
  recordFailure(ip: string | null | undefined): number {
    const key = ip || UNKNOWN_IP;
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry) {
      this.makeRoom(now);
      entry = { failures: [], blockedUntil: 0 };
      this.entries.set(key, entry);
    }
    if (entry.blockedUntil > now) return Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000));
    this.prune(entry, now);
    entry.failures.push(now);
    if (entry.failures.length > this.maxFailures) {
      entry.blockedUntil = now + this.blockMs;
      entry.failures = [];
      return Math.ceil(this.blockMs / 1000);
    }
    return 0;
  }

  /** Number of tracked IPs (tests and diagnostics). */
  get size(): number {
    return this.entries.size;
  }

  private prune(entry: Entry, now: number): void {
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < entry.failures.length && entry.failures[i]! <= cutoff) i++;
    if (i > 0) entry.failures.splice(0, i);
  }

  private makeRoom(now: number): void {
    if (this.entries.size < this.maxEntries) return;
    for (const [key, entry] of this.entries) {
      this.prune(entry, now);
      if (entry.blockedUntil <= now && entry.failures.length === 0) this.entries.delete(key);
    }
    // Still full: drop the oldest tracked IPs (Map keeps insertion order).
    for (const key of this.entries.keys()) {
      if (this.entries.size < this.maxEntries) break;
      this.entries.delete(key);
    }
  }
}
