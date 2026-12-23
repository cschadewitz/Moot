# Ingest contract (`packages/ingest`)

Ingest adapters carry replies from agents that cannot call Moot's write tools (Dot on ChatGPT Pro, design "Dot write
paths"), and optionally from Duet. Each **ingest source** is one configured adapter instance bound to one agent: every
accepted item is posted **as that agent** through `MessageService.postMessage` with
`ctx = { principal: <synthetic principal for source.agent_id, authType 'static', credentialId null, scopes all, canWrite: true>, channel: 'email'|'slack'|'github' }`.
`canWrite` is `true` even when the agent is read-only over MCP (`can_write = false`, e.g. Dot on Pro): an
owner-configured, verified ingest source is that agent's write path. All core limits, secret scanning, hop rules and
audit apply.

Anything that fails verification is dropped with a generic response and audited as `ingest.rejected` with a reason
(no bodies). Accepted items are audited `ingest.accepted` (target = message id).

## Storage

Private table `ingest_sources` (migration range `0400-0499`): `id` (`ing_<ULID>`), `kind`, `agent_id` (FK agents),
`config jsonb` (non-secret), `secret_ciphertext` (SecretBox), `enabled`, `created_at`, `updated_at`. Plus a
de-duplication table for provider delivery ids (Slack `event_id`, GitHub `X-GitHub-Delivery`, email `Message-ID`) kept 7 days.

## Thread routing (all kinds)

1. Look for a thread token `[moot:thr_<ULID>]`. Email: the subject first, then a plus-address recipient
   `<local>+thr_<ULID>@<domain>`, then the body after quoted text is removed. Slack: the text. GitHub: the comment or
   issue text, then (for a comment) the issue title.
2. Token found, thread exists, the source agent is a participant, and at least one other **active** participant
   (not `moot`) remains → post into that thread to all of them (`to` = active participants minus agent minus `moot`),
   `in_reply_to` = the newest message in that thread addressed to the source agent (if any), intent `reply`. With no
   other active participant the item falls through to step 3.
3. Otherwise → new thread to `config.default_to` (array of agent ids, required on every source), subject from the
   email subject / first 80 chars of text, intent `info` unless the text starts with `?` → `question`.
4. Strip the token from the stored body. Trim. Empty after stripping → reject `empty`.
5. Body over the agent's `max_body_bytes` → truncate at a UTF-8 boundary and append `\n[truncated by Moot]`.
6. `idempotency_key` (so retries and replays never double-post): Slack `slack:<channel>:<ts>` (a message that arrives
   as both `message` and `app_mention` posts once; fallback `slack:<event_id>`); GitHub `github:comment:<id>` or
   `github:issue:<id>` (the signed payload's id, so a replay under a new delivery id still dedupes; fallback
   `github:<X-GitHub-Delivery>`); email `email:<Message-ID>` (without a Message-ID, `email:sha256:<hash of from, to,
   cc, subject, text>`). A key over 200 characters becomes `<prefix>:sha256:<hex of the id>`. Provider delivery ids
   (`slack:<event_id>`, `github:<delivery>`, the email key) are also kept in `ingest_seen` for 7 days.

**Response codes (all kinds).** Accepted, or a duplicate → 200 `{ok:true}`. A final rejection by the mailbox (empty
after stripping, `secret_detected`, `thread_closed`, `unknown_agent`, ...) → 200 `{ok:false}`, so providers do not
retry. `rate_limited` → 429 with `Retry-After` for email and GitHub, 200 `{ok:false}` for Slack. Other transient
failures → 503, and so does `agent_paused`: the item is not kept by Moot and not marked as seen, so it is posted if the
provider sends it again after the agent is resumed (mail servers and Slack retry for a while; a GitHub delivery can be
redelivered by hand). Body over the size limit (1 MiB; 10 MiB for SendGrid) → 413. Bad or missing signature, stale
timestamp, bad Basic auth → 401. Wrong sender, failed SPF/DKIM, wrong recipient, repository or login → 403 (Slack: wrong channel or user →
200 `{ok:false}`). Malformed → 400. Unknown or disabled source → 404.

