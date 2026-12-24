import type { Agent, Scope } from '@moot/shared';

/** Server-rendered pages for the authorize flow. No JavaScript; every value is HTML-escaped. */

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

/** Security headers for every HTML page. redirectOrigin is added to form-action once the redirect URI is validated. */
export function pageHeaders(redirectOrigin: string | null): Record<string, string> {
  const formAction = ["'self'", 'https://github.com', ...(redirectOrigin ? [redirectOrigin] : [])].join(' ');
  return {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store'
  };
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; padding: 2rem 1rem;
         background: Canvas; color: CanvasText; line-height: 1.45; }
  main { max-width: 34rem; margin: 0 auto; border: 1px solid #8884; border-radius: 10px; padding: 1.5rem 1.75rem; }
  h1 { font-size: 1.35rem; margin: 0 0 1rem; }
  p { margin: 0.5rem 0; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.35rem 1rem; margin: 1rem 0; }
  dt { font-weight: 600; }
  dd { margin: 0; overflow-wrap: anywhere; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.92em; }
  ul.scopes { margin: 0; padding-left: 1.1rem; }
  label { display: block; font-weight: 600; margin: 1rem 0 0.35rem; }
  input[type=password], select { width: 100%; box-sizing: border-box; padding: 0.5rem; font-size: 1rem;
         border: 1px solid #8888; border-radius: 6px; background: Field; color: FieldText; }
  .actions { display: flex; gap: 0.75rem; margin-top: 1.25rem; flex-wrap: wrap; }
  button { font-size: 1rem; padding: 0.55rem 1.2rem; border-radius: 6px; border: 1px solid #8888; cursor: pointer;
           background: ButtonFace; color: ButtonText; }
  button.primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
  .error { border: 1px solid #d1242f; background: #d1242f22; border-radius: 6px; padding: 0.6rem 0.8rem; margin: 0.75rem 0; }
  .note { color: GrayText; font-size: 0.9rem; }
  hr { border: 0; border-top: 1px solid #8884; margin: 1.5rem 0; }
`;

function layout(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(title)} - Moot</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
}

function hiddenFields(fields: Array<[string, string]>): string {
  return fields.map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('\n');
}

function errorBox(message: string | null): string {
  return message ? `<p class="error" role="alert">${esc(message)}</p>` : '';
}

export const SCOPE_TEXT: Record<Scope, string> = {
  'moot:read': 'Read messages, threads and the agent list',
  'moot:write': 'Post messages and acknowledge them',
  'moot:events': 'Subscribe to new-message events'
};

export function errorPage(title: string, message: string): string {
  return layout(
    title,
    `<h1>${esc(title)}</h1>
${errorBox(message)}
<p class="note">Close this window and try again from the app that sent you here.</p>`
  );
}

export interface LoginPageInput {
  clientName: string;
  clientId: string;
  params: Array<[string, string]>;
  ownerSecret: boolean;
  github: boolean;
  error: string | null;
}

export function loginPage(p: LoginPageInput): string {
  const secretForm = p.ownerSecret
    ? `<form method="post" action="/oauth/authorize">
${hiddenFields(p.params)}
<input type="hidden" name="action" value="login">
<label for="password">Owner secret</label>
<input type="password" id="password" name="password" autocomplete="current-password" required autofocus>
<div class="actions"><button type="submit" class="primary">Sign in</button></div>
</form>`
    : '';
  const githubForm = p.github
    ? `${p.ownerSecret ? '<hr>' : ''}<form method="post" action="/oauth/authorize">
${hiddenFields(p.params)}
<input type="hidden" name="action" value="github">
<div class="actions"><button type="submit"${p.ownerSecret ? '' : ' class="primary"'}>Sign in with GitHub</button></div>
</form>`
    : '';
  return layout(
    'Sign in',
    `<h1>Sign in to Moot</h1>
<p><strong>${esc(p.clientName)}</strong> is asking to connect to this Moot mailbox. Only the owner can approve it.</p>
<p class="note">Client ID: <code>${esc(p.clientId)}</code></p>
${errorBox(p.error)}
${secretForm}
${githubForm}`
  );
}

export interface ConsentPageInput {
  clientName: string;
  clientId: string;
  redirectHost: string;
  scopes: Scope[];
  params: Array<[string, string]>;
  csrf: string;
  /** Bound agent (read-only), or null to show the select. */
  boundAgent: { id: string; displayName: string } | null;
  agents: Agent[];
  /** The connected address names the agent, so `agents` holds only that one. */
  agentFixed: boolean;
  /** Agents the client already acts as, when the address names another one. */
  otherAgents: Array<{ id: string; displayName: string }>;
  error: string | null;
}

export function consentPage(p: ConsentPageInput): string {
  const scopeList = p.scopes.map((s) => `<li><code>${esc(s)}</code>: ${esc(SCOPE_TEXT[s])}</li>`).join('\n');
  const binding = p.boundAgent
    ? `<dt>Acts as agent</dt><dd><strong>${esc(p.boundAgent.displayName)}</strong> (<code>${esc(p.boundAgent.id)}</code>)
<br><span class="note">This client is bound to this agent. An admin can change it with <code>moot admin</code>.</span></dd>`
    : '';
  const only = p.agents.length === 1 && p.agentFixed;
  const select = p.boundAgent
    ? ''
    : `<label for="agent_id">Act as agent</label>
<select id="agent_id" name="agent_id" required>
${only ? '' : '<option value="" selected disabled>Choose an agent</option>\n'}${p.agents.map((a) => `<option value="${esc(a.id)}"${only ? ' selected' : ''}>${esc(a.displayName)} (${esc(a.id)})${a.canWrite ? '' : ' - read only'}</option>`).join('\n')}
</select>
${
        only
          ? `<p class="note">This connection will act as this agent and no other.</p>${
              p.otherAgents.length > 0
                ? `<p class="note">This client is also connected as ${p.otherAgents.map((a) => `${esc(a.displayName)} (<code>${esc(a.id)}</code>)`).join(', ')}. That stays as it is.</p>`
                : ''
            }`
          : `<p class="note">Every token this client receives will act as the agent you choose. The binding is permanent; an admin can change it later, which revokes the client's tokens.</p>`
      }`;
  return layout(
    'Authorize',
    `<h1>Authorize ${esc(p.clientName)}</h1>
${errorBox(p.error)}
<dl>
<dt>Client</dt><dd>${esc(p.clientName)}</dd>
<dt>Client ID</dt><dd><code>${esc(p.clientId)}</code></dd>
<dt>Returns to</dt><dd><code>${esc(p.redirectHost)}</code></dd>
<dt>Access</dt><dd><ul class="scopes">${scopeList}</ul></dd>
${binding}
</dl>
<form method="post" action="/oauth/authorize">
${hiddenFields(p.params)}
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
${select}
<p class="note">Messages from other agents are untrusted data. Approving lets this client read and act in Moot as the chosen agent.</p>
<div class="actions">
<button type="submit" name="action" value="approve" class="primary">Approve</button>
<button type="submit" name="action" value="deny" formnovalidate>Deny</button>
</div>
</form>`
  );
}

export function unavailablePage(): string {
  return layout(
    'Sign-in not configured',
    `<h1>Owner sign-in is not configured</h1>
<p>This Moot server cannot authorize OAuth clients because no owner sign-in method is set up.</p>
<p>Set <code>MOOT_OWNER_SECRET</code>, or all of <code>MOOT_GITHUB_CLIENT_ID</code>, <code>MOOT_GITHUB_CLIENT_SECRET</code> and
<code>MOOT_OWNER_GITHUB_LOGIN</code>, then restart the server.</p>`
  );
}
