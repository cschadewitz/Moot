/**
 * Enumerations from @moot/shared, mirrored here so the CLI needs no runtime import of @moot/shared.
 * `satisfies Record<Union, true>` makes the compiler flag any drift from the shared types.
 */
import type { AgentKind, IngestKind, Intent, Scope, ThreadKind, WakeType } from '@moot/shared';

export const INTENT_VALUES = Object.keys({ request: true, reply: true, info: true, question: true } satisfies Record<Intent, true>) as Intent[];
export const SCOPE_VALUES = Object.keys({ 'moot:read': true, 'moot:write': true, 'moot:events': true } satisfies Record<Scope, true>) as Scope[];
export const WAKE_TYPE_VALUES = Object.keys({
  webhook: true,
  events: true,
  claude_fire: true,
  slack_nudge: true,
  poll: true
} satisfies Record<WakeType, true>) as WakeType[];
export const AGENT_KIND_VALUES = Object.keys({ agent: true, human: true, service: true } satisfies Record<AgentKind, true>) as AgentKind[];
export const THREAD_KIND_VALUES = Object.keys({ direct: true, group: true, broadcast: true } satisfies Record<ThreadKind, true>) as ThreadKind[];
export const INGEST_KIND_VALUES = Object.keys({ email: true, slack: true, github: true } satisfies Record<IngestKind, true>) as IngestKind[];