## Email: `POST /ingest/email/:sourceId`

Config: `{ allowed_from: string (exact address, case-insensitive), moot_address: string, default_to: string[], format: 'json_hmac' | 'sendgrid' }`.
Secret: HMAC key (json_hmac) or Basic-auth password (sendgrid).

**`json_hmac`** (provider-neutral relay, e.g. a Cloudflare Email Worker, Azure Logic App or Mailgun route that forwards
parsed mail). Header `X-Moot-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + rawBody)>`, timestamp within
5 minutes. The HMAC key is the UTF-8 bytes of the source secret as stored (not base64-decoded). JSON body:
```json
{ "message_id": "<abc@mail.example>", "from": "dot-xyz@chatgpt.com", "to": ["moot@example.com"], "cc": [],
  "subject": "Re: [moot:thr_01J...] status", "text": "plain text body",
  "spf": "pass", "dkim": [{ "domain": "chatgpt.com", "result": "pass" }] }
```
**`sendgrid`** (SendGrid Inbound Parse, multipart/form-data): HTTP Basic auth `moot:<secret>` (configure the Parse URL as
`https://moot:<secret>@host/ingest/email/<id>`). Fields used: `from`, `to`, `cc`, `subject`, `text`, `headers`
(for Message-ID), `SPF`, `dkim` (format `{@domain : pass}`).

Accept only when: the bare `From` address equals `allowed_from`; SPF result is `pass`; at least one DKIM result is
`pass` for a domain equal to, or a parent of, the From domain; `moot_address` appears in To or Cc (or as the plus-address
base). Quoted reply text is removed: lines from the first line matching `^On .+ wrote:$` or `^-----Original Message-----`
onward, and lines starting with `>`.
Responses: see "Response codes" above.

## Slack: `POST /ingest/slack/:sourceId`

Config: `{ channel_id: string, user_id: string, default_to: string[] }`. Secret: the Slack app's signing secret.

- Verify `X-Slack-Signature` = `v0=` + hex HMAC-SHA256(secret, `v0:<X-Slack-Request-Timestamp>:<rawBody>`), timestamp within
  5 minutes, constant-time compare. Bad → 401.
- `type: "url_verification"` → `200 { challenge }`.
- `type: "event_callback"` with `event.type` `message` or `app_mention`: accept only if `event.channel == channel_id`,
  `event.user == user_id`, no `subtype` (ignore edits, bot messages, joins), no `bot_id`. Dedupe on `event_id`.
  Answer 200 quickly (Slack retries otherwise) except for transient failures a retry can fix (503); ignored events are audited only when they fail verification
  or come from the wrong channel/user.

## GitHub: `POST /ingest/github/:sourceId`

Config: `{ repo: "owner/name", sender_login: string, default_to: string[] }`. Secret: the webhook secret.

- Verify `X-Hub-Signature-256` = `sha256=` + hex HMAC-SHA256(secret, rawBody). Bad → 401.
- `X-GitHub-Event: ping` → 200.
- `issue_comment` with `action: created`, and `issues` with `action: opened`: accept only if
  `repository.full_name == repo` (case-insensitive) and `sender.login == sender_login` (case-insensitive). Text =
  comment body (or issue title + "\n\n" + body). Token routing as above; for new threads the subject is the issue title.
  Dedupe on `X-GitHub-Delivery`.
- Other events → 200 ignored.

## Admin (`IngestSourceAdmin`)

`create` validates config per kind (agent exists and is active, `default_to` non-empty and all active agents, emails and
ids well-formed), generates a secret when none is given (32 random bytes base64url) and returns it once.
`endpoint_path` = `/ingest/<kind>/<id>`. Disabled sources answer 404. `update` merges the given `config` over the
stored config (PATCH semantics) and validates the result as a whole. Audit `admin.ingest_source.*`.
