import type { AgentDirectory, ApprovalAdmin, ApprovalService, AuditLog, CoreAdmin, Db, HealthService, Logger, Maintenance, MessageService, MootConfig, Notifier, SettingsService, SigningService, StatsService, TokenVerifier } from '@moot/shared';
import { createCoreAdmin } from './admin.js';
import { createAgentDirectory } from './agents.js';
import { createApprovals } from './approvals.js';
import { createAuditLog } from './audit.js';
import { createHealth } from './health.js';
import { createMaintenance } from './maintenance.js';
import { createMessageService } from './messages.js';
import { createNotifier } from './notifier.js';
import { createSettings } from './settings.js';
import { createSigning } from './signing.js';
import { createStats } from './stats.js';
import { createStaticTokenVerifier } from './tokens.js';

export interface CoreDeps {
  db: Db;
  config: MootConfig;
  logger: Logger;
}

export interface Core {
  audit: AuditLog;
  notifier: Notifier;
  agents: AgentDirectory;
  messages: MessageService;
  staticTokens: TokenVerifier;
  admin: CoreAdmin;
  maintenance: Maintenance;
  settings: SettingsService;
  stats: StatsService;
  health: HealthService;
  /** Statements signed with Moot's own key. */
  signing: SigningService;
  approvals: ApprovalService;
  /** Owner sign-in only: never expose it to the admin token. */
  approvalAdmin: ApprovalAdmin;
}

/** Core mailbox: agents, credentials, threads, messages, limits, audit, owner alerts, retention. */
export function createCore(deps: CoreDeps): Core {
  const { db, config, logger } = deps;
  const audit = createAuditLog(db, config, logger);
  const signing = createSigning(db, config);
  const settings = createSettings(db, config, audit);
  const notifier = createNotifier(db, config, logger, audit, settings);
  const agents = createAgentDirectory(db, config, logger);
  const messages = createMessageService({ db, config, logger, audit, notifier, settings });
  const staticTokens = createStaticTokenVerifier(db, logger, audit, notifier);
  const maintenance = createMaintenance(db, settings, logger, notifier);
  const admin = createCoreAdmin(db, config, audit, maintenance, messages, settings);
  const stats = createStats(db);
  const health = createHealth(db, settings);
  const approvals = createApprovals({ db, config, audit, settings, signing });
  return { audit, notifier, agents, messages, staticTokens, admin, maintenance, settings, stats, health, signing, approvals: approvals.service, approvalAdmin: approvals.admin };
}

export type { AdminAgentViewWithSecret } from './admin.js';
export { SECRET_PATTERNS, scanForSecrets } from './secret-scan.js';
