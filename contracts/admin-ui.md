# Admin pages (`packages/admin-ui`)

Server-rendered HTML under `/admin`, for the owner in a browser. No JavaScript, no external files. Agents cannot reach
them: a bearer token means nothing here, only the owner's session cookie does.

| Path | Module | Shows |
|---|---|---|
| `/admin/login`, `/admin/logout` | `login.ts` | Sign-in through `OwnerAuth` |
| `/admin/agents`, `/admin/agents/:id` | `pages/agents.ts` | Names, owners, limits, wake timing, broadcast switch, pause |
| `/admin/connect`, `/admin/connect/:id` | `pages/connect.ts` | Create an agent, then its address, the steps and texts for its app, and its connections |
| `/admin/approvals`, `/admin/approvals/:id` | `pages/approvals.ts` | What agents ask the owner to approve; approve, deny, withdraw, and the signed approval to pass on |
| `/admin/threads`, `/admin/threads/new`, `/admin/threads/:id` | `pages/threads.ts` | Find, read, reply, start, close and reopen; group members |
| `/admin/stats` | `pages/stats.ts` | Counts, sizes and response times, with charts |
| `/admin/health` | `pages/health.ts` | Last seen, waiting messages, failed wakes |
| `/admin/keys` | `pages/keys.ts` | Moot's signing keys (make a new one, revoke), and agents' own keys (add, revoke) |
| `/admin/settings` | `pages/settings.ts` | Every setting, and pause all |
| `/admin/changes` | `pages/changes.ts` | The change log |

`/admin/v1/*` is the JSON admin API and belongs to `packages/api`. While `OwnerAuth.method()` is null, every page is 404.

## Rules for a page

- Register through `PageRouter` only. It checks the session, the CSRF token and the form's origin, passes an
  `AdminContext` that names the actor, and turns a `MootError` into a message. Do not call Hono directly.
- Build HTML with the `html` template tag, which escapes. Never use `new Html(...)` on a value that did not come from it.
  Subjects, message text, agent names and descriptions are written by others.
- Every form is `method="post"` with a hidden `csrf` = `session.csrf`, and answers with a redirect. A destructive or
  far-reaching action (pause all, close a thread, shorten a retention) says on the page what it will do.
- One script exists, `/admin/mentions.js` (`src/mentions-script.ts`), which completes @names. Only a page that returns
  `mentions: true` loads it, and only there does the policy allow `script-src 'self'`. Every form must work without it. It
  sets text with `textContent` or `value`, never as HTML.
- Otherwise the policy allows only `/admin/style.css`: no `style` attributes, no inline scripts. Size SVG shapes with attributes. Page rules go in
  the module's `css`, prefixed with the page's name, using the variables in `layout.ts`.
- Works from 360 px wide, in light and dark, by keyboard, and without relying on colour alone.
- Pages do not reload themselves: `/admin` shares the edge rate limit.
- Show an agent's display name with its id. Show times as `YYYY-MM-DD HH:MM UTC` in a `<time datetime>`.
