/**
 * The mailbox operations, shared by the MCP tools and the REST mirror so both apply the
 * same scope, write and validation rules before calling MessageService.
 */
import type { z } from 'zod';
import type { MessageService, RequestContext, Scope } from '@moot/shared';
import {
  AckSchema,
  ListAgentsSchema,
  ListThreadsSchema,
  PostMessageSchema,
  ReadMessagesSchema,
  UpdateThreadMembersSchema,
  WaitForMessagesSchema
} from './validation.js';

export type ToolName =
  | 'list_agents'
  | 'read_messages'
  | 'list_threads'
  | 'wait_for_messages'
  | 'post_message'
  | 'ack'
  | 'update_thread_members';

export interface Operation<S extends z.ZodType = z.ZodType> {
  name: ToolName;
  /** Scope the caller's credential must carry. */
  scope: Scope;
  /** Write operations also require Principal.canWrite (read-only agents get read_only_agent, not a scope challenge). */
  write: boolean;
  schema: S;
  run(messages: MessageService, ctx: RequestContext, input: z.output<S>, signal?: AbortSignal): Promise<object>;
}

function op<S extends z.ZodType>(o: Operation<S>): Operation<S> {
  return o;
}

export const OPERATIONS = {
  list_agents: op({
    name: 'list_agents',
    scope: 'moot:read',
    write: false,
    schema: ListAgentsSchema,
    run: (m, ctx) => m.listAgents(ctx)
  }),
  read_messages: op({
    name: 'read_messages',
    scope: 'moot:read',
    write: false,
    schema: ReadMessagesSchema,
    run: (m, ctx, input) => m.readMessages(ctx, input)
  }),
  list_threads: op({
    name: 'list_threads',
    scope: 'moot:read',
    write: false,
    schema: ListThreadsSchema,
    run: (m, ctx, input) => m.listThreads(ctx, input)
  }),
  wait_for_messages: op({
    name: 'wait_for_messages',
    scope: 'moot:read',
    write: false,
    schema: WaitForMessagesSchema,
    run: (m, ctx, input, signal) => m.waitForMessages(ctx, input, signal)
  }),
  post_message: op({
    name: 'post_message',
    scope: 'moot:write',
    write: true,
    schema: PostMessageSchema,
    run: (m, ctx, input) => m.postMessage(ctx, input)
  }),
  ack: op({
    name: 'ack',
    scope: 'moot:write',
    write: true,
    schema: AckSchema,
    run: (m, ctx, input) => m.ack(ctx, input)
  }),
  update_thread_members: op({
    name: 'update_thread_members',
    scope: 'moot:write',
    write: true,
    schema: UpdateThreadMembersSchema,
    run: (m, ctx, input) => m.updateThreadMembers(ctx, input)
  })
} as const satisfies Record<ToolName, Operation<z.ZodType>>;

export function getOperation(name: string): Operation | null {
  return Object.hasOwn(OPERATIONS, name) ? (OPERATIONS[name as ToolName] as unknown as Operation) : null;
}
