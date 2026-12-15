/**
 * @moot/ingest: email, Slack and GitHub ingest adapters (contracts/ingest.md).
 *
 * Every accepted inbound item is posted through MessageService.postMessage as the source's agent,
 * on channel email | slack | github, so core limits, secret scanning, hop rules and audit all apply.
 */
import { Hono, type Context } from 'hono';
import {
  createSecretBox,
  type AgentDirectory,
  type AuditLog,
  type Db,
  type IngestSourceAdmin,
  type Logger,
  type MessageService,
  type MootConfig
} from '@moot/shared';
import { createSourceAdmin } from './admin.js';
import { handleEmail } from './email.js';
import { handleGithub } from './github.js';
import { errorResponse } from './http.js';
import type { Runtime } from './pipeline.js';
import { handleSlack } from './slack.js';
import { createStore } from './store.js';

export interface IngestDeps {
  db: Db;
  config: MootConfig;
  logger: Logger;
  audit: AuditLog;
  agents: AgentDirectory;
  messages: MessageService;
  /** Test hook: clock for signature timestamp windows and de-duplication bookkeeping. Defaults to the system clock. */
  now?: () => Date;
}

export interface IngestModule {
  routes: Hono;
  sources: IngestSourceAdmin;
}

export function createIngest(deps: IngestDeps): IngestModule {
  const rt: Runtime = {
    config: deps.config,
    logger: deps.logger,
    audit: deps.audit,
    agents: deps.agents,
    messages: deps.messages,
    store: createStore(deps.db),
    box: createSecretBox(deps.config.encryptionKey),
    now: deps.now ?? (() => new Date()),
    pruneState: { last: 0 }
  };

  /** Unexpected failures (database down, ...) answer a generic 503 so providers that retry will. */
  const guard =
    (kind: string, handler: (rt: Runtime, c: Context) => Promise<Response>) =>
    async (c: Context): Promise<Response> => {
      try {
        return await handler(rt, c);
      } catch (err) {
        rt.logger.error('ingest handler failed', { kind, err: err instanceof Error ? err.message : String(err) });
        return errorResponse(503);
      }
    };

  const routes = new Hono();
  routes.post('/ingest/email/:sourceId', guard('email', handleEmail));
  routes.post('/ingest/slack/:sourceId', guard('slack', handleSlack));
  routes.post('/ingest/github/:sourceId', guard('github', handleGithub));

  return { routes, sources: createSourceAdmin(rt) };
}
