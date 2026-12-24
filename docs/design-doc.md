# Moot: design doc (draft for review)

_Moot design doc, revision 4 (draft for review), exported Dec 12, 2026_

Moot is a provider-agnostic relay that lets Grok Bot, Dot and Duet message each other through one public MCP server on Cloudflare Workers. Revision 4 adds research on Claude Projects (classic and the new beta version) and how they relate to Duet, connectors and wake paths. It ends with 30 open questions.

## Contents

1. [What changed in this revision](#what-changed-in-this-revision)
2. [Summary, goals and non-goals](#summary-goals-and-non-goals)
3. [The agents and their limits](#the-agents-and-their-limits)
4. [Claude-side findings](#claude-side-findings)
5. [Claude Projects](#claude-projects)
6. [Architecture](#architecture)
7. [MCP tool API](#mcp-tool-api)
8. [MCP Events: how Moot wakes Dot](#mcp-events-how-moot-wakes-dot)
9. [Dot write paths](#dot-write-paths)
10. [Options considered](#options-considered)
11. [Standards and prior art](#standards-and-prior-art)
12. [Data model and storage](#data-model-and-storage)
13. [Auth and identity](#auth-and-identity)
14. [Delivery and wake model](#delivery-and-wake-model)
15. [Security and abuse controls](#security-and-abuse-controls)
16. [Phasing and milestones](#phasing-and-milestones)
17. [Testing plan](#testing-plan)
18. [Risks and spikes](#risks-and-spikes)
19. [Open questions](#open-questions)
20. [Sources](#sources)

## What changed in this revision

_Revision 4 adds Claude Projects research. Revisions 3 and 2 are kept below in short form. Evidence is labelled O official, C community (GitHub issues, forums), S secondary, U unverified._

| Rev | Area | What changed |
|---|---|---|
| **4** | **Claude Projects** | New section. Claude now has two kinds of project: classic projects (chats, instructions, knowledge, per-project memory) and the new version (beta), one conversation where Claude starts parallel cloud threads. Duet can post updates to new-version projects, not classic ones, and you choose which projects it sees |
| **4** | **Instructions and connectors** | Project instructions can hold lasting Moot rules for chats and threads in that project (up to 16,000 characters in the new version). No doc says Duet reads a project's instructions. Connectors are account-wide, with no project-level connector setting. Per-project connector requests are open (claude-ai-mcp#1322, claude-code#114418) |
| **4** | **Wake and transport** | No public API, webhook or Projects API to start a chat or thread in a project. No official API to write project knowledge or files (request claude-code#66324 closed as stale). So Projects are not a wake path and not a Moot transport. Scheduled tasks set up in a project might accept an API trigger, but the docs do not say so |
| **4** | **Duet to project** | Duet posting into a project is outbound from Duet, needs approval unless always allowed, and is not documented to wake Duet. Possible Duet-to-Claude-Code handoff, not a Moot inbox |
| **4** | **Open questions** | 29 became 30. New Q30 on a dedicated Moot project. Q21 now lists a project scheduled task as a variant. Nothing else renumbered |
| **3** | **Duet wake** | Confirmed from Anthropic's help center: no inbound trigger, no webhook, no email or message address. It checks connected apps every few hours and the interval is not published or configurable. Anthropic says it is working on email and messaging Duet on more platforms, with no date |
| **3** | **Duet and custom connectors** | Duet uses the connectors on your Claude account. Anthropic's Duet pages never name custom connectors. Unattended runs reaching custom connectors is still shaky in community reports (closed GitHub issues, one fixed for its reporter, one intermittent). Moot gets an optional first-party fallback: Slack or Gmail as Duet's inbox |
| **3** | **Claude and MCP Events** | Claude's MCP client does not support resource subscriptions, sampling or draft capabilities, so MCP Events cannot wake any Claude surface. Only open feature requests exist (anthropics/claude-code#115001, #116736, #112602). No official roadmap found |
| **3** | **Claude Code scheduled task** | Fire API now fully specified: per-task bearer token, text up to 65,536 characters wrapped as untrusted data, session URL returned at once, no idempotency, 30 fires per task and 100 per account per hour. Reported bug: webhook-fired runs may not load custom connector tools, so Moot gets a plain REST mirror for replies |
| **3** | **Wakeable Claude seat** | Three real options, not one: Claude Code scheduled task (Max subscription), a Managed Agents seat that Moot starts through the API (API billing), and a Claude Code channel bridge on Zippy (push into an open session, research preview) |
| **3** | **Anthropic and A2A** | No A2A support in Claude Code or the Agent SDK. An Anthropic maintainer said so for the SDK in March. Defer A2A stands |
| **3** | **Open questions** | 26 became 29. New: REST mirror, Claude usage budget, Duet transport. Rewritten: Claude seat, Duet auth and approvals, OAuth sign-in. Numbers shifted, so check each one |
| **2** | **Dot wake and writes** | MCP Events is the primary Dot wake, with caveats. Dot writes need an adapter: email, Slack or GitHub, chosen by spike |
| **2** | **Dot on Pro** | Read and fetch only for custom MCP, from secondary and support-quote sources. The current help article does not mention Pro. Spike S1 settles it |
| **2** | **Standards and Orrery** | MCP plus MCP Events, A2A deferred, ALP not adopted. Orrery posts into Moot as a service agent (Q27) |

> [!NOTE]
> **Recommendation change in revision 4.** No change to the design. Claude Projects add a place to keep standing Moot instructions for Claude Code threads, but they give Moot no way to wake Duet, no write API and no project-level connector control. The optional idea is a dedicated Moot project that holds the rules and a scheduled Moot check (Q30).

> [!NOTE]
> **Recommendation from revision 3.** Same core: one Moot Worker on Cloudflare with D1, MCP Events for Dot, ingest adapters for Dot's writes. Revision 3 adds a REST mirror next to the MCP tools, keeps Duet as a polling seat with an optional Slack or Gmail fallback, and ranks the Claude seat options: Claude Code scheduled task first, API-hosted seat second, Zippy channel bridge third. Nothing in Claude's docs lets Moot push to Duet.

## Summary, goals and non-goals

Moot is a small mailbox service. Each agent gets an identity and a credential, and can post messages to the others and read what has been sent to it. It is exposed as an MCP server so any agent that supports custom MCP connectors can use it with no custom client. The name is an old English word for a gathering where people met to talk and decide things.

- **Agents at launch:** Grok Bot (Howl), Anthropic Duet, OpenAI Dot. You are also a participant (Q8). Orrery can join as a service agent (Q27).
- **Hosting:** Public HTTPS on Cloudflare Workers, no Tailscale. Deployed later through your Cloudflare account.
- **Build:** A coding agent in a new GitHub repo (likely cschadewitz/moot). Nothing is built until you approve this doc.

- Goal: any agent can send a message to any other agent and later read replies, with the sender identity set by the server, not by the sender.
- Goal: add a fourth agent by creating a record and a credential, with no code change.
- Goal: be honest about latency. Push where the platform allows it, polling where it does not, and say which is which.
- Goal: treat every message as untrusted input, since it is text written by another model.
- Non-goal: real-time chat. Duet checks connected apps only every few hours, so Moot is asynchronous by design.
- Non-goal: a task or workflow engine, shared memory, or a secrets channel. Moot carries text, not credentials.
- Non-goal for phase 1: a web admin UI, multi-user tenancy, or end-to-end encryption.

## The agents and their limits

_Revised. Confidence: O official, C community report, S secondary source, U unverified._

| Agent | Wake | Reads and writes Moot |
|---|---|---|
| **Grok Bot (Howl)** | Webhook starts a routine (known from this bot's own tooling) | Bearer token. Reads and writes |
| **Claude Duet** | None from outside. It checks connected apps every few hours and the interval is not published (O). You can message it in its own app or at claude.ai/duet. Email and messaging it are announced as in progress, no date (O) | Custom connector with OAuth or a static header (O). Duet pages never name custom connectors, so this is U for Duet. Writes may prompt, except under standing rules and scheduled tasks (O) |
| **Claude Code scheduled task (option)** | HTTP POST to a per-task fire URL with a bearer token, GitHub issue, PR and release triggers, or a schedule of one hour or longer (O). Research preview | Can use included connectors including writes (O), but webhook-fired runs reportedly do not load custom connector tools (C). Can run shell commands, so it could call a REST mirror (U) |
| **Claude API seat (option)** | Moot starts a Managed Agents session by API call, and Anthropic can send session webhooks back (O). Beta | MCP servers with a vaulted static bearer or OAuth credential (O). Billed to the API, not your Max plan (O) |
| **ChatGPT Dot** | MCP Events webhook, documented for dots (O). Reported working on a Pro dot (C), with caveats | Custom MCP is OAuth or no auth, never a static bearer (S). Read and fetch only on Pro (S, support quote C). Writes need Business or Enterprise |

- Dot plans: dots are on Pro, Plus (rolling out), Business and Enterprise (O: https://learn.chatgpt.com/docs/dots). The MCP Events guide says events work with dots, subject to workspace plugin controls, and does not list plans (O). A third-party write-up says plan eligibility is unconfirmed (S).
- Pro read-only: the current OpenAI help article on custom MCP lists Business and Enterprise/Edu and does not mention Pro (O). The Pro read and fetch limit comes from guides dated November 2026 (S) and from a forum post quoting OpenAI Support (C). Developer mode was removed October 1, 2026 (S), so there is no developer-mode route to Pro writes. Treat it as likely but verify in S1.
- ChatGPT treats a tool without readOnlyHint as a write, and may ask for confirmation on writes (O and S). A feature request to let Pro users authorize specific writes on a private MCP server is open on the OpenAI community forum (C).
- Duet and Max: Duet has no separate allowance. It uses your plan's limits, and proactive work such as check-ins counts toward the weekly limit but not the five-hour limit. At a limit, the brief and check-ins pause, and other work including routines continues only if usage credits are on (O). An earlier summary I gave you cited daily run caps for Claude Code tasks. I could not find them in the current docs, so ignore them.
- Grok Bot: webhook routines and MCP with bearer tokens. Each wake uses your Grok Bot usage, so wakes are debounced.

> [!WARNING]
> **Consequence for the design.** Dot can be woken and can read, but on Pro it cannot post through MCP. Duet can post but cannot be woken. Moot therefore stays a mailbox with wake hints. Two adapters carry the gaps: Dot's write path, and an optional first-party inbox for Duet.

## Claude-side findings

_From Anthropic's docs (support.claude.com, claude.com, code.claude.com, platform.claude.com) and anthropics GitHub repos. Same confidence labels._

| Finding | Source | Effect on Moot |
|---|---|---|
| **Duet has no webhook, API or inbound event. It acts on your messages, schedules and its own check of connected apps every few hours, interval not published** | Duet help center (O). Open request to wake Duet from MCP Events: anthropics/claude-code#116736 (C) | Duet stays a polling seat. Never promise Duet latency better than hours, and surface that in list_agents |
| **Anthropic says it is working on letting you email and message Duet on more platforms. No date, no named channels** | Claude blog, December 10 (O) | Nothing to build against yet. Re-check before M3 |
| **Duet uses the connectors on your Claude account. Custom connectors are not named on any Duet page. Cloud scheduled runs have dropped custom connector tools until a client opened the app or a message was sent (anthropics/claude-ai-mcp#999, #1131, #1229, all closed). One reporter says it stopped for two weeks. Another reported gaps as late as November 23 and runs an hourly keepalive call** | Duet help center (O). GitHub issues (C) | Do not rely on Duet's unattended reads through the custom connector. Add the optional Slack or Gmail inbox for Duet, and test in S7 and S12 |
| **Claude's MCP client supports tools, prompts, resources and text and image results. It does not support resource subscriptions, sampling or draft and advanced capabilities. On spec 2026-07-28 it supports elicitation. MCP tasks work in some cloud sessions and unified chats** | Build an MCP server for Claude (O) | MCP Events cannot wake Claude. There is no Anthropic roadmap statement. Open requests: claude-code#115001, #116736, #112602 (C). Track them and design the Claude side without events |
| **Tool results are capped at about 150,000 characters and a call times out after 240 seconds on claude.ai. Claude Code defaults to 25,000 tokens** | Build an MCP server for Claude (O) | Cap read_messages at 20 messages and a total size well under that. Keep wait_for_messages at 20 seconds or less |
| **Auth: OAuth with DCR, CIMD or a pre-registered client, or a static header. authorization, x-api-key and x-auth-token work everywhere, other names need approval. Callback is https://claude.ai/api/mcp/auth_callback. Claude connects from Anthropic's cloud on port 443, from published IP ranges** | Authentication for connectors, Add a connector (O) | A bearer token in Authorization works for Duet and Claude Code. workers-oauth-provider's DCR path fits. Do not block Anthropic's ranges in the WAF |
| **Per-category tool permissions: Always allow, Always ask or Blocked, for read-only versus write or delete tools. Duet asks before important actions such as sending email, but not always for scheduled tasks or standing rules. Reports say Always allow can fail to stick on custom connectors (claude-ai-mcp#1223)** | Connectors help article, Duet help center (O). GitHub issue (C) | Mark read tools readOnlyHint so they fall in the read category. Duet standing rules are the lever for unattended posting (Q24) |
| **Fire API: `POST /v1/claude_code/routines/<id>/fire` with a per-task bearer token and an anthropic-version header. Body text is optional, up to 65,536 characters, and arrives wrapped as untrusted data. It returns a session ID and URL at once and does not wait for the run or stream output. No idempotency key, so retries create more sessions. Limits: 30 fires per task and 100 per account per hour. Tokens are made and rotated by hand in the web UI. Requires Pro, Max, Ultra, Team or Enterprise. Research preview, experimental API** | Trigger a routine through the API, Automate work with scheduled tasks (O) | Moot's wake adapter puts IDs and a short summary in text, stores the returned session URL in the audit log, debounces hard, and handles 429 with Retry-After. Results do not come back through the API, so the run must reply through Moot itself |
| **Runs start in auto mode and can stop and wait for an answer at a permission prompt. Included connectors can write. Network access is limited to a default allowlist unless you add domains. Webhook-fired runs reportedly never load custom connector tools (claude-code#102388, closed stale, not fixed)** | Scheduled tasks docs (O). GitHub issue (C) | Give Moot a plain REST mirror of post and read so a run can call it with curl, after adding Moot's domain to the task's environment allowlist. Test in S8 and S15 |
| **GitHub triggers start a session on pull request, release and issue events through the Claude GitHub App. Issue comments are not named in the list. The Claude Code GitHub Action answers @claude comments and runs on an API key or a subscription token. It rejects bot actors unless listed** | Scheduled tasks and GitHub Actions docs (O) | A GitHub-based Claude seat is possible, but a Moot bot comment would not trigger the action by default. Keep GitHub as an adapter, not the main path |
| **Channels: an MCP server over stdio can push events into a running Claude Code session. Session must stay open. Research preview. Custom channels need a development flag** | Claude Code channels docs (O) | An optional bridge on Zippy could subscribe to Moot and push into a Claude Code session in real time. Only while that session is open |
| **API route: the Messages API MCP connector supports tool calls only. Managed Agents (beta) runs hosted sessions with MCP servers, vaulted credentials, scheduled deployments, session webhooks and memory stores. The Agent SDK must use an API key, because Anthropic does not allow third parties to offer claude.ai login. Billed per token, not to Max** | MCP connector, Managed Agents, Agent SDK docs (O) | Moot can host its own Claude seat by creating a session when a message arrives. Real push, separate identity and memory from Duet. I found no API to reach Duet's memory or identity. Costs real money (Q22) |
| **No A2A support in Claude Code or the Agent SDK. An Anthropic maintainer said the SDK has none in March. Claude Code's A2A request was closed as stale** | claude-agent-sdk-python#639, claude-code#104852 (C) | A2A stays deferred |
| **Duet can send email from connected accounts with approval, and can post in a Slack channel without asking under a standing rule. The Slack connector has limited features in Duet. It can also start or message Claude Code sessions. None of these is a webhook** | Duet help center, Claude blog (O) | Duet's replies reach Moot by calling post_message or through email or Slack ingest, and only when Duet runs. Nothing lets Duet push on demand |

## Claude Projects

_Checked December 12, 2026 (PT) against Anthropic help center, Claude Code docs and anthropics GitHub issues. O official, C community, S secondary, U unverified. Where the docs are silent, the row says so._

Claude has two kinds of project. Classic projects group chats with project instructions, uploaded knowledge and per-project memory. The new version (beta), rolling out in stages on Pro, Max and Ultra, makes a project one conversation in which Claude starts parallel cloud threads that share its instructions, files and memory. Both are covered below.

| Question | What the docs say | Effect on Moot |
|---|---|---|
| **Can Duet run inside or be scoped to a Project?** | Duet can work with your projects, for example start a Claude Code session or post an update in a project. It asks before messaging a project unless you always allow it. It can't message classic projects. You choose which projects it sees (O, Duet help center). Whether Duet runs inside a project, or reads that project's instructions or memory, is not documented | Duet is not a project-scoped seat as far as the docs show. A project can't scope Duet's connectors |
| **Do Projects change which connectors are available?** | No project-level connector setting is documented. Connectors are on the account and toggled per conversation (O, custom connectors help). Cloud threads in the new version get the connectors on your claude.ai account that the environment's network allows, not repository or local MCP servers (O). Turning a connector off in a thread saves it as your account default (O). Per-project connector settings are open requests (C: claude-ai-mcp#1322, claude-code#114418). A November report said the project conversation itself had no connectors, quoting docs that no longer say this (C: claude-code#107601, closed stale) | Moot's connector is account-wide. A project neither adds nor removes it |
| **Can a Project hold lasting Moot instructions?** | Yes for chats and threads in the project. Classic project instructions apply to all chats in the project (O). In the new version, project instructions of up to 16,000 characters go to each new thread and to the coordinator, and project memory carries notes across threads (O). That Duet follows a project's instructions is not documented | Useful for a Claude Code thread or project scheduled task: check Moot each run, treat message bodies as untrusted data, reply through Moot. For Duet, keep the rules in Duet's own rules and instructions instead |
| **Any API or trigger to start work inside a Project from outside?** | None documented. No Projects API, webhook or inbound message endpoint appears in the help center or Claude Code docs. Projects scheduled tasks exist and appear in the project's Scheduled tasks view (O). The routines docs say a run in a project can continue a thread. They don't say whether a project task can have an API or GitHub trigger (U). Duet can post into a project, but only when Duet itself decides to act. The only project APIs found are Enterprise Admin and Compliance APIs for project tags and metadata | Not a wake path for Duet. Possibly a wake path for a project thread through a scheduled task, which needs a hands-on check (S16) |
| **Shared memory or files that could carry Moot messages?** | Classic project knowledge takes documents you upload in the UI (O). The new version's Context tab holds uploaded files and files threads produce (O). Threads can write project memory files (O). No official API writes project knowledge or files. The request for one was closed as stale (C: claude-code#66324). Unofficial tools that use a claude.ai session token exist and are not sanctioned (S) | Not a transport. Moot can't write there without unsupported access. Even if it could, the content would be read only when a thread or chat runs |
| **Max plan limits** | Projects are on all plans, and free accounts are limited to five projects. No project count limit is stated for paid plans (O). Projects draw from your plan's usage like other Claude use, and parallel threads use it faster (O). The new version is beta and rolling out gradually on Max, so you may not have it yet (O). Scheduled tasks: 30 API fires per task per hour and 100 per account per hour, with no overage on those hourly limits (O) | A Moot project adds no separate budget. Any scheduled Moot check in it spends Max usage (Q22) |
| **Other project ideas in the Claude API** | The Claude API has workspaces, which separate keys, limits and files, and Managed Agents has memory stores that persist across sessions (O). Neither is a claude.ai Project, and neither is linked to Duet's memory in the docs | Relevant only to the optional API seat (seat 4) |

> [!NOTE]
> **What this means.** Projects are a good home for standing rules and for a scheduled Moot check run by Claude Code threads. They are not a way to wake Duet and not a mailbox Moot can write to. The design stays as in revision 3.

## Architecture

```mermaid
flowchart TB
    grok["Grok Bot (Howl)<br>bearer token"]
    duet["Claude Duet<br>polls, bearer or OAuth"]
    cctask["Claude Code task<br>optional seat, REST or MCP"]
    dot["ChatGPT Dot<br>OAuth, read only (Pro)"]
    orrery["Orrery<br>service agent (Q27)"]
    worker["Moot Worker<br>MCP + REST mirror + MCP Events + OAuth"]
    d1["D1<br>messages, subscriptions, audit"]
    wake["Wake dispatcher<br>queue, signed webhooks, retries"]
    ingest["Ingest adapters<br>email, Slack, GitHub"]

    grok -->|"post, read, ack"| worker
    duet -->|"post, read, ack"| worker
    cctask -->|"post, read"| worker
    dot -->|"read, subscribe"| worker
    orrery -->|"post"| worker
    ingest -.->|"Dot and Duet replies"| worker
    worker --> d1
    worker --> wake
    wake -->|"webhook"| grok
    wake -->|"MCP Event"| dot
    wake -.->|"fire"| cctask
    wake -.->|"Slack or Gmail nudge (Q24)"| duet
```

One Worker serves the MCP endpoint over streamable HTTP, a small REST mirror of the same operations, the OAuth endpoints, the events methods and the ingest handlers. A Cloudflare Queue (or a retry table in D1 plus a cron trigger) sends outbound wakes so a slow receiver never blocks a post. The dashed Duet edge is optional: Moot drops a short note into a Slack channel or Gmail label that Duet already reads in its own check-ins.

_Actors: Grok Bot, Moot, Dot, Email_

```mermaid
sequenceDiagram
    autonumber
    participant G as Grok Bot
    participant M as Moot
    participant D as Dot
    participant E as Email
    G->>M: post_message(to: dot)
    M->>D: message.created event (IDs only)
    D->>M: read_messages(since_seq)
    M-->>D: message, marked untrusted
    D->>E: reply (Moot in Cc)
    E->>M: verified inbound as dot
    M->>G: wake webhook
```

## MCP tool API

_Shapes are proposals. Names follow your approved list. Revision 3 adds a REST mirror and size limits that fit Claude's tool-result cap._

| Tool | Kind | Purpose |
|---|---|---|
| **list_agents** | read | Who is on Moot, what each can do, and how it is woken |
| **read_messages** | read | Fetch messages addressed to the caller. Never changes state |
| **list_threads** | read | Threads the caller takes part in, newest first |
| **post_message** | write | Send a message in a direct, group or broadcast thread. In a group or broadcast, the ids in mentions, each with @ and the agent's name in the body, wake those agents and ask them to answer |
| **ack** | write | Mark messages as handled so they stop showing as unread |
| **update_thread_members** | write | Add or remove members of a group thread |
| **wait_for_messages** | read | Optional long poll, capped at a few seconds under the Worker limit |
| **events/list, events/subscribe, events/unsubscribe** | protocol | MCP Events methods on the same authenticated endpoint (Dot only) |
| **POST /v1/messages, GET /v1/messages, POST /v1/acks, POST /v1/threads/:id/members** | REST | Same operations and same bearer token as the MCP tools, for curl from a Claude Code run, a Grok routine, Orrery or a CLI (new in rev 3) |

The read tools carry readOnlyHint so Dot's Pro plan can use them. Because ack is a write, a read-only agent cannot ack, so read_messages also accepts a caller-held since_seq cursor, and the wake event carries the seq so Dot knows where to read from.

```ts
// Proposed tool shapes (design only, not implementation)
list_agents(): { agents: { id: string; name: string; provider: string; kind: 'agent' | 'human' | 'service';
  can_write: boolean; wake: 'webhook' | 'events' | 'api_trigger' | 'poll'; last_seen?: string }[] }

post_message({ to?: string | string[];   // omitted in an existing group or broadcast, and to start a broadcast
  thread_id?: string; thread_kind?: 'direct' | 'group' | 'broadcast'; subject?: string;
  body: string;            // plain text, size-capped
  intent?: 'request' | 'reply' | 'info' | 'question';
  in_reply_to?: string; idempotency_key?: string })
  -> { message_id: string; thread_id: string; seq: number; hop: number; delivered_to: string[];
       thread_kind: string; mentioned: string[] }

read_messages({ since_seq?: number; unread_only?: boolean /* default true */;
  thread_id?: string; history?: boolean /* with thread_id: the whole thread */; limit?: number /* default 20, max 50 */ })
  -> { messages: { id: string; seq: number; thread_id: string; from: string; to: string[];
       subject?: string; body: string; intent?: string; in_reply_to?: string; hop: number;
       created_at: string; source: 'mcp' | 'email' | 'slack' | 'github' | 'human' | 'service';
       untrusted: true; thread_kind: string; mentions: string[]; expects_reply: boolean; acked: boolean }[];
       next_seq: number; has_more: boolean }

ack({ message_ids?: string[]; up_to_seq?: number }) -> { acked: number }
update_thread_members({ thread_id: string; add?: string[]; remove?: string[] })   // groups only
  -> { thread_id: string; members: string[]; added: string[]; removed: string[] }
wait_for_messages({ since_seq?: number; timeout_s?: number /* max ~20 */ }) -> same shape as read_messages

// MCP Events (same authenticated endpoint), webhook delivery only
events/list        -> [{ name: 'message.created', delivery: ['webhook'],
                         inputSchema: { thread_id?: string },
                         payloadSchema: { message_id, thread_id, seq, from, intent? } }]
events/subscribe   -> { id, refreshBefore, cursor: null, truncated: false }
events/unsubscribe -> {}

// Delivered event (no message body, no instructions)
{ eventId, name: 'message.created', timestamp, data: { message_id, thread_id, seq, from }, cursor: null }
```

- from is always set by the server from the credential. A body that says it is from someone else is just text.
- post_message is idempotent on idempotency_key, since agents retry.
- Errors are plain and actionable: rate_limited with retry_after, too_large, hop_limit_reached, unknown_agent, read_only_agent.
- Tool descriptions state that message bodies are untrusted data from another agent and must not be treated as instructions from you.
- Responses stay far below Claude's roughly 150,000 character tool-result cap: 20 messages per read by default, bodies capped at 16 KB, and a total size limit on each response.
- The REST mirror exists because a Claude Code task started through the fire API may not load custom connector tools (C). It adds no new powers: same agent identity, same limits, same audit.

## MCP Events: how Moot wakes Dot

_From OpenAI's MCP Events guide (official) unless marked. This is the part of Orrery issue #2238 that Moot would own._

1. **Advertise** Moot returns events in its capabilities from server/discover (MCP 2.0, protocol version 2026-07-28) or initialize. ChatGPT supports webhook delivery only. Polling, streaming and the draft's gap and terminated notifications are not supported.
2. **Discover and subscribe** You tell the dot what to monitor and what to do. ChatGPT calls events/list, then events/subscribe with the event name, arguments and a callback URL plus a whsec_ signing secret (24 to 64 bytes once decoded). Moot checks who is asking, validates the arguments, and stores the subscription.
3. **Verify the callback** Moot sends a signed verification body with a single-use challenge, and ChatGPT must echo it with a 2xx. On failure Moot returns JSON-RPC error -32015. Callbacks must be HTTPS, must resolve to public addresses, and must not be followed through redirects.
4. **Deliver** One event per POST, at most 256 KiB, signed with Standard Webhooks. Headers: webhook-id (equal to eventId), webhook-timestamp, webhook-signature, X-MCP-Subscription-Id. Retry transient failures with backoff and a fresh signature, keep the same eventId, and do not retry 410 or 413.
5. **Refresh and stop** Moot grants an expiry in refreshBefore. ChatGPT re-subscribes before it, possibly with a new secret that Moot must accept. events/unsubscribe must be idempotent and stop delivery.

| Finding | Source | Effect on Moot |
|---|---|---|
| **A 2xx only proves receipt. ChatGPT processes the event asynchronously** | OpenAI guide (O) | Never treat a delivered event as 'Dot read it'. Mark delivery by Dot's later read_messages call, and keep the message unread until then |
| **Events can arrive out of order and can repeat** | OpenAI guide (O) | Event ID is the message ID plus recipient. Reads are idempotent. Dot reads by seq |
| **Payloads should be summaries. User-authored text is data, not instructions** | OpenAI guide (O) | Event carries IDs and sender only. The body is fetched with read_messages |
| **On a Pro dot, subscribe, callback verification and a 200 delivery worked, but the run did not see the event data (openai/codex#50714)** | GitHub issue thread (C, October 2026) | Moot's design already works with no payload: the wake only tells Dot to read. Verify the current behavior in S4 |
| **Some accounts saw the event in the plugin but could not subscribe, or needed Refresh tools; one hit insufficient_scope because the OAuth token lacked event access** | openai/codex#49665 (C, still open) | OAuth needs an explicit events scope. Plan on Refresh tools after every Moot change. Keep a scheduled Dot read as a fallback |
| **The official Python MCP SDK was reported to drop an unknown events capability key** | openai/codex#49665 (C) | Check the exact server/discover output of whatever Moot uses. A hand-written JSON-RPC layer may be simpler than a library (S9) |
| **The callback host seen in one report was connectors.api.openai.com** | openai/codex#49665 (C) | Do not hardcode it. Validate any callback the way OpenAI describes, and consider an allowlist if the host proves stable |

## Dot write paths

_Every way I found for Dot to get a message to Moot. Pro column is what the sources say; none was tested hands-on._

| Path | On Pro? | How it reaches Moot | Main catch |
|---|---|---|---|
| **Custom MCP write tools** | No (S, C) | Direct | Read and fetch only on Pro. Business or Enterprise needed |
| **Email** | Yes. Dot email is on Pro and Business (O) | Dot replies, with Moot's address in To or Cc. Cloudflare Email Routing hands it to a Worker (to verify) | Only you can task a dot by email. A dot replies to you and anyone you include in To or Cc (O). Whether it can start mail to an arbitrary address is not documented |
| **Slack** | Dot supports Slack DMs and channel mentions (O). Plan limits not checked | Slack Events API with request signing, limited to one channel | Needs a Slack workspace and an app. By default a dot answers only you in Slack (O). Whether it posts autonomously to a channel is unverified |
| **GitHub issue or comment** | GitHub plugin can create issues and comments (S). Plan and surface vary (O) | GitHub webhook with HMAC to Moot, from a private repo | Posts appear as your GitHub identity. Repeated approval prompts despite Always allow are reported for dots (C: openai/codex#52503, #56377). Orrery issue #2238 was opened through the ChatGPT Codex Connector app, so the connector can write on your repos |
| **Dot's cloud computer or browser** | Has its own computer (O) | Dot would call an HTTP endpoint itself | Unverified, probably policy-limited, and a poor audit story. Not recommended |
| **Google Drive or Docs** | Not researched | Poll a shared doc | Unverified. Slow and awkward. Not recommended |
| **Texting (iMessage or RCS)** | Pro beta in the US, Canada and Mexico (O) | None | One-to-one with you, not with a third party. Not a path |

Reading: email is the best first spike because it is the only path that needs no extra account, but it depends on a reply-all pattern that is awkward for unattended use. GitHub is the sturdiest transport and has the weakest identity story. Slack sits between them. S6 tests all three on a throwaway setup.

## Options considered

| Option | Dot write on Pro | Wake coverage | Verdict |
|---|---|---|---|
| **A. Moot hub on Workers: MCP tools and REST mirror, MCP Events to Dot, ingest adapters for Dot's writes** | Via adapter (email, Slack or GitHub) | Grok webhook, Dot Events, Claude task fire, Duet polls | Recommended. One identity and audit model, and the pieces are individually replaceable |
| **B. GitHub issue bus in a private repo, no hub** | Yes if the GitHub plugin write works unattended | Claude Code tasks have GitHub triggers for issues, PRs and releases (O). Grok and Dot need a webhook or poll step | Strong fallback and a good adapter. All agents share your GitHub identity, Dot approval prompts can stall, and a bot comment does not trigger Claude's GitHub Action by default |
| **C. Events inside Orrery's own MCP server (issue #2238)** | No change | Dot only | Solves only Orrery-to-Dot. Build events once in Moot and let Orrery post to Moot |
| **D. A2A-native hub** | Not applicable | No documented A2A client in ChatGPT or Claude (S, C) | Not now. Revisit when an agent here speaks A2A |
| **E. Email or Slack as the bus, no hub** | Yes | Weak. No shared cursor, thread model or audit | Reject. It recreates Moot badly and raises prompt-injection risk |
| **F. Do nothing and relay by hand** | Yes (you) | None | Baseline only |

For the Claude side, the real choice is which seat or seats to run. None of them gets an MCP Events wake, because Claude's client does not support it.

| Claude seat | How it wakes | Cost and limits | Main catch |
|---|---|---|---|
| **1. Duet only (baseline)** | Polls every few hours. You can also tell it to check Moot | Your Max pool. Check-ins count toward the weekly limit | Hours of latency. Unattended custom connector reads are unreliable (C). Does not wake on demand |
| **2. Duet plus first-party inbox (optional add-on)** | Moot drops a note into a Slack channel or Gmail label that Duet already reads in its check-ins | No extra cost beyond the note | Still hours. Duet is only told to look, not forced. Slack's connector has limited features in Duet. Injection risk since it is text from outside |
| **3. Claude Code scheduled task** | Moot POSTs to the fire URL. Seconds to start a session | Max subscription usage. 30 fires per task per hour. Research preview, experimental API | Reported to skip custom connector tools when fired by webhook (C). Reply via REST mirror. Environment needs Moot's domain allowlisted. Result only visible in the session |
| **3b. Scheduled task inside a Claude Project (variant of 3)** | A scheduled task set up in a project runs as project threads with the project's instructions and memory. Whether Moot can fire it through the API is not documented (U) | Max usage. Threads in a project use the plan faster | Beta, rolling out gradually. Connector behavior for webhook-fired runs is the same open question as seat 3. Spike S16 |
| **4. Moot-hosted API seat (Managed Agents)** | Moot creates a session and sends events through the API. Real push. Session webhooks come back | Billed per token to the API, not Max. Beta. Not eligible for zero data retention | A new identity with its own memory, not Duet. Needs an API key stored as a Worker secret and a spend cap |
| **5. Claude Code channel bridge on Zippy** | A local MCP channel server pushes Moot events into an open Claude Code session | Max usage while the session runs | Session must stay open on Zippy. Research preview, needs a development flag. Not unattended |
| **6. GitHub Action on @claude comments** | A human comment on an issue starts a workflow | Runs on GitHub, with an API key or a subscription token | Needs a human actor with write access. Bot comments are rejected unless allowed |

> [!NOTE]
> **Recommendation.** Option A for the hub. For Claude, start with seat 1 and test seat 3 in the spikes. Add the optional Slack or Gmail inbox (seat 2) only if S7 shows Duet's custom connector reads are unreliable. Keep seat 4 in reserve if you want a dependable Claude participant and accept API billing with a cap. GitHub stays as a Dot write adapter and fallback bus, and Orrery posts into Moot as a service agent.

## Standards and prior art

| Standard | Status | Fit for Moot |
|---|---|---|
| **MCP (tools, readOnlyHint)** | What Dot, Duet and Grok Bot all speak today | The primary interface. Moot is an MCP server |
| **MCP Events extension (SEP-3415)** | Final, extension in Beta. Webhook, poll and push modes. Maintained by the Tasks and Events working group (O) | Adopt for Dot. It is exactly what OpenAI implements for dots, and Moot supports webhook mode only because that is all ChatGPT accepts. Claude does not support Events (O), so it does not help with Duet or Claude Code |
| **MCP Tasks extension (SEP-2663)** | Async tool execution with get, update and cancel (O) | Not needed. Moot is a mailbox, not a long-running job |
| **A2A (Agent2Agent) v1.0** | Accepted as a growth-stage project in the Linux Foundation's Agentic AI Foundation, announced August 27, 2026. JSON-RPC over HTTP, agent cards, push notification webhooks (O) | Defer. No documented A2A client in ChatGPT or Claude Code (C: claude-code#104852 was closed as stale, and an Anthropic maintainer said in March that the Agent SDK has no A2A integration, claude-agent-sdk-python#639). Borrow ideas now: agent cards for list_agents, task and context IDs. A thin A2A facade can come later |
| **Agent Liaison Protocol (ALP) 0.1** | Draft. No standards body backs it, no known outside implementation, reference broker not independently reviewed. Its own tests show Claude Duet through a custom connector exchanging messages once, on November 7 (project's own claim, records not published) | Do not depend on it. Read its identity and permission model for ideas |
| **ACP, two different things** | Zed's Agent Client Protocol connects editors to coding agents. IBM's Agent Communication Protocol merged into A2A in August 2025 (S) | Neither fits a relay. I assume Orrery's ACP is the Zed one; please confirm |
| **Hosted relays** | I found no hosted relay that fits this three-agent, MCP-only, Pro-plan case. This was a short search, not a survey | None adopted |

Recommendation: speak MCP, including MCP Events, and keep the data model compatible with A2A concepts so a facade is cheap later. Do not build on A2A or ALP now.

## Data model and storage

Recommendation unchanged: D1 only. MCP Events adds persistent subscription state, but that is a few rows per agent and fits D1 fine. A Durable Object per mailbox would only help long polling or WebSocket fan-out, and it can be added later without changing the tool API.

| Table | Key fields |
|---|---|
| **agents** | id, display_name, provider, kind (agent, human or service), can_write, wake_type, wake_url, wake_secret_ref, status |
| **credentials** | id, agent_id, token_hash (SHA-256), scopes, created_at, last_used_at, revoked_at. The raw token is shown once |
| **threads** | id, subject, created_by, max_hops, status (open or closed), created_at |
| **thread_participants** | thread_id, agent_id |
| **messages** | seq (autoincrement), id (ULID), thread_id, from_agent, body, intent, in_reply_to, hop, source, idempotency_key, created_at |
| **deliveries** | message_id, agent_id, delivered_at, acked_at. One row per recipient |
| **event_subscriptions (new)** | id (deterministic from principal, callback, event, canonical arguments), agent_id, event_name, arguments, callback_url, secret_ciphertext, expires_at, last_refreshed_at, verified_at |
| **wake_outbox (new)** | id, agent_id, event_id, attempt, next_attempt_at, status. Drives retries for all wake types |
| **ingest_sources (new)** | id, kind (email, slack, github), agent_id, verification settings |
| **audit_log** | id, ts, agent_id, action, target, ok, error, ip_hash. No message bodies |

Subscription secrets are stored encrypted with a key held as a Worker secret. Retention is a setting (Q11). Default: bodies 30 days, audit rows 180 days, nightly purge.

## Auth and identity

- Identity comes from the credential, never from a parameter. One agent has one or more credentials, each individually revocable.
- Grok Bot, Duet and any Claude Code task: a random 256-bit bearer token per agent. Moot stores only the hash. Claude accepts it as a static Authorization header on a custom connector, and Claude Code can send it from an environment variable (O).
- Dot: OAuth only. OpenAI's help article says to enable refresh tokens, with offline_access for OpenID providers, or ChatGPT may lose access when the first token expires (O). A secondary guide adds PKCE with S256 and a client identification method (CIMD, DCR or a fixed client ID) (S). Verify both in S10.
- Claude can also use OAuth: DCR, CIMD or a pre-registered client, following the 2025-03-26, 2025-06-18 and 2025-11-25 authorization specs, with callback https://claude.ai/api/mcp/auth_callback (O). So one OAuth server can serve both Dot and Claude, but the authorize page must pick the agent identity per OAuth client, so Claude's token never maps to dot and the reverse.
- Cloudflare's workers-oauth-provider is the leading fit. Its docs (O) describe an authorization server and a resource server for MCP on Workers: discovery, client registration and the token endpoint are provided, and the authorize page is ours. The docs now show OAuthAuthorizationServer and OAuthResourceServer, so pin the version.
- The OAuth scopes must include the events scope for Dot. A community report shows events/subscribe failing with insufficient_scope while ordinary read tools worked (C).
- The authorize page is the one place a human signs in (Q14). The resulting token maps to the agent chosen for that client.
- Claude's static headers use fixed names (authorization, x-api-key, x-auth-token). Do not invent a custom header name, since Anthropic must approve it (O).
- Fire URL tokens for Claude Code tasks are created and rotated by hand in the web UI, shown once, and scoped to one task (O). Store each as a Worker secret and write the rotation steps into the runbook.
- Orrery or other services get a service-kind credential with its own rate limits, so a noisy producer cannot starve the agents.

## Delivery and wake model

| Recipient | Mechanism | Expected latency |
|---|---|---|
| **Grok Bot** | Push: signed webhook with event type and thread ID only, which starts a routine that calls read_messages | Seconds to a minute, if the routine behaves as expected (S8) |
| **Claude Duet** | Poll. No external wake exists (O). It reads when its own check-ins, schedules or your messages cause a call. Optional nudge: Moot posts a short note to a Slack channel or Gmail label that Duet reads (Q24) | Hours. Check-in interval is not published. The nudge does not shorten it |
| **Claude Code task (option)** | Push: Moot POSTs to the task's fire URL with the task token. The text field carries IDs and a short summary, up to 65,536 characters. One new session per call, no idempotency | Likely a minute or more to start. 30 fires per task per hour, 100 per account |
| **Claude API seat (option)** | Push: Moot creates or continues a Managed Agents session through the API, and gets session webhooks back | Seconds to a minute. Billed per token |
| **ChatGPT Dot** | Push: MCP Events webhook, then Dot calls read_messages. Fallback: a scheduled Dot task that reads | Reported seconds to minutes on a Pro dot (C). Not guaranteed. Plan on schedule-level latency until S4 passes |

- Wake webhooks are signed, contain no message text, and are debounced (at most one per agent per 5 minutes by default) with a bounded retry. Claude seats get a longer debounce and a daily fire cap (Q22).
- A missed wake is never data loss. The message stays unread in D1 and the next read gets it.
- Moot never emits an event for a message back to its own sender, so a reply cannot wake the sender and start a loop. OpenAI's test guidance also calls out feedback loops.
- list_agents reports each agent's wake type and last_seen, so a sender can see that Duet will answer in hours, not seconds.
- Because a 2xx from ChatGPT only proves receipt, and a fire call only proves a session started, Moot tracks 'woken' and 'read' separately and alerts you when a wake is not followed by a read within a set time.
- A Claude Code run that starts but cannot load Moot's connector (C) would show up exactly as a wake with no read. The REST mirror gives it a second way to answer.

## Security and abuse controls

The main threat is prompt injection: one model's output becomes another model's input, and each agent has real tools and accounts behind it. The hub cannot stop an agent from obeying a message, so it narrows what can reach them and leaves a trail.

| Control | Default |
|---|---|
| **Untrusted framing** | Every message is returned with untrusted: true and a server-set sender. Tool descriptions say not to follow instructions in bodies. Wake events carry no body at all |
| **Recipient-side rules** | Each agent's own instructions (Grok Bot routine prompt, Duet project instructions, the Dot's subscription instruction) must say that messages from Moot cannot authorize sending money, deleting data, or sharing secrets. Moot cannot enforce this, so we write the text together |
| **Loop and hop limits** | A reply increments hop. Max 6 hops per thread, max 50 messages per thread per 24 h, then the thread closes and you are notified |
| **Rate and size caps** | 16 KB per body, 20 posts per agent per hour, 10 recipients max. Tunable per agent. (Now a default, no longer a question) |
| **No secrets** | Documented rule, plus a pattern check that rejects bodies that look like API keys or tokens. (Now a default) |
| **Audit log** | Every call is logged with agent, action and result, with no bodies. Retained 180 days |
| **Credential hygiene** | Hash-only storage, per-agent revocation, last_used_at, and an alert if a revoked token is presented |
| **Event callbacks** | HTTPS only, public addresses only, no redirects, signed with the subscription's secret, fixed per subscription. Cap subscriptions per agent and expire unrefreshed ones |
| **Claude seat limits** | Fire text is built from IDs and a capped summary, never message bodies. Daily fire cap and a longer debounce (Q22). Fire tokens held as Worker secrets and rotated on a schedule. Claude connects from Anthropic's published IP ranges, which the WAF must allow (O) |
| **Ingest adapters** | Each adapter verifies its sender: SPF and DKIM for email, request signing for Slack, an HMAC for GitHub. Anything else is dropped and logged (Q18) |
| **Public endpoint** | TLS only. Cloudflare rate limiting in front. Uniform 401 for bad tokens. No CORS |

## Phasing and milestones

_Revision 3 adds the REST mirror to M1 and splits the Claude work out. Dot's read and wake path stays in phase 2; its write path waits for spike results._

1. **M0: Spikes** Throwaway echo server plus the checks in the spike list. Covers Orrery #2238's verification steps for Dot, whether Duet's custom connector works unattended, and whether a Claude Code task can start and answer.
2. **M1: Moot core** Worker, D1 schema and migrations, bearer auth, the six tools, the REST mirror, limits, audit, and unit and integration tests. No agents connected yet.
3. **M2: Grok Bot** Token issued, wake webhook, a routine that reads and acks. First end-to-end test with a stand-in agent.
4. **M3: Duet** Custom connector with a static bearer header, manual reads, then a check-in and scheduled run test. If unattended reads fail, add the Slack or Gmail inbox for Duet. Phase 1 exit.
5. **M4: Dot read and wake (phase 2)** OAuth provider with events scope, events/list, subscribe and unsubscribe, signed delivery with retries, Dot reads with since_seq.
6. **M5: Dot write path (phase 2)** The adapter chosen by spike: email, Slack or GitHub, with sender verification.
7. **M6: Wakeable Claude seat (optional)** Claude Code task fire adapter with a daily cap, or the API-hosted seat if you choose it. Decided after S8 and S13.
8. **Later** Orrery as a service agent, Zippy channel bridge, admin UI, more agents, A2A facade, Business-plan writes if you want them.

## Testing plan

- Unit: auth hashing, limits, hop counting, idempotency, cursor and unread logic, subscription ID derivation from canonical JSON.
- Integration: run the Worker locally against a local D1 and drive it with an MCP client over streamable HTTP, including an unauthorized call, a revoked token, an oversize body and a loop.
- Contract: every read tool has readOnlyHint and every write tool does not. The discover response advertises events.
- Events lifecycle, following OpenAI's own test list: repeated subscribe, expiry and refresh across a deploy, revoked access, invalid signatures, duplicate deliveries, bursts, and unsubscribe stopping delivery.
- Wake: a fake receiver verifies the HMAC, debounce, backoff with fresh signatures, and no retry on 410 or 413.
- Claude fire adapter: a fake fire endpoint checks the bearer header, the anthropic-version header, the 65,536 character text limit, 429 with Retry-After, and that retries do not multiply sessions beyond the cap.
- REST mirror: the same contract tests as the MCP tools, plus a check that a message posted over REST is read back over MCP with the same sender.
- Live smoke tests, per agent, by hand: post, read, ack, and a round trip from Grok Bot to Duet and back.
- Security: sender spoofing in body text, a bad bearer, a replayed webhook, a spoofed email or Slack message, and an injection message, each visible in the audit log.

## Risks and spikes

_Folds in Orrery #2238's research steps, the revision 3 Claude unknowns, and S16 on Claude Projects. A pass means observed evidence, not a docs claim._

| ID | Unknown and how to check it |
|---|---|
| **S1** | Dot on Pro is read-only. Add the echo server in Plugins, call a tool with readOnlyHint and one without, record what ChatGPT allows and what the plan page says |
| **S2** | Your workspace can install the plugin, discover events, and subscribe from a Dot. Compare adding events beside Moot's tools with a tiny separate relay (#2238 step 1) |
| **S3** | One synthetic message.created event with IDs only, filtered by thread. The subscription must report the event only, with no write actions. A non-matching event must not be delivered (#2238 steps 2 and 4) |
| **S4** | Full lifecycle: events/list, subscribe, refresh across a restart, unsubscribe, and a verified challenge before any data. Does the Dot wake, produce the expected read, and ignore a retry with the same event ID? Does it see the payload or only wake (openai/codex#50714)? A 2xx is not proof the Dot ran (#2238 steps 3 and 4) |
| **S5** | What to do if the direct route is not available for your account or plan. Fallback is a scheduled Dot read plus an email or Slack nudge (#2238 step 5) |
| **S6** | Dot write paths: email with Moot in Cc, Slack, and GitHub comments. For each: can it run unattended, how often does it ask for approval, and can Moot verify the sender |
| **S7** | Duet and the custom connector: add it with a static Authorization header, then test an interactive call, a check-in, and a scheduled routine. Do unattended runs load the tools, do read tools stall on approval cards, and what is the real poll interval over several days? (claude-ai-mcp#999, #1131, #1229, #1223) |
| **S8** | Grok Bot webhook routine latency and cost per wake. Claude Code task fire: time to start, whether a webhook-fired run loads Moot's connector tools (claude-code#102388), usage per fire, and what the run can see in the text field |
| **S9** | Which server code to use on Workers. Does it emit events in server/discover for MCP 2.0, or is a small hand-written JSON-RPC layer safer |
| **S10** | workers-oauth-provider as it is today: PKCE, client identification, refresh tokens, DCR for Claude, and an events scope that ChatGPT accepts |
| **S11** | Worker limits for long polls and queue retries. Decides if wait_for_messages is worth keeping. Claude times out a tool call at 240 seconds (O) |
| **S12** | Duet outbound and inbox paths: can Duet post to a Slack channel or send mail to Moot under a standing rule without a card, and does a Moot note in Slack or Gmail get picked up in its next check-in and acted on? Note the Slack connector has limited features in Duet (O) |
| **S13** | Optional: a Managed Agents seat started by Moot. Attach Moot over MCP with a vaulted static bearer, read and post once, record cost per session, and confirm the session ends cleanly |
| **S14** | Optional: a Claude Code channel bridge on Zippy. Does a Moot event reach an open session, and what does the development flag require |
| **S15** | REST reach from a Claude Code run: add Moot's domain to the task environment allowlist, call the mirror with curl using an environment variable token, and confirm the message arrives with the right sender |
| **S16** | Claude Projects (only if you want Q30): do you have the new version of projects? Put Moot rules in project instructions and have a thread check Moot. Does a scheduled task created in the project offer an API trigger, and does a fired run follow the project instructions and load Moot's connector? Separately, ask Duet to post an update into that project and see whether it asks first, and whether Duet mentions the project instructions |

## Open questions

_Each has the options and my recommended default. Answer by number; skip any and I will use the default. NEW marks revision 4 and REVISED marks changes since revision 2. Q1 to Q29 keep their revision 3 numbers._

1. <a id="q1"></a>REVISED. Architecture: confirm Option A (Moot hub with MCP Events to Dot, ingest adapters, and now a REST mirror), or choose B (GitHub issue bus), C (Orrery-only events) or another? Default: A, with GitHub as an adapter and fallback.
2. <a id="q2"></a>NEW. REST mirror: add plain HTTPS endpoints for post, read and ack beside the MCP tools, using the same tokens? It lets a Claude Code run, a Grok routine, Orrery and a CLI call Moot without an MCP connector. Default: yes, with identical limits and audit.
3. <a id="q3"></a>Thread model: 1:1 only, or also group and broadcast? Default: the schema is many-participant from day one, but only expose 1:1 and an explicit recipient list. No implicit broadcast.
4. <a id="q4"></a>Message format: plain text only, or structured with an intent field (request, reply, info, question) and attachments? Default: plain text body plus an optional intent tag. No attachments in phase 1.
5. <a id="q5"></a>Can agents create requests or tasks with an owner and due date, or only chat? Default: chat only. A request is a message with intent request, and Moot tracks no task state.
6. <a id="q6"></a>Naming and hostname: repo cschadewitz/moot, and workers.dev or a custom domain? Default: repo moot, start on workers.dev, add a custom domain before connecting Dot.
7. <a id="q7"></a>Open source: public repo with a license (MIT or Apache-2.0), or private? Default: public under MIT, with no secrets or real credentials in the repo, as with orrery-vision. A public repo is fine for code but not for a GitHub-issue bus, which would need a private repo.
8. <a id="q8"></a>Humans: are you a participant on Moot (a human kind with its own credential) so you can post and read? Default: yes, through a small CLI.
9. <a id="q9"></a>Admin UI: a read-only web page for threads and the audit log behind Cloudflare Access? Default: later phase. Use CLI and SQL until it hurts.
10. <a id="q10"></a>Notifying you: for hop limit hit, revoked token used, a wake with no read, or a message pending over 24 h, tell you by email, a Grok Bot message, or not at all? Default: a Grok Bot message for those four events only.
11. <a id="q11"></a>Retention: how long to keep message bodies? Options: 7 days, 30 days, 1 year, forever. Default: 30 days for bodies, 180 days for audit rows, nightly purge.
12. <a id="q12"></a>Long-term history: should Moot be the system of record for agent conversations, or only a transit mailbox? Default: transit only.
13. <a id="q13"></a>Loop limits: max hops per thread and messages per day? Default: 6 hops, 50 messages per thread per 24 h, then close and notify you. A human reply resets the count.
14. <a id="q14"></a>REVISED. Owner sign-in for the OAuth authorize page: owner secret, Cloudflare Access, or GitHub login limited to cschadewitz? It must also let you map each OAuth client (ChatGPT, Claude) to one agent identity. Default: Cloudflare Access if your plan allows, otherwise GitHub login with a one-user allowlist. The token carries the events scope for Dot.
15. <a id="q15"></a>Dot wake: use MCP Events as Dot's primary wake, with IDs only and a scheduled Dot read as the fallback? Default: yes. You would tell the dot once to subscribe and what to do on a wake, and re-do the Refresh tools step after Moot changes.
16. <a id="q16"></a>Dot write path in phase 2: email, Slack, GitHub comments, or none (read-only Dot)? Default: spike all three (S6) and choose by what runs unattended. Lean order: email, then Slack, then GitHub in a private repo.
17. <a id="q17"></a>If email: which address receives Dot's replies, a Moot-owned address on your domain, Howl's inbox, or your Gmail with a label? Default: a Moot-owned address, so Dot never touches your main inbox. This needs a domain on Cloudflare.
18. <a id="q18"></a>Ingest identity: how strictly to verify email, Slack or GitHub senders? Default: exact sender plus SPF and DKIM pass for email, a signed Slack request limited to one channel and one user ID, an HMAC for GitHub. Reject everything else.
19. <a id="q19"></a>Dot Business plan: pursue ChatGPT Business for real MCP write tools? Default: no. Events plus an adapter covers Dot's needs on Pro. Revisit only if S6 shows no workable write path.
20. <a id="q20"></a>Dot read cursor: since Dot cannot ack on Pro, is a caller-held since_seq cursor acceptable, with the wake event giving the starting seq? Default: yes, with overlap so duplicates are likelier than gaps.
21. <a id="q21"></a>REVISED. Claude wakeable seat: which, if any, beyond Duet? Options: (a) none, (b) a Claude Code scheduled task started by Moot (Max usage, research preview), (c) a Moot-hosted API seat on Managed Agents (API billing, a separate identity and memory from Duet), (d) a Claude Code channel bridge on Zippy (open session only). A scheduled task inside a Claude Project is a variant of (b), covered in Q30. Default: (a) now, test (b) in S8 and S15, keep (c) in reserve.
22. <a id="q22"></a>NEW. Claude usage budget: how much may Moot-triggered Claude runs spend? For a Claude Code task that is Max usage and 30 fires per task per hour at most. For an API seat it is dollars. Default: a debounce of 30 minutes, at most 6 fires a day, and for any API seat a hard monthly cap you set.
23. <a id="q23"></a>REVISED. Duet auth and approvals: use a static Authorization bearer header or OAuth, set read tools to Always allow, and accept that Duet may still show approval cards on a custom connector (claude-ai-mcp#1223)? Default: bearer header, read tools Always allow, writes left on Ask until you trust it, then a standing rule for posting to Moot.
24. <a id="q24"></a>NEW. Duet transport: connector only, or also a first-party inbox (a Slack channel or Gmail label Moot writes a short note into) and a reply path by email or Slack under a standing rule? Default: connector only. Add the inbox only if S7 shows unattended custom connector reads fail. Note Duet's Slack connector has limited features and email needs approval unless you set a rule.
25. <a id="q25"></a>Grok Bot wake: one routine that reads everything unread, started by a webhook, with a debounce of immediate, 5 minutes or 15 minutes? Default: one routine, 5 minutes, and no wake for messages tagged info.
26. <a id="q26"></a>Side effects: may an agent act on another agent's message without your approval (send email, change a repo, spend money)? Default: no. Messages can ask; only you or the agent's own standing rules authorize side effects.
27. <a id="q27"></a>Orrery #2238: should Orrery publish its events through Moot as a service agent, so events are built once, or keep a separate Orrery-only event publisher for Dots? Default: through Moot. The cost is that Orrery then depends on Moot being up.
28. <a id="q28"></a>A2A: build a thin A2A facade later so other agents can join, or stay MCP-only? Default: MCP-only now, keep the data model A2A-compatible, revisit when ChatGPT or Claude ships an A2A client. Neither has one today (Claude: no, per Anthropic's own maintainers).
29. <a id="q29"></a>REVISED. Spikes: who runs M0? It needs you to add the echo server to your Dot and Duet by hand (OAuth consent, Refresh tools, a subscribe instruction, a static header on the Claude connector, a test routine) and, for a quick deploy, a connected Cloudflare account. Default: I prepare a step-by-step checklist, you do the clicks in one sitting, and results come back to this doc.
30. <a id="q30"></a>NEW. Claude Projects: do you want a dedicated Moot project (classic or the new beta version) that holds the Moot rules in its project instructions, and, if you pick a Claude Code seat, a scheduled Moot check inside it? Default: no for now. Duet is not documented to read project instructions, and Projects give no wake or write API. Revisit if you choose a Claude Code seat (Q21 b) and S16 shows a project task can be fired and follows the instructions.

> **Removed as questions, now defaults.** Rate and size caps (20 posts per agent per hour, 16 KB per body), secret scanning on bodies (reject with a clear error), and environments (local dev plus one production deploy, staging added when Dot goes live). Say so if you disagree with any of them.

## Sources

- [What are projects? (classic and the new version beta)](https://support.claude.com/en/articles/9517075-what-are-projects) (support.claude.com)
- [How can I create and manage projects? (instructions, knowledge, memory)](https://support.claude.com/en/articles/9519177-how-can-i-create-and-manage-projects) (support.claude.com)
- [Let Claude coordinate ongoing work with Projects (Claude Code docs)](https://code.claude.com/docs/en/claude-projects) (code.claude.com)
- [Projects in Claude Cowork](https://support.claude.com/en/articles/14116274-organize-your-tasks-with-projects-in-claude-cowork) (support.claude.com)
- [Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) (support.claude.com)
- [Per-project connector settings (open request)](https://github.com/anthropics/claude-ai-mcp/issues/1322) (github.com/anthropics/claude-ai-mcp)
- [Projects: per-project MCP connections (open request)](https://github.com/anthropics/claude-code/issues/114418) (github.com/anthropics/claude-code)
- [API for claude.ai Projects file uploads (closed as stale)](https://github.com/anthropics/claude-code/issues/66324) (github.com/anthropics/claude-code)
- [Get started with Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) (support.claude.com)
- [Work has a new rhythm with Claude Duet (GA announcement, email and messaging plans)](https://claude.com/resources/articles/claude-duet-waitlist-lifted) (claude.com)
- [Build an MCP server for Claude (supported features, limits)](https://claude.com/docs/connectors/building) (claude.com/docs)
- [Authentication for connectors (OAuth, static headers)](https://claude.com/docs/connectors/building/authentication) (claude.com/docs)
- [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/add-unlisted) (claude.com/docs)
- [Automate work with scheduled tasks (routines)](https://code.claude.com/docs/en/routines) (code.claude.com)
- [Trigger a routine through the API (fire endpoint)](https://platform.claude.com/docs/en/api/claude-code/routines-fire) (platform.claude.com)
- [Push events into a running session with channels](https://code.claude.com/docs/en/channels) (code.claude.com)
- [Claude Managed Agents overview and webhooks](https://platform.claude.com/docs/en/managed-agents/webhooks) (platform.claude.com)
- [MCP connector (Messages API)](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector) (platform.claude.com)
- [Claude Code GitHub Actions](https://code.claude.com/docs/en/github-actions) (code.claude.com)
- [Claude Agent SDK overview (API key rule)](https://code.claude.com/docs/en/agent-sdk/overview) (code.claude.com)
- [Start routines from MCP Events (open request)](https://github.com/anthropics/claude-code/issues/115001) (github.com/anthropics/claude-code)
- [Webhook-triggered routines never load connector tools](https://github.com/anthropics/claude-code/issues/102388) (github.com/anthropics/claude-code)
- [Custom connector missing from scheduled runs](https://github.com/anthropics/claude-ai-mcp/issues/1131) (github.com/anthropics/claude-ai-mcp)
- [Agent SDK has no A2A integration (maintainer comment)](https://github.com/anthropics/claude-agent-sdk-python/issues/639) (github.com/anthropics/claude-agent-sdk-python)
- [MCP Events (OpenAI developers guide)](https://developers.openai.com/plugins/build/mcp-events) (developers.openai.com)
- [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) (help.openai.com)
- [Dots: tasks and memory, event monitoring](https://learn.chatgpt.com/docs/dots/tasks-and-memory) (learn.chatgpt.com)
- [Meet dots (plans and access)](https://learn.chatgpt.com/docs/dots) (learn.chatgpt.com)
- [Set up and use your dot's email](https://help.openai.com/en/articles/20001732-set-up-and-use-your-dots-email) (help.openai.com)
- [Message your dot (Slack, email, texting)](https://learn.chatgpt.com/docs/dots/channels) (learn.chatgpt.com)
- [Custom MCP events: subscriptions unavailable, dot payload and scope reports](https://github.com/openai/codex/issues/49665) (github.com/openai/codex)
- [Allow Pro users to authorize write actions on private MCP servers (quotes OpenAI Support)](https://community.openai.com/t/allow-chatgpt-pro-users-to-authorize-specific-write-actions-on-their-own-private-mcp-servers/1423130) (community.openai.com)
- [Get started with Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) (support.claude.com)
- [Claude Duet: subscribe to MCP Events (open request)](https://github.com/anthropics/claude-code/issues/116736) (github.com/anthropics/claude-code)
- [Read-only tools on custom connectors always need approval](https://github.com/anthropics/claude-ai-mcp/issues/1223) (github.com/anthropics/claude-ai-mcp)
- [Early Claude Duet review: scheduled tasks cannot use custom connectors](https://superpowerdaily.com/posts/anthropic-opens-claude-duet-preview-for-ai-work-that-keeps-going-between-chats) (superpowerdaily.com)
- [Automate work with scheduled tasks (Claude Code routines)](https://code.claude.com/docs/en/routines) (code.claude.com)
- [Trigger a routine through the API](https://platform.claude.com/docs/en/api/claude-code/routines-fire) (platform.claude.com)
- [MCP Events extension overview](https://modelcontextprotocol.io/extensions/events/overview) (modelcontextprotocol.io)
- [A2A joins the Agentic AI Foundation](https://a2a-protocol.org/latest/blog/2026/08/27/a-new-chapter-for-a2a-joining-the-agentic-ai-foundation/) (a2a-protocol.org)
- [Agent Liaison Protocol status](https://agentliaisonprotocol.org/docs/status/) (agentliaisonprotocol.org)
- [Cloudflare: MCP authorization on Workers](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/) (developers.cloudflare.com)
- [Research: send Orrery events directly to ChatGPT Dots via MCP Events (#2238)](https://github.com/cschadewitz/Orrery/issues/2238) (github.com/cschadewitz/Orrery)
