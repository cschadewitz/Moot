# Moot contracts

These files are the agreements between Moot's components. Each component is built in its own
workspace against these contracts. If a contract is wrong or missing something, **do not work
around it**: request a change from the lead (see "Changing a contract").

Read in this order:

1. [decisions.md](decisions.md): how the design doc's open questions were answered, and where the build differs from its platform choices.
2. This file: components, package boundaries, conventions.
3. [database.md](database.md): schema ownership and migration ranges (`packages/db/migrations/0001_init.sql` is the shared schema).
4. [http-api.md](http-api.md): MCP transport, the tools, REST mirror, admin API, errors.
5. [auth.md](auth.md): tokens, scopes, OAuth server, owner sign-in.
6. [events-and-wake.md](events-and-wake.md): MCP Events, wake outbox, wake adapters, alerts.
7. [ingest.md](ingest.md): email, Slack and GitHub ingest.
8. [groups.md](groups.md): group and broadcast threads, mentions, members, history.
9. [settings.md](settings.md): runtime settings, pause, the change log.
10. [stats.md](stats.md): message statistics and agent health.
11. [admin-ui.md](admin-ui.md): the owner's admin pages.
12. [approvals.md](approvals.md): owner approvals passed through another agent.
13. [identity.md](identity.md): signing keys, message proofs, identity statements, agents' own keys.
14. [config.md](config.md): environment variables, process roles, health checks, container contract.

Code-level contract: `packages/shared/src` (types, errors, interfaces, crypto, webhook signing, config)
and `packages/db` (Db implementation, migration runner, `createTestDb`).

## Components

| Component | Package / dir | Owns | Depends on (interfaces only) |
|---|---|---|---|
| Shared contracts | `packages/shared`, `packages/db`, `contracts/` | Types, interfaces, crypto, shared schema `0001` | (lead) |
| Core mailbox | `packages/core` | agents, credentials, threads, messages, deliveries, limits, hop/loop rules, secret scanning, audit, owner notifications, retention, static-token verifier, `CoreAdmin`, `SettingsService`, `StatsService`, `HealthService`, `SigningService`, `IdentityService`, `KeyAdmin`, `ApprovalService`, `ApprovalAdmin` | `Db` |
| OAuth server | `packages/oauth` | OAuth 2.1 AS (metadata, DCR, CIMD, authorize page + owner sign-in, token, revoke), OAuth token verifier, `OAuthClientAdmin`, `OwnerAuth` (sign-in for the admin pages), tables `0200-0299` | `Db`, `AuditLog`, `AgentDirectory`, `SettingsService` |
| API | `packages/api` | `/mcp` (Streamable HTTP JSON-RPC, hand-written), `/v1/*` REST mirror, `/admin/v1/*`, bearer auth middleware, per-IP auth-failure limiter | `MessageService`, `EventsService`, `TokenVerifier[]`, `CoreAdmin`, `OAuthClientAdmin`, `IngestSourceAdmin`, `AuditLog` |
| Admin pages | `packages/admin-ui` | `/admin` HTML pages for the owner | `OwnerAuth`, `CoreAdmin`, `SettingsService`, `StatsService`, `HealthService` |
| Delivery | `packages/delivery` | MCP Events (`events/list|subscribe|unsubscribe`, callback verification, SSRF-safe fetch), wake dispatcher (outbox, debounce, caps, retries), adapters (webhook, events, claude_fire, slack_nudge), wake-no-read monitor, tables `0300-0399` | `Db`, `AuditLog`, `AgentDirectory`, `Notifier`, `SettingsService` |
| Ingest | `packages/ingest` | `/ingest/email|slack|github/:sourceId`, sender verification, thread routing, `IngestSourceAdmin`, tables `0400-0499` | `Db`, `AuditLog`, `AgentDirectory`, `MessageService` |
| CLI | `packages/cli` | `moot` command: participant commands over the REST mirror, admin commands over `/admin/v1` | HTTP only |
| Server | `apps/server` | Composition: config, migrations, Hono app, `/healthz`, `/readyz`, process roles | all packages (lead) |
| Local stack | `deploy/`, `examples/demo` | Dockerfile, docker compose, local demo agents | container contract in config.md |
| Cloudflare (deployment) | `apps/worker`, `apps/email-relay`, `infra/cloudflare` | Worker entrypoint (Hyperdrive Db, cron dispatcher, bundled migrations), optional email relay Worker, Cloudflare Terraform | same composition as `apps/server` |

## Package exports (composition contract)

Every runtime package exports one factory. `apps/server` wires them like this:

