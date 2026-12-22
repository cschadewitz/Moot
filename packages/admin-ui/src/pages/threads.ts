import { html } from '../html.js';
import type { AdminPage } from '../shell.js';

export const threadsPage: AdminPage = {
  nav: 'threads',
  register(router) {
    router.get('/admin/threads', async () => ({ title: 'Threads', body: html`<p class="muted">This page is not built yet.</p>` }));
  }
};
