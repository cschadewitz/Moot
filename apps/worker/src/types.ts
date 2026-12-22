/**
 * The few Cloudflare Workers runtime types this package uses, declared here so the package type-checks with the
 * repository's Node settings (no @cloudflare/workers-types, whose globals clash with @types/node).
 */

/** Hyperdrive binding (https://developers.cloudflare.com/hyperdrive/). */
export interface HyperdriveBinding {
  /** postgres:// URL of the Hyperdrive proxy for this Worker; open a new client per request with it. */
  readonly connectionString: string;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  /** Values from the caller of a service binding (unused by Moot). */
  readonly props: unknown;
}

export interface ScheduledController {
  /** Time the cron run was scheduled for, in ms since the epoch. */
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry(): void;
}

/**
 * Worker bindings. Plain-text vars and secrets arrive as strings and carry the same names as the Node
 * environment variables (contracts/config.md). HYPERDRIVE is required unless DATABASE_URL is set.
 */
export interface WorkerEnv {
  HYPERDRIVE?: HyperdriveBinding;
  [binding: string]: unknown;
}

export interface WorkerHandlers {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void>;
}
