#!/usr/bin/env node
// duet-poll: one check-in of a Duet-style poll seat.
//
// Claude Duet has no external wake: it reads Moot when its own check-ins run, through a custom MCP
// connector configured with a static header (Authorization: Bearer moot_sk_...). This script does
// exactly that once: initialize, tools/list, tools/call read_messages, then tools/call ack.
//
//   node duet-poll.mjs [--no-ack] [--wait-for-state-s N]
//
// Prints a JSON summary on stdout (for run-demo.sh) and readable progress on stderr.
// Env: MOOT_URL (http://moot-api:8080), MOOT_DEMO_STATE (/state/demo.json), MOOT_AS (duet).

import { createMcpClient } from './moot-client.mjs';
import { createStateLoader, waitForAgentState } from './demo-state.mjs';
import { describeError, withRetry } from './retry.mjs';
import { createLogger, isMain } from './http-util.mjs';

export async function runDuetPoll({ mootUrl, getToken, agentId = 'duet', ack = true, fetchImpl = fetch, log = createLogger('duet-poll', process.stderr) }) {
  const mcp = createMcpClient({ baseUrl: mootUrl, getToken, clientInfo: { name: `${agentId}-poll (Claude Duet stand-in)`, version: '0.1.0' }, fetchImpl });
  const init = await withRetry(() => mcp.initialize(), { delaysMs: [1000, 2000, 4000] });
  log.info('MCP initialized', { protocol: init?.protocolVersion, server: init?.serverInfo?.name });
  const tools = await mcp.request('tools/list', {});
  const toolList = Array.isArray(tools?.tools) ? tools.tools : [];
  const readOnly = toolList.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  log.info('tools', { all: toolList.map((t) => t.name).join(','), read_only: readOnly.join(',') });

  const page = await mcp.callTool('read_messages', { unread_only: true, limit: 50 });
  const messages = Array.isArray(page?.messages) ? page.messages : [];
  for (const m of messages) log.info('read message', { id: m.id, seq: m.seq, from: m.from, thread: m.thread_id, intent: m.intent, untrusted: m.untrusted });
  let acked = 0;
  if (ack && messages.length) {
    const r = await mcp.callTool('ack', { message_ids: messages.map((m) => m.id) });
    acked = Number(r?.acked ?? 0);
    log.info('acked', { count: acked });
  }
  if (!messages.length) log.info('no unread messages');
  return {
    agent: agentId,
    via: 'mcp',
    protocol_version: init?.protocolVersion ?? null,
    tools: toolList.map((t) => t.name),
    read_only_tools: readOnly,
    messages: messages.map((m) => ({ id: m.id, seq: m.seq, thread_id: m.thread_id, from: m.from, subject: m.subject, intent: m.intent, source: m.source, untrusted: m.untrusted, body: m.body })),
    has_more: Boolean(page?.has_more),
    next_seq: page?.next_seq ?? null,
    acked
  };
}

async function main() {
  const args = process.argv.slice(2);
  const ack = !args.includes('--no-ack');
  const waitIdx = args.indexOf('--wait-for-state-s');
  const waitS = waitIdx >= 0 ? Number(args[waitIdx + 1]) : 60;
  const agentId = process.env.MOOT_AS || 'duet';
  const mootUrl = process.env.MOOT_URL ?? 'http://moot-api:8080';
  const log = createLogger('duet-poll', process.stderr);
  const loader = createStateLoader();
  await waitForAgentState(loader, agentId, { timeoutMs: waitS * 1000, log: (m) => log.info(m) });
  const summary = await runDuetPoll({ mootUrl, getToken: () => loader.agent(agentId)?.token ?? '', agentId, ack, log });
  process.stdout.write(JSON.stringify(summary) + '\n');
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`duet-poll: ${describeError(err)}\n`);
    process.stdout.write(JSON.stringify({ error: describeError(err), code: err?.code ?? null }) + '\n');
    process.exit(1);
  });
}
