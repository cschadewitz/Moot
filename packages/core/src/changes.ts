import type { AdminContext, Queryable } from '@moot/shared';

export interface FieldChange {
  /** 'value' for a setting, the field name for an agent (contracts/settings.md, "Change log"). */
  field: string;
  /** Never a secret or a wake URL: use "set" / "changed" / null for those. */
  old: unknown;
  new: unknown;
}

export const actorOf = (ctx: AdminContext | undefined): string => ctx?.actor ?? 'admin-token';

/** Add the fields that really changed to the change log, in the transaction that changes them. */
export async function recordChanges(tx: Queryable, ctx: AdminContext, targetType: 'setting' | 'agent', target: string, changes: readonly FieldChange[]): Promise<void> {
  for (const c of changes) {
    const [before, after] = [JSON.stringify(c.old ?? null), JSON.stringify(c.new ?? null)];
    if (before === after) continue;
    await tx.query(
      `INSERT INTO settings_changes (actor, target_type, target, field, old_value, new_value) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
      [actorOf(ctx), targetType, target, c.field, before, after]
    );
  }
}
