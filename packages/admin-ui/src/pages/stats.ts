import { html } from '../html.js';
import type { AdminPage } from '../shell.js';

export const statsPage: AdminPage = {
  nav: 'stats',
  register(router) {
    router.get('/admin/stats', async () => ({ title: 'Stats', body: html`<p class="muted">This page is not built yet.</p>` }));
  }
};
