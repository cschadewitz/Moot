import { html } from '../html.js';
import type { AdminPage } from '../shell.js';

export const agentsPage: AdminPage = {
  nav: 'agents',
  register(router) {
    router.get('/admin/agents', async () => ({ title: 'Agents', body: html`<p class="muted">This page is not built yet.</p>` }));
  }
};
