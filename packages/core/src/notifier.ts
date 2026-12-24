import { type AuditLog, type Db, type Logger, type MootConfig, type NotificationKind, type Notifier, type SettingsService } from '@moot/shared';
import { SYSTEM_AGENT_ID } from './agents.js';
import type { MessageSigner } from './signing.js';
import { insertMessage, insertThread } from './store.js';
import { holdSettings, lockSender } from './util.js';

/**
 * Owner notifications (design Q10): a Moot message from the system agent `moot` to
 * config.notifyAgentId. Bypasses per-agent limits, the secret scan and hop rules, but creates
 * deliveries and wake_outbox rows so the recipient is woken. Never throws.
 *
 * `text` must be built from ids and counts only: the recipient is an AI agent, so untrusted text
 * (message bodies, subjects) must never be forwarded through an alert.
 */
export function createNotifier(db: Db, config: MootConfig, logger: Logger, audit: AuditLog, settings: SettingsService, sign: MessageSigner): Notifier {
  return {
    async notifyOwner(kind: NotificationKind, text: string, opts?: { dedupeKey?: string }): Promise<void> {
      try {
        const target = config.notifyAgentId;
        const outcome = await db.transaction(async (tx) => {
          if (opts?.dedupeKey) {
            const claim = await tx.query(
              `INSERT INTO owner_notifications (dedupe_key, kind, sent_at) VALUES ($1, $2, now())
               ON CONFLICT (dedupe_key) DO UPDATE SET kind = excluded.kind, sent_at = excluded.sent_at
               WHERE owner_notifications.sent_at <= now() - interval '24 hours'
               RETURNING 1`,
              [opts.dedupeKey, kind]
            );
            if (claim.rowCount === 0) return { type: 'deduped' as const };
          }
          if (!target || target === SYSTEM_AGENT_ID) return { type: 'log' as const, reason: 'no_notify_agent' };
          const agent = await tx.query<{ status: string }>('SELECT status FROM agents WHERE id = $1', [target]);
          const status = agent.rows[0]?.status;
          if (status === undefined) return { type: 'log' as const, reason: 'notify_agent_unknown' };
          if (status !== 'active') return { type: 'log' as const, reason: 'notify_agent_disabled' };

          await lockSender(tx, SYSTEM_AGENT_ID);
          await holdSettings(tx);
          const { max_hops } = await settings.get(tx);
          const threadId = await insertThread(tx, {
            subject: `Moot alert: ${kind}`,
            createdBy: SYSTEM_AGENT_ID,
            maxHops: max_hops,
            participants: [SYSTEM_AGENT_ID, target]
          });
          const msg = await insertMessage(tx, {
            threadId,
            from: SYSTEM_AGENT_ID,
            body: text,
            intent: null,
            inReplyTo: null,
            hop: 0,
            source: 'service',
            idempotencyKey: null,
            recipients: [target]
          }, sign);
          return { type: 'sent' as const, messageId: msg?.id ?? null, threadId };
        });

        if (outcome.type === 'deduped') {
          logger.debug('owner notification deduplicated', { kind });
          return;
        }
        if (outcome.type === 'log') {
          logger.warn('owner notification (not delivered: no notify agent)', { kind, reason: outcome.reason, text });
          await audit.record({ agentId: null, action: 'notify.owner', target: kind, ok: false, error: outcome.reason, channel: 'system' });
          return;
        }
        logger.info('owner notified', { kind, message_id: outcome.messageId, notify_agent: target });
        await audit.record({ agentId: null, action: 'notify.owner', target: outcome.messageId, ok: true, channel: 'system' });
      } catch (err) {
        logger.error('owner notification failed', { kind, err: err instanceof Error ? err.message : String(err) });
      }
    }
  };
}
