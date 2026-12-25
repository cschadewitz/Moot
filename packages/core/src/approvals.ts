/** Owner approvals (contracts/approvals.md): an agent asks, the signed-in owner decides, the same agent uses it once. */
import {
  LIMITS,
  MootError,
  newApprovalId,
  sha256Hex,
  type AdminContext,
  type ApprovalAdmin,
  type ApprovalService,
  type ApprovalStatus,
  type ApprovalView,
  type AuditLog,
  type Db,
  type MootConfig,
  type Queryable,
  type RequestApprovalInput,
  type RequestApprovalResult,
  type RequestContext,
  type SettingsService,
  type SigningService,
  type UseApprovalInput,
  type UseApprovalResult
} from '@moot/shared';
import { loadAgentRow, type AgentRow } from './agents.js';
import { lockActiveHuman, ownerAgent } from './owner.js';
import { admitWrite } from './pause.js';
import { scanForSecrets } from './secret-scan.js';
import { asInput, errorCode, holdSettings, invalid, iso, isoReq, lockSender, optClampedInt, optString } from './util.js';

const TOKEN_TYPE = 'moot-approval+jwt';
const APPROVAL_ID_RE = /^apr_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Characters that show as nothing, or that reorder the text around them: the owner must see what they approve. Control
 * characters (but not tab and line feed), format characters such as zero-width and bidirectional ones, line and
 * paragraph separators, private-use and unassigned characters, and the blank Hangul fillers.
 */
const HIDDEN_CHARS = /(?![\t\n])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\u115f\u1160\u3164\uffa0]/u;

interface ApprovalRow {
  id: string;
  agent_id: string;
  owner_id: string;
  owner_version: number;
  action: string;
  action_sha256: string;
  message_id: string | null;
  status: Exclude<ApprovalStatus, 'expired' | 'void'>;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  used_at: Date | null;
  token: string | null;
}

interface ApprovalViewRow extends ApprovalRow {
  agent_name: string;
  current_owner_version: number;
  owner_name: string;
  thread_id: string | null;
  from_id: string | null;
  from_name: string | null;
}

const VIEW_SQL = `SELECT p.*, a.display_name AS agent_name, a.owner_version AS current_owner_version, o.display_name AS owner_name,
       m.thread_id, m.from_agent AS from_id, f.display_name AS from_name
  FROM approvals p
  JOIN agents a ON a.id = p.agent_id
  JOIN agents o ON o.id = p.owner_id
  LEFT JOIN messages m ON m.id = p.message_id
  LEFT JOIN agents f ON f.id = m.from_agent`;

/** `ownerVersion`: the agent's current agents.owner_version. */
function statusAt(r: Pick<ApprovalRow, 'status' | 'expires_at' | 'owner_version'>, ownerVersion: number, now: Date): ApprovalStatus {
  if (r.status !== 'pending' && r.status !== 'approved') return r.status;
  if (r.owner_version !== ownerVersion) return 'void';
  return r.expires_at <= now ? 'expired' : r.status;
}

function toView(r: ApprovalViewRow, now: Date): ApprovalView {
  const status = statusAt(r, r.current_owner_version, now);
  return {
    id: r.id,
    agent: { id: r.agent_id, name: r.agent_name },
    owner: { id: r.owner_id, name: r.owner_name },
    action: r.action,
    asked_in:
      r.message_id !== null && r.thread_id !== null && r.from_id !== null
        ? { message_id: r.message_id, thread_id: r.thread_id, from: { id: r.from_id, name: r.from_name ?? r.from_id } }
        : null,
    status,
    created_at: isoReq(r.created_at),
    expires_at: isoReq(r.expires_at),
    decided_at: iso(r.decided_at),
    used_at: iso(r.used_at),
    token: status === 'approved' ? r.token : null
  };
}

const NOT_AUTHORIZED: Record<ApprovalStatus, string> = {
  pending: 'Your owner has not decided yet.',
  approved: 'This approval cannot be used.',
  denied: 'Your owner denied this request.',
  withdrawn: 'Your owner took this approval back.',
  void: 'Your owner was changed after you asked, so this no longer counts. Ask again if the action is still needed.',
  used: 'This approval was already used. Each one works once: ask again if the action must be repeated.',
  expired: 'This request or approval has lapsed. Ask again if the action is still needed.'
};

