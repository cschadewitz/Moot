import type { AgentDirectory, AuditLog, CoreAdmin, Db, Logger, Maintenance, MessageService, MootConfig, Notifier, TokenVerifier } from '@moot/shared';
import { createCoreAdmin } from './admin.js';
import { createAgentDirectory } from './agents.js';
import { createAuditLog } from './audit.js';
import { createMaintenance } from './maintenance.js';
import { createMessageService } from './messages.js';
import { createNotifier } from './notifier.js';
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
}

/** Core mailbox: agents, credentials, threads, messages, limits, audit, owner alerts, retention. */
export function createCore(deps: CoreDeps): Core {
  const { db, config, logger } = deps;
  const audit = createAuditLog(db, config, logger);
  const notifier = createNotifier(db, config, logger, audit);
  const agents = createAgentDirectory(db, config, logger);
  const messages = createMessageService({ db, config, logger, audit, notifier });
  const staticTokens = createStaticTokenVerifier(db, logger, audit, notifier);
  const maintenance = createMaintenance(db, config, logger, notifier);
  const admin = createCoreAdmin(db, config, audit, maintenance);
  return { audit, notifier, agents, messages, staticTokens, admin, maintenance };
}

export type { AdminAgentViewWithSecret } from './admin.js';
export { SECRET_PATTERNS, scanForSecrets } from './secret-scan.js';
