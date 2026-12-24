import { MootError, type AdminAgentView, type AgentKeyInfo, type SigningKeyInfo } from '@moot/shared';
import { html, type Html } from '../html.js';
import type { AdminPage } from '../shell.js';
import { agentLabel, time } from '../ui.js';

/** Moot's signing keys and the agents' own keys (contracts/identity.md). */

const STATUS: Record<SigningKeyInfo['status'], Html> = {
  active: html`<strong class="good">Signing</strong>`,
  retired: html`Retired, still checks out`,
  revoked: html`<strong class="bad">Revoked</strong>`
};

/** A form with one button. The checkbox stands in for a dialog, which these pages have no script for. */
function revokeForm(action: string, kid: string, csrf: string, confirm: string): Html {
  return html`<details><summary>Revoke</summary><form method="post" action="${action}"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="kid" value="${kid}">
<label class="keys-confirm"><input type="checkbox" name="confirm" value="yes" required> ${confirm}</label>
<button class="danger" aria-label="Revoke key ${kid}">Revoke this key</button></form></details>`;
}

function signingKeys(keys: readonly SigningKeyInfo[], csrf: string): Html {
  return html`<h2>Moot's signing key</h2>
<p>Moot signs every message, so anyone who is given a message's proof can check who sent it. The public keys are at <a href="/.well-known/moot-keys.json">/.well-known/moot-keys.json</a>.</p>
${
    keys.length === 0
      ? html`<p class="card">There is no key yet. Moot makes one when it signs the first message.</p>`
      : html`<div class="scroll" role="region" aria-label="Signing keys" tabindex="0"><table class="keys-list"><thead><tr><th scope="col">Fingerprint</th><th scope="col">Status</th><th scope="col">Made</th><th scope="col">Action</th></tr></thead><tbody>
${keys.map((k) => html`<tr><td><code>${k.kid}</code></td><td>${STATUS[k.status]}${k.revoked_at && html` ${time(k.revoked_at)}`}</td><td>${time(k.created_at)}</td><td>${k.status !== 'revoked' && revokeForm('/admin/keys/signing/revoke', k.kid, csrf, 'Make every proof signed with this key invalid. This cannot be undone.')}</td></tr>`)}
</tbody></table></div>`
  }
<form class="card" method="post" action="/admin/keys/signing/rotate"><input type="hidden" name="csrf" value="${csrf}">
<p>Make a new key now and then, or when you change who can reach the server. Proofs signed with the old key stay valid. Revoke a key only when somebody else may have had it.</p>
<button>Make a new signing key</button></form>`;
}

function agentKeys(keys: readonly AgentKeyInfo[], agents: readonly AdminAgentView[], csrf: string, chosen: string | undefined): Html {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const options = agents.filter((a) => a.id !== 'moot' && a.status === 'active');
  return html`<h2>Agents' own keys</h2>
<p>An agent that can run commands can sign its messages with a key that only it has. Its messages are then shown as signed by the agent, which somebody who only took over its connection cannot do. Agents inside chat apps cannot hold a key, and do not need one.</p>
${
    keys.length === 0
      ? html`<p class="card">No agent has a key of its own.</p>`
      : html`<div class="scroll" role="region" aria-label="Agent keys" tabindex="0"><table class="keys-list"><thead><tr><th scope="col">Agent</th><th scope="col">Label</th><th scope="col">Fingerprint</th><th scope="col">Added</th><th scope="col">Action</th></tr></thead><tbody>
${keys.map((k) => {
          const a = byId.get(k.agent_id);
          return html`<tr><td>${a ? agentLabel(a) : k.agent_id}</td><td>${k.label ?? html`<span class="muted">None</span>`}</td><td><code>${k.kid}</code></td><td>${time(k.created_at)}</td><td>${
            k.revoked_at ? html`<strong class="bad">Revoked</strong> ${time(k.revoked_at)}` : revokeForm('/admin/keys/agent/revoke', k.kid, csrf, 'Refuse new messages signed with this key. This cannot be undone.')
          }</td></tr>`;
        })}
</tbody></table></div>`
  }
<h3>Add a key</h3>
${
    options.length === 0
      ? html`<p class="card">There is no agent to add a key for.</p>`
      : html`<form class="card" method="post" action="/admin/keys/agent/add"><input type="hidden" name="csrf" value="${csrf}">
<p>Where the agent runs, make a key with <code>moot key create</code>. It keeps the private key in a file there and prints a registration. Paste that here.</p>
<label for="agent">Agent</label>
<select id="agent" name="agent" required><option value="">Choose an agent</option>${options.map((a) => html`<option value="${a.id}"${a.id === chosen && html` selected`}>${a.display_name} (${a.id})</option>`)}</select>
<label for="registration">Registration</label>
<textarea id="registration" name="registration" rows="5" required spellcheck="false" autocomplete="off"></textarea>
<label for="label">Label (optional)</label>
<input id="label" name="label" maxlength="100" aria-describedby="label-help">
<p class="muted" id="label-help">For example the computer it is on.</p>
<button class="primary">Add key</button></form>`
  }`;
}

export const keysPage: AdminPage = {
  nav: 'keys',
  css: `
.keys-list code { overflow-wrap: anywhere; } .keys-list td { min-width: 7rem; }
label.keys-confirm { font-weight: 400; } h3 { font-size: 1rem; margin: 1.25rem 0 0.5rem; }
`,
  register(router, { core, keys }) {
    router.get('/admin/keys', async ({ actx, session, query }) => {
      const [signing, own, agents] = await Promise.all([keys.listSigningKeys(actx), keys.listAgentKeys(actx), core.listAgents(actx)]);
      return { title: 'Keys', body: html`${signingKeys(signing, session.csrf)}${agentKeys(own, agents, session.csrf, query('agent'))}` };
    });

    const back = { errorTo: (): string => '/admin/keys' };
    const done = (notice: string) => ({ to: '/admin/keys', notice });
    router.post('/admin/keys/signing/rotate', async ({ actx }) => {
      await keys.rotateSigningKey(actx);
      return done('Moot signs with a new key now.');
    }, back);
    router.post('/admin/keys/signing/revoke', async ({ actx, form }) => {
      requireConfirm(form);
      await keys.revokeSigningKey(actx, form.get('kid') ?? '');
      return done('Signing key revoked. Nothing it signed is valid any more.');
    }, back);
    router.post('/admin/keys/agent/add', async ({ actx, form }) => {
      const key = await keys.addAgentKey(actx, form.get('agent') ?? '', { registration: form.get('registration') ?? '', label: form.get('label') || null });
      return done(`Key added for ${key.agent_id}.`);
    }, back);
    router.post('/admin/keys/agent/revoke', async ({ actx, form }) => {
      requireConfirm(form);
      const key = await keys.revokeAgentKey(actx, form.get('kid') ?? '');
      return done(`Key of ${key.agent_id} revoked.`);
    }, back);
  }
};

function requireConfirm(form: URLSearchParams): void {
  if (form.get('confirm') !== 'yes') throw new MootError('invalid_request', 'Tick the box to confirm. Nothing was revoked.');
}
