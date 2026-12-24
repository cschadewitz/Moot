/**
 * The mailbox operations, shared by the MCP tools and the REST mirror so both apply the
 * same scope, write and validation rules before calling MessageService.
 */
import type { z } from 'zod';
import type { ApprovalService, IdentityService, MessageService, RequestContext, Scope } from '@moot/shared';
import {
  AckSchema,
  GetMessageProofSchema,
  ListAgentsSchema,
  ListThreadsSchema,
  PostMessageSchema,
  ProveIdentitySchema,
  ReadMessagesSchema,
  RequestApprovalSchema,
  UpdateThreadMembersSchema,
  UseApprovalSchema,
  VerifyProofSchema,
  WaitForMessagesSchema
} from './validation.js';

export type ToolName =
  | 'list_agents'
  | 'read_messages'
  | 'list_threads'
  | 'wait_for_messages'
  | 'post_message'
  | 'ack'
  | 'update_thread_members'
  | 'prove_identity'
  | 'get_message_proof'
  | 'verify_proof'
  | 'request_approval'
  | 'use_approval';

/** The services the operations call. ApiRuntime has them all. */
export interface OperationServices {
  messages: MessageService;
  identity: IdentityService;
  approvals: ApprovalService;
}

export interface Operation<S extends z.ZodType = z.ZodType> {
  name: ToolName;
  /** Scope the caller's credential must carry. */
  scope: Scope;
  /** Write operations also require Principal.canWrite (read-only agents get read_only_agent, not a scope challenge). */
  write: boolean;
  schema: S;
  run(services: OperationServices, ctx: RequestContext, input: z.output<S>, signal?: AbortSignal): Promise<object>;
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
    run: ({ messages }, ctx) => messages.listAgents(ctx)
  }),
  read_messages: op({
    name: 'read_messages',
    scope: 'moot:read',
    write: false,
    schema: ReadMessagesSchema,
    run: ({ messages }, ctx, input) => messages.readMessages(ctx, input)
  }),
  list_threads: op({
    name: 'list_threads',
    scope: 'moot:read',
    write: false,
    schema: ListThreadsSchema,
    run: ({ messages }, ctx, input) => messages.listThreads(ctx, input)
  }),
  wait_for_messages: op({
    name: 'wait_for_messages',
    scope: 'moot:read',
    write: false,
    schema: WaitForMessagesSchema,
    run: ({ messages }, ctx, input, signal) => messages.waitForMessages(ctx, input, signal)
  }),
  post_message: op({
    name: 'post_message',
    scope: 'moot:write',
    write: true,
    schema: PostMessageSchema,
    run: ({ messages }, ctx, input) => messages.postMessage(ctx, input)
  }),
  ack: op({
    name: 'ack',
    scope: 'moot:write',
    write: true,
    schema: AckSchema,
    run: ({ messages }, ctx, input) => messages.ack(ctx, input)
  }),
  update_thread_members: op({
    name: 'update_thread_members',
    scope: 'moot:write',
    write: true,
    schema: UpdateThreadMembersSchema,
    run: ({ messages }, ctx, input) => messages.updateThreadMembers(ctx, input)
  }),
  // These store nothing but an audit row, so a read-only agent has an identity too.
  prove_identity: op({
    name: 'prove_identity',
    scope: 'moot:read',
    write: false,
    schema: ProveIdentitySchema,
    run: ({ identity }, ctx, input) => identity.proveIdentity(ctx, input)
  }),
  get_message_proof: op({
    name: 'get_message_proof',
    scope: 'moot:read',
    write: false,
    schema: GetMessageProofSchema,
    run: ({ identity }, ctx, input) => identity.getMessageProof(ctx, input)
  }),
  verify_proof: op({
    name: 'verify_proof',
    scope: 'moot:read',
    write: false,
    schema: VerifyProofSchema,
    run: ({ identity }, ctx, input) => identity.verifyProof(ctx, input)
  }),
  request_approval: op({
    name: 'request_approval',
    scope: 'moot:write',
    write: true,
    schema: RequestApprovalSchema,
    run: ({ approvals }, ctx, input) => approvals.requestApproval(ctx, input)
  }),
  use_approval: op({
    name: 'use_approval',
    scope: 'moot:write',
    write: true,
    schema: UseApprovalSchema,
    run: ({ approvals }, ctx, input) => approvals.useApproval(ctx, input)
  })
} as const satisfies Record<ToolName, Operation<z.ZodType>>;

export function getOperation(name: string): Operation | null {
  return Object.hasOwn(OPERATIONS, name) ? (OPERATIONS[name as ToolName] as unknown as Operation) : null;
}
