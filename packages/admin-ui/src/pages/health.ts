import { html } from '../html.js';
import type { AdminPage } from '../shell.js';

export const healthPage: AdminPage = {
  nav: 'health',
  register(router) {
    router.get('/admin/health', async () => ({ title: 'Health', body: html`<p class="muted">This page is not built yet.</p>` }));
  }
};