```ts
const db = createDb(config.databaseUrl);            // @moot/db
await migrate(db);
const core = createCore({ db, config, logger });     // @moot/core
const oauth = createOAuth({ db, config, logger, audit: core.audit, agents: core.agents, settings: core.settings });
const delivery = createDelivery({ db, config, logger, audit: core.audit, agents: core.agents, notifier: core.notifier, settings: core.settings });
const ingest = createIngest({ db, config, logger, audit: core.audit, agents: core.agents, messages: core.messages });
const api = createApi({
  config, logger, audit: core.audit, messages: core.messages, identity: core.identity, signing: core.signing, approvals: core.approvals, events: delivery.events,
  verifiers: [core.staticTokens, oauth.tokens],
  admin: { core: core.admin, oauth: oauth.clients, ingest: ingest.sources, settings: core.settings, stats: core.stats, health: core.health, keys: core.keys }
});
const adminUi = createAdminUi({ config, logger, owner: oauth.owner, core: core.admin, oauth: oauth.clients, settings: core.settings, stats: core.stats, health: core.health, keys: core.keys, approvals: core.approvalAdmin }); // @moot/admin-ui
app.route('/', oauth.routes);   // /.well-known/oauth-*, /oauth/*
app.route('/', api.routes);     // /mcp, /v1/*, /admin/v1/*
app.route('/', adminUi.routes); // /admin, /admin/*
app.route('/', ingest.routes);  // /ingest/*
// dispatcher role: delivery.dispatcher.start(); setInterval(() => core.maintenance.runOnce(), 60_000);
//                  oauth.cleanup() at most once an hour
```