function requireEnabled(agent: AgentRow): void {
  if (!agent.can_use_approvals) {
    throw new MootError('forbidden', 'Approvals through Moot are off for this agent. Your owner can turn them on for you on the Moot admin page. Until then, get the approval from your user outside Moot.');
  }
}

export interface ApprovalDeps {
  db: Db;
  config: MootConfig;
  audit: AuditLog;
  settings: SettingsService;
  signing: SigningService;
}

export function createApprovals(deps: ApprovalDeps): { service: ApprovalService; admin: ApprovalAdmin } {
  const { db, config, audit, settings, signing } = deps;

  /** Run `fn` and record how it ended. */
  async function audited<T>(ctx: RequestContext, action: string, target: string | null, fn: () => Promise<{ result: T; target: string; error?: string }>): Promise<T> {
    const entry = { agentId: ctx.principal.agentId, action, ip: ctx.ip ?? null, channel: ctx.channel };
    try {
      const done = await fn();
      await audit.record({ ...entry, target: done.target, ok: done.error === undefined, ...(done.error !== undefined ? { error: done.error } : {}) });
      return done.result;
    } catch (e) {
      await audit.record({ ...entry, target, ok: false, error: errorCode(e) });
      throw e;
    }
  }

  /** The agent's owner, held as it is until the transaction ends, or null when nobody can approve for it now. */
  async function activeOwner(tx: Queryable, agent: AgentRow): Promise<AgentRow | null> {
    if (agent.owner_id === null) return null;
    const r = await tx.query<AgentRow>(`SELECT * FROM agents WHERE id = $1 AND kind = 'human' AND status = 'active' FOR SHARE`, [agent.owner_id]);
    return r.rows[0] ?? null;
  }

  const service: ApprovalService = {
    async requestApproval(ctx: RequestContext, raw: RequestApprovalInput): Promise<RequestApprovalResult> {
      const me = ctx.principal.agentId;
      return audited(ctx, 'approvals.request', null, async () => {
        const o = asInput(raw);
        const action = optString(o.action, 'action', LIMITS.maxApprovalActionChars)?.replace(/\r\n?/g, '\n').trim();
        if (!action) throw invalid('action is required: say exactly what you would do');
        if (HIDDEN_CHARS.test(action)) {
          throw invalid('action must be plain text without hidden, control or direction-changing characters (joined emoji count as such)');
        }
        const pattern = scanForSecrets(action);
        if (pattern) throw new MootError('secret_detected', 'The action looks like it contains a credential. Describe it without the secret.', { details: { pattern } });
        const messageId = optString(o.message_id, 'message_id', 64) ?? null;

        const { row, owner } = await db.transaction(async (tx) => {
          // One at a time per agent, for the count and for the search for the same request.
          await lockSender(tx, me);
          const { agent } = await admitWrite(tx, me, settings);
          requireEnabled(agent);
          const owner = await activeOwner(tx, agent);
          if (!owner) throw new MootError('conflict', 'Nobody is recorded as your owner, or your owner is disabled, so nobody can approve this. Your owner can set it on the Moot admin page, under Agents.');
          if (messageId !== null) {
            const m = await tx.query('SELECT 1 FROM deliveries WHERE message_id = $1 AND agent_id = $2', [messageId, me]);
            if (m.rowCount === 0) throw invalid('message_id must be a message you received');
          }
          const hash = sha256Hex(action);
          const open = await tx.query<ApprovalRow>(`SELECT * FROM approvals WHERE agent_id = $1 AND status = 'pending' AND expires_at > now() AND owner_version = $2`, [me, agent.owner_version]);
          const same = open.rows.find((r) => r.action_sha256 === hash && r.message_id === messageId);
          if (same) return { row: same, owner };
          if (open.rows.length >= LIMITS.maxOpenApprovals) {
            throw new MootError('conflict', `You already have ${LIMITS.maxOpenApprovals} requests your owner has not decided. Wait until some are decided or lapse.`);
          }
          const ins = await tx.query<ApprovalRow>(
            `INSERT INTO approvals (id, agent_id, owner_id, owner_version, action, action_sha256, message_id, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [newApprovalId(), me, owner.id, agent.owner_version, action, hash, messageId, new Date(Date.now() + LIMITS.approvalRequestTtlMs)]
          );
          return { row: ins.rows[0]!, owner };
        });
        return {
          target: row.id,
          result: {
            approval_id: row.id,
            status: 'pending' as const,
            action: row.action,
            owner: { id: owner.id, name: owner.display_name },
            approve_url: `${config.publicBaseUrl}/admin/approvals/${row.id}`,
            expires_at: isoReq(row.expires_at)
          }
        };
      });
    },

    async useApproval(ctx: RequestContext, raw: UseApprovalInput): Promise<UseApprovalResult> {
      const me = ctx.principal.agentId;
      return audited(ctx, 'approvals.use', null, async () => {
        // Chat apps wrap long lines; neither form has spaces of its own.
        const given = optString(asInput(raw).approval, 'approval', 4000)?.replace(/\s+/g, '');
        if (!given) throw invalid('approval is required: the signed approval or its id');
        const notFound = (): MootError => new MootError('not_found', 'No request of yours has this approval. Only the agent that asked can use it.');

        let id = given;
        let signedHash: string | null = null;
        if (!APPROVAL_ID_RE.test(given)) {
          const v = await signing.verify(TOKEN_TYPE, given);
          if (!v.ok && v.reason === 'expired') throw invalid('This approval has lapsed. Do not act on it: ask again if the action is still needed.');
          if (!v.ok) throw invalid('This is not a valid approval from this Moot. Copy the signed approval whole, or pass the approval id. Do not act on it.');
          const { jti, sub, action_sha256 } = v.claims;
          if (typeof jti !== 'string' || typeof action_sha256 !== 'string' || sub !== me) throw notFound();
          id = jti;
          signedHash = action_sha256;
        }

        return db.transaction(async (tx) => {
          const { agent } = await admitWrite(tx, me, settings);
          requireEnabled(agent);
          const owner = await activeOwner(tx, agent);
          const r = await tx.query<ApprovalRow>('SELECT * FROM approvals WHERE id = $1 AND agent_id = $2 FOR UPDATE', [id, me]);
          const row = r.rows[0];
          if (!row || (signedHash !== null && signedHash !== row.action_sha256)) throw notFound();

          const refuse = (status: ApprovalStatus, reason: string): { result: UseApprovalResult; target: string; error: string } => ({
            target: row.id,
            error: status === 'approved' ? 'owner_inactive' : status,
            result: { authorized: false, approval_id: row.id, status, reason }
          });
          // Read after the lock: waiting for it must not let an approval outlive its time.
          const now = new Date();
          const status = statusAt(row, agent.owner_version, now);
          if (status !== 'approved') return refuse(status, NOT_AUTHORIZED[status]);
          if (!owner) {
            return refuse('approved', 'Your owner is disabled, so this does not count.');
          }
          await tx.query(`UPDATE approvals SET status = 'used', used_at = $2 WHERE id = $1`, [row.id, now]);
          return {
            target: row.id,
            result: {
              authorized: true,
              approval_id: row.id,
              status: 'used' as const,
              action: row.action,
              approved_by: { id: owner.id, name: owner.display_name },
              approved_at: isoReq(row.decided_at!)
            }
          };
        });
      });
    }
  };

  async function view(id: string): Promise<ApprovalView> {
    const r = await db.query<ApprovalViewRow>(`${VIEW_SQL} WHERE p.id = $1`, [id]);
    if (!r.rows[0]) throw new MootError('not_found', 'There is no such approval request. Old ones are deleted with the activity log.');
    return toView(r.rows[0], new Date());
  }

  function requireOwnerSession(ctx: AdminContext): string {
    if (!ctx.actor?.startsWith('owner:')) throw new MootError('forbidden', 'Only the owner, signed in to the admin pages, can decide on approvals.');
    return ctx.actor;
  }

  /** Change one request as the signed-in owner. Locks settings, the agent, its owner, then the request, as useApproval does. */
  async function change(ctx: AdminContext, id: string, verb: 'approve' | 'deny' | 'withdraw', fn: (tx: Queryable, row: ApprovalRow, status: ApprovalStatus, actor: string) => Promise<void>): Promise<ApprovalView> {
    const entry = { agentId: null, action: `admin.approval.${verb}`, target: id, ip: ctx.ip ?? null, channel: 'admin' as const };
    try {
      const actor = requireOwnerSession(ctx);
      const agentId = (await view(id)).agent.id;
      await db.transaction(async (tx) => {
        await holdSettings(tx);
        const agent = (await tx.query<AgentRow>('SELECT * FROM agents WHERE id = $1 FOR SHARE', [agentId])).rows[0]!;
        const me = await ownerAgent(tx, settings);
        // Still active when the decision is stored.
        if ((await lockActiveHuman(tx, me.id)) === null) throw new MootError('forbidden', `${me.display_name} is disabled, so nobody can decide for them.`);
        const row = (await tx.query<ApprovalRow>('SELECT * FROM approvals WHERE id = $1 FOR UPDATE', [id])).rows[0];
        if (!row) throw new MootError('not_found', 'There is no such approval request.');
        if (agent.owner_id !== me.id) {
          const owner = agent.owner_id === null ? null : await loadAgentRow(tx, agent.owner_id);
          throw new MootError('forbidden', `You are signed in as ${me.display_name}, but the owner of ${agent.display_name} is ${owner?.display_name ?? 'not recorded'}.`);
        }
        const status = statusAt(row, agent.owner_version, new Date());
        if (status === 'void') throw new MootError('conflict', `The owner of ${agent.display_name} was changed after it asked. It has to ask again.`);
        await fn(tx, row, status, actor);
      });
      await audit.record({ ...entry, ok: true });
    } catch (e) {
      await audit.record({ ...entry, ok: false, error: errorCode(e) });
      throw e;
    }
    return view(id);
  }

  const admin: ApprovalAdmin = {
    async list(_ctx, q) {
      const limit = optClampedInt(q.limit, 'limit', 1, 200) ?? 50;
      const isOpen = `(p.status IN ('pending', 'approved') AND p.expires_at > now() AND p.owner_version = a.owner_version)`;
      const r = await db.query<ApprovalViewRow>(`${VIEW_SQL} WHERE ${q.open ? isOpen : `NOT ${isOpen}`} ORDER BY p.created_at DESC, p.id DESC LIMIT $1`, [limit]);
      const now = new Date();
      return r.rows.map((x) => toView(x, now));
    },
    get: (_ctx, id) => view(id),

    async decide(ctx, id, decision) {
      if (decision !== 'approve' && decision !== 'deny') throw invalid('decision must be approve or deny');
      return change(ctx, id, decision, async (tx, row, status, actor) => {
        const now = new Date();
        if (status !== 'pending') throw new MootError('conflict', status === 'expired' ? 'This request has lapsed. The agent has to ask again.' : `This request was already decided: ${status}.`);
        if (decision === 'deny') {
          await tx.query(`UPDATE approvals SET status = 'denied', decided_at = $2, decided_by = $3 WHERE id = $1`, [id, now, actor]);
          return;
        }
        // The signature carries whole seconds.
        const iat = Math.floor(now.getTime() / 1000);
        const exp = iat + LIMITS.approvalTtlMs / 1000;
        const { token } = await signing.sign(TOKEN_TYPE, { sub: row.agent_id, jti: row.id, owner: row.owner_id, action_sha256: row.action_sha256, iat, exp }, tx);
        await tx.query(`UPDATE approvals SET status = 'approved', decided_at = $2, decided_by = $3, expires_at = $4, token = $5 WHERE id = $1`, [
          id,
          now,
          actor,
          new Date(exp * 1000),
          token
        ]);
      });
    },

    withdraw: (ctx, id) =>
      change(ctx, id, 'withdraw', async (tx, _row, status) => {
        if (status !== 'approved') throw new MootError('conflict', status === 'used' ? 'The agent has already used this approval.' : `There is nothing to withdraw: this request is ${status}.`);
        await tx.query(`UPDATE approvals SET status = 'withdrawn' WHERE id = $1`, [id]);
      })
  };

  return { service, admin };
}
