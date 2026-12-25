import type { Hono } from 'hono';
import type {
  ApprovalService,
  AuditLog,
  CoreAdmin,
  EventsService,
  HealthService,
  IdentityService,
  IngestSourceAdmin,
  KeyAdmin,
  Logger,
  MessageService,
  MootConfig,
  OAuthClientAdmin,
  SettingsService,
  SigningService,
  StatsService,
  TokenVerifier
} from '@moot/shared';
import type { AuthFailureLimiter } from './limiter.js';

/** Composition contract (contracts/README.md "Package exports"). */
export interface ApiDeps {
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  messages: MessageService;
  identity: IdentityService;
  /** Whose public keys are published. */
  signing: Pick<SigningService, 'jwks'>;
  approvals: ApprovalService;
  events: EventsService;
  verifiers: TokenVerifier[];
  admin: { core: CoreAdmin; oauth: OAuthClientAdmin; ingest: IngestSourceAdmin; settings: SettingsService; stats: StatsService; health: HealthService; keys: KeyAdmin };
}

export interface ApiModule {
  routes: Hono;
}

/** Internal: dependencies plus per-process state shared by the handlers. */
export interface ApiRuntime extends ApiDeps {
  limiter: AuthFailureLimiter;
}
