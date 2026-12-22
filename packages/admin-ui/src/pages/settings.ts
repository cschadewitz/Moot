import { html } from '../html.js';
import type { AdminPage } from '../shell.js';

export const settingsPage: AdminPage = {
  nav: 'settings',
  register(router) {
    router.get('/admin/settings', async () => ({ title: 'Settings', body: html`<p class="muted">This page is not built yet.</p>` }));
  }
};
