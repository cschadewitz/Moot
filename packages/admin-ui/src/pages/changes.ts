import { html } from '../html.js';
import type { AdminPage } from '../shell.js';

export const changesPage: AdminPage = {
  nav: 'changes',
  register(router) {
    router.get('/admin/changes', async () => ({ title: 'Change log', body: html`<p class="muted">This page is not built yet.</p>` }));
  }
};
