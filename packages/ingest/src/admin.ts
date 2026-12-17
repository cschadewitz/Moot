import { randomBytes } from 'node:crypto';
import {
  AGENT_ID_RE,
  isMootError,
  MootError,
  newIngestSourceId,
  type AdminContext,
  type CreateIngestSourceInput,
  type IngestKind,
  type IngestSourceAdmin,
  type IngestSourceView
} from '@moot/shared';
import { INGEST_KINDS, parseSourceConfig, validateSecret, type AnySourceConfig } from './config.js';
import type { Runtime } from './pipeline.js';
import { toView } from './store.js';

function invalid(message: string, details?: Record<string, unknown>): MootError {
  return new MootError('invalid_request', message, details ? { details } : {});
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 32 random bytes, base64url (URL-safe, so it also works as a SendGrid Parse URL password). */
export function generateIngestSecret(): string {
  return randomBytes(32).toString('base64url');
}

function needsUrlSafeSecret(kind: IngestKind, config: AnySourceConfig): boolean {
  return kind === 'email' && 'format' in config && config.format === 'sendgrid';
}

/** IngestSourceAdmin (exposed by @moot/api under /admin/v1/ingest-sources). */
export function createSourceAdmin(rt: Runtime): IngestSourceAdmin {
  const { store, agents, box, audit } = rt;

  async function record(ctx: AdminContext, verb: 'create' | 'update' | 'delete', target: string | null, err?: unknown): Promise<void> {
    await audit.record({
      agentId: null,
      action: `admin.ingest_source.${verb}`,
      target,
      ok: err === undefined,
      error: err === undefined ? null : isMootError(err) ? err.code : 'internal',
      ip: ctx.ip ?? null,
      channel: 'admin'
    });
  }

  /** default_to: every id an active agent, not the source agent itself. */
  async function checkDefaultTo(agentId: string, defaultTo: string[]): Promise<void> {
    if (defaultTo.includes(agentId)) {
      throw invalid('config.default_to may not include the source agent itself', { field: 'config.default_to' });
    }
    const unknown: string[] = [];
    for (const id of defaultTo) {
      const a = await agents.get(id);
      if (!a || a.status !== 'active') unknown.push(id);
    }
    if (unknown.length > 0) throw invalid('config.default_to names unknown or disabled agents', { field: 'config.default_to', unknown });
  }

  async function checkSourceAgent(agentId: unknown): Promise<string> {
    if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) throw invalid('agent_id must be an agent id', { field: 'agent_id' });
    if (agentId === 'moot') throw invalid('agent_id may not be the moot system agent', { field: 'agent_id' });
    const agent = await agents.get(agentId);
    if (!agent) throw invalid(`agent_id: unknown agent ${agentId}`, { field: 'agent_id' });
    if (agent.status !== 'active') throw invalid(`agent_id: agent ${agentId} is disabled`, { field: 'agent_id' });
    return agentId;
  }

  async function audited<T>(ctx: AdminContext, verb: 'create' | 'update' | 'delete', target: string | null, fn: () => Promise<T>): Promise<T> {
    try {
      const result = await fn();
      await record(ctx, verb, isPlainObject(result) && typeof result.id === 'string' ? result.id : target);
      return result;
    } catch (err) {
      await record(ctx, verb, target, err);
      throw err;
    }
  }

  return {
    async list(): Promise<IngestSourceView[]> {
      return (await store.listSources()).map(toView);
    },

    create(ctx: AdminContext, input: CreateIngestSourceInput): Promise<IngestSourceView & { secret?: string }> {
      return audited(ctx, 'create', null, async () => {
        if (!isPlainObject(input)) throw invalid('body must be a JSON object');
        const kind = input.kind;
        if (typeof kind !== 'string' || !INGEST_KINDS.includes(kind)) throw invalid('kind must be one of email, slack, github', { field: 'kind' });
        const agentId = await checkSourceAgent(input.agent_id);
        const config = parseSourceConfig(kind, input.config);
        await checkDefaultTo(agentId, config.default_to);
        const generated = input.secret === undefined || input.secret === null;
        const secret = generated ? generateIngestSecret() : validateSecret(input.secret, { urlSafe: needsUrlSafeSecret(kind, config) });
        const rec = await store.insertSource({
          id: newIngestSourceId(),
          kind,
          agentId,
          config: { ...config },
          secretCiphertext: box.encrypt(secret),
          enabled: true
        });
        const view = toView(rec);
        return generated ? { ...view, secret } : view;
      });
    },

    update(ctx: AdminContext, id: string, input: { enabled?: boolean; config?: Record<string, unknown>; secret?: string }): Promise<IngestSourceView> {
      return audited(ctx, 'update', typeof id === 'string' ? id : null, async () => {
        if (!isPlainObject(input)) throw invalid('body must be a JSON object');
        const rec = typeof id === 'string' ? await store.getSource(id) : null;
        if (!rec) throw new MootError('not_found', 'No such ingest source');
        const patch: { enabled?: boolean; config?: Record<string, unknown>; secretCiphertext?: string } = {};

        if (input.enabled !== undefined) {
          if (typeof input.enabled !== 'boolean') throw invalid('enabled must be a boolean', { field: 'enabled' });
          patch.enabled = input.enabled;
        }

        // config is merged over the stored one (PATCH semantics), then validated as a whole.
        let config: AnySourceConfig;
        if (input.config !== undefined) {
          if (!isPlainObject(input.config)) throw invalid('config must be an object', { field: 'config' });
          config = parseSourceConfig(rec.kind, { ...rec.config, ...input.config });
          await checkDefaultTo(rec.agentId, config.default_to);
          patch.config = { ...config };
        } else {
          config = parseSourceConfig(rec.kind, rec.config);
        }

        const urlSafe = needsUrlSafeSecret(rec.kind, config);
        if (input.secret !== undefined) {
          patch.secretCiphertext = box.encrypt(validateSecret(input.secret, { urlSafe }));
        } else if (urlSafe && rec.secretCiphertext) {
          // Switching an email source to sendgrid: the stored secret must work in the Parse URL.
          let current: string | null = null;
          try {
            current = box.decrypt(rec.secretCiphertext);
          } catch {
            current = null;
          }
          if (current === null || !/^[A-Za-z0-9._~-]+$/.test(current)) {
            throw invalid('a sendgrid email source needs a URL-safe secret; pass a new secret', { field: 'secret' });
          }
        }

        if (patch.enabled === undefined && patch.config === undefined && patch.secretCiphertext === undefined) return toView(rec);
        const updated = await store.updateSource(rec.id, patch);
        if (!updated) throw new MootError('not_found', 'No such ingest source');
        return toView(updated);
      });
    },

    delete(ctx: AdminContext, id: string): Promise<void> {
      return audited(ctx, 'delete', typeof id === 'string' ? id : null, async () => {
        const ok = typeof id === 'string' && (await store.deleteSource(id));
        if (!ok) throw new MootError('not_found', 'No such ingest source');
      });
    }
  };
}