Exact shapes (each package's `src/index.ts` must export these names):

```ts
// @moot/core
export interface CoreDeps { db: Db; config: MootConfig; logger: Logger }
export interface Core {
  audit: AuditLog; notifier: Notifier; agents: AgentDirectory; messages: MessageService;
  staticTokens: TokenVerifier; admin: CoreAdmin; maintenance: Maintenance;
  settings: SettingsService; stats: StatsService; health: HealthService;
  signing: SigningService; identity: IdentityService; keys: KeyAdmin;
  approvals: ApprovalService; approvalAdmin: ApprovalAdmin;
}
export function createCore(deps: CoreDeps): Core;

// @moot/oauth
export interface OAuthDeps {
  db: Db; config: MootConfig; logger: Logger; audit: AuditLog; agents: AgentDirectory;
  settings: Pick<SettingsService, 'get'>;
  /** Test hook: transport for CIMD fetches and GitHub sign-in calls (URL/address checks still apply). */ fetchImpl?: typeof fetch;
  /** Test hook: clock for expiries, lockouts and rate limits. */ clock?: () => Date;
}
export interface OAuthModule {
  routes: Hono; tokens: TokenVerifier; clients: OAuthClientAdmin; owner: OwnerAuth;
  /** Delete stale unbound clients, expired codes and tokens, old rate-limit rows. The dispatcher calls it hourly. */
  cleanup(now?: Date): Promise<CleanupResult>;
}
export function createOAuth(deps: OAuthDeps): OAuthModule;

// @moot/delivery
export interface DeliveryDeps {
  db: Db; config: MootConfig; logger: Logger; audit: AuditLog; agents: AgentDirectory; notifier: Notifier;
  settings: Pick<SettingsService, 'get'>;
  /** Test hook: replaces the SSRF-safe fetch. */ fetchImpl?: typeof fetch;
}
export interface DeliveryModule { events: EventsService; dispatcher: WakeDispatcher }
/** options: test knobs (now, timeoutMs, resolve, leaseMs, stopGraceMs), see events-and-wake.md "Testing expectations". */
export function createDelivery(deps: DeliveryDeps, options?: DeliveryOptions): DeliveryModule;

// @moot/ingest
export interface IngestDeps {
  db: Db; config: MootConfig; logger: Logger; audit: AuditLog; agents: AgentDirectory; messages: MessageService;
  /** Test hook: clock for signature timestamps and de-duplication pruning. */ now?: () => Date;
}
export interface IngestModule { routes: Hono; sources: IngestSourceAdmin }
export function createIngest(deps: IngestDeps): IngestModule;

// @moot/api
export interface ApiDeps {
  config: MootConfig; logger: Logger; audit: AuditLog; messages: MessageService; approvals: ApprovalService; events: EventsService;
  identity: IdentityService; signing: Pick<SigningService, 'jwks'>;
  verifiers: TokenVerifier[];
  admin: { core: CoreAdmin; oauth: OAuthClientAdmin; ingest: IngestSourceAdmin; settings: SettingsService; stats: StatsService; health: HealthService; keys: KeyAdmin };
}
export interface ApiModule { routes: Hono }
export function createApi(deps: ApiDeps): ApiModule;
```

`AgentDirectory` (in `@moot/shared` `interfaces.ts`, implemented by core) also has
`touchLastSeen(agentId, at?)`, which records that an agent authenticated (`agents.last_seen_at`, throttled to once a
minute); the OAuth token verifier uses it so OAuth agents show a `last_seen` like static-token agents.

`Hono` is the class from the `hono` package (root-pinned `^5`). Routes are registered with absolute
paths (e.g. `routes.post('/mcp', ...)`) so mounting at `/` works. A package must not register routes
outside its own prefixes.

## Conventions

- **Language and runtime:** TypeScript (ESM, `"type": "module"`), Node 22, `strict`. Build with `tsc -b`.
  Imports between packages use the package name (`@moot/shared`); relative imports use `.js` suffixes.
- **Package layout:** `packages/<name>/{package.json,tsconfig.json,src/index.ts,test/*.test.ts}`.
  `package.json` name `@moot/<name>`, `"type": "module"`, `main: dist/index.js`, `types: dist/index.d.ts`,
  scripts `build` and `typecheck` = `tsc -b`. `tsconfig.json` extends `../../tsconfig.base.json` with
  `rootDir: src`, `outDir: dist` and `references` to the packages it imports (`../shared`, `../db`).
  Copy `packages/db` as the template.
- **Dependencies:** keep them few. Pre-approved: `hono`, `@hono/node-server`, `pg`, `zod` (v4), `ulid`,
  `ipaddr.js`, `commander`. Anything else: say why in your final report. Put a dependency in your
  own package's `package.json`, never the root. **Do not commit `package-lock.json`** (the lead regenerates it).
- **Tests:** vitest. Tests import `@moot/*` from source (root `vitest.config.ts` aliases them), so no build is
  needed. Database tests use `createTestDb()` from `@moot/db` against
  `MOOT_TEST_DATABASE_URL` (default `postgres://moot:moot@127.0.0.1:5432/moot`), one database per test file,
  dropped in `afterAll`. Run a package's tests with `npx vitest run packages/<name>` from the repo root.
- **Validation:** validate every external input (tool arguments, REST bodies, webhooks) with zod or hand-written
  checks and answer `invalid_request` / `InvalidParams` with a clear message. Unknown fields are ignored.
- **SQL:** parameterized only. Timestamps are `timestamptz`; wire format is ISO 8601 UTC with `Z`
  (`new Date(x).toISOString()`).
- **Secrets:** never log or audit tokens, secrets or message bodies. Store tokens hashed (`hashToken`) and
  provider secrets encrypted (`createSecretBox(config.encryptionKey)`).
- **Errors:** services throw `MootError` (application) or `JsonRpcError` (MCP protocol methods only).
- **Time:** take `now` from an injectable clock where behaviour depends on time (debounce, expiry), so tests
  do not sleep.

## Audit actions

Every component records its own actions through `AuditLog.record`. Action names:

| Area | Actions |
|---|---|
| core | `agents.list`, `messages.post`, `messages.read`, `messages.wait`, `messages.ack`, `threads.list`, `threads.members`, `approvals.request`, `approvals.use` (error = the status when refused), `thread.closed`, `auth.static_ok` (not recorded per call; last_used only), `auth.revoked_token`, `notify.owner`, `identity.prove`, `identity.message_proof`, `identity.verify` |
| api | `auth.failed` (no agent; target = token prefix shape only, e.g. `moot_sk_`), `auth.insufficient_scope` |
| admin (core/oauth/ingest) | `admin.<object>.<verb>`, e.g. `admin.agent.create`, `admin.approval.approve`, `admin.credential.revoke`, `admin.oauth_client.bind`, `admin.oauth_client.disconnect`, `admin.ingest_source.create`, `admin.purge` |
| oauth | `oauth.register`, `oauth.authorize`, `oauth.owner_login`, `oauth.token`, `oauth.refresh`, `oauth.refresh_reuse`, `oauth.revoke` |
| delivery | `events.subscribe`, `events.unsubscribe`, `events.verify`, `wake.sent`, `wake.failed`, `wake.dead`, `wake.skipped`, `wake.fire` (target = Claude session URL) |
| ingest | `ingest.accepted`, `ingest.rejected` (error = reason) |
| server | `dispatcher.started` (once per dispatcher process start; target = `<version>[+<commit>][@<revision>]`) |

## Changing a contract

Workers do not edit `contracts/`, `packages/shared`, `packages/db/migrations/0001_init.sql` or another
component's package. If you need a change:

1. Prefer an additive change inside your own package or migration range.
2. Otherwise describe the change (file, exact new shape, why, who is affected) under a
   **"Contract change requests"** heading in your final report, and code against the shape you propose
   behind a small local adapter so the lead can reconcile it at integration.
3. The lead updates the contract, tells the affected components, and integrates.
