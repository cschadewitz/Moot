import { hashToken, type OwnerPostInput, type PostMessageResult } from '@moot/shared';
import type { AdminPage, FormRequest } from '../shell.js';
import { agentMap, agentNames, subjectOf, threadPath, type Agents } from './threads/common.js';
import { detailBody } from './threads/detail.js';
import { filtersFrom, listBody } from './threads/list.js';
import { newBody, newPath, parseKind } from './threads/new.js';

const CSS = `
.threads-meta { display: flex; flex-wrap: wrap; gap: 0.1rem 1rem; }
.threads-help { margin: 0.25rem 0 0.75rem; font-size: 0.9rem; }
.threads-filters { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: end; }
.threads-filters label { margin-top: 0; } .threads-filters > div { flex: 1 1 9rem; min-width: 0; }
.threads-list { list-style: none; margin: 0 0 1rem; padding: 0; border-top: 1px solid var(--line); }
.threads-list li { display: grid; gap: 0.15rem; padding: 0.7rem 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.threads-subject { font-weight: 600; }
main:has(.threads-page) h1 { overflow-wrap: anywhere; }
.threads-columns { display: grid; gap: 0 1.5rem; }
.threads-columns > div { min-width: 0; }
@media (min-width: 60rem) { .threads-columns { grid-template-columns: minmax(0, 1fr) 19rem; } }
.threads-columns .card h2, form.threads-post > p:first-of-type { margin-top: 0; }
.threads-messages { list-style: none; margin: 1rem 0; padding: 0; }
.threads-message { overflow-wrap: anywhere; } .threads-message:target { border-color: var(--accent); }
.threads-message details { font-size: 0.9rem; } .threads-message summary { cursor: pointer; }
.threads-message td { overflow-wrap: normal; } .threads-message td time { white-space: nowrap; }
.threads-text { white-space: pre-wrap; margin: 0.75rem 0; }
.mentions-list { list-style: none; margin: 0.25rem 0 0; padding: 0.25rem; max-width: 32rem; max-height: 15rem; overflow-y: auto; border: 1px solid var(--line); border-radius: 6px; background: Canvas; }
.mentions-list li { padding: 0.4rem 0.5rem; border-radius: 4px; cursor: pointer; overflow-wrap: anywhere; } .mentions-list li:hover { background: var(--card); }
.mentions-list li[aria-selected=true] { background: var(--card); outline: 2px solid var(--accent); outline-offset: -2px; }
.mentions-status { margin: 0.4rem 0 0; font-weight: 600; }
.threads-text mark { background: none; color: inherit; font-weight: 700; text-decoration: underline 2px var(--accent); text-underline-offset: 0.2em; }
.threads-members { list-style: none; margin: 0 0 0.75rem; padding: 0; }
.threads-members li { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; padding: 0.3rem 0; overflow-wrap: anywhere; }
.threads-members form { flex: none; }
.threads-add { flex-wrap: nowrap; } .threads-add select { min-width: 0; }
.threads-kinds { margin-bottom: 1rem; } .threads-kinds a[aria-current] { color: CanvasText; font-weight: 600; }
.threads-to { border: 1px solid var(--line); border-radius: 6px; margin: 0.75rem 0; padding: 0.25rem 0.75rem 0.5rem; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(15rem, 100%), 1fr)); gap: 0 1rem; }
.threads-to legend { font-weight: 600; } .threads-to label { font-weight: 400; margin: 0; padding: 0.3rem 0; overflow-wrap: anywhere; display: flex; gap: 0.5rem; align-items: baseline; }
`;

const bodyOf = (form: URLSearchParams): string => (form.get('body') ?? '').replace(/\r\n?/g, '\n');

/**
 * The same form sent twice posts once. The content is part of the key: text edited after going back in the
 * browser is a new message, not a repeat.
 */
function idempotencyKey(form: URLSearchParams): string {
  const fields = ['once', 'kind', 'subject', 'body'].map((k) => form.get(k));
  return `admin-${hashToken(JSON.stringify([...fields, form.getAll('to'), form.getAll('mentions')]))}`;
}

/** Ids that the script on the page found for the @names in the text. The server looks for names itself too. */
function mentionsOf(form: URLSearchParams): Pick<OwnerPostInput, 'mentions'> {
  const mentions = form.getAll('mentions').filter(Boolean);
  return mentions.length > 0 ? { mentions } : {};
}

function sentNotice(r: PostMessageResult, agents: Agents, wakesNobody: boolean): string {
  const to = r.delivered_to.length <= 5 ? agentNames(agents, r.delivered_to) : `${r.delivered_to.length} agents`;
  if (r.mentioned.length > 0) return `Sent to ${to}. Mentioned: ${agentNames(agents, r.mentioned)}.`;
  return `Sent to ${to}.${wakesNobody ? ' Nobody was mentioned, so nobody was woken.' : ''}`;
}

/** Find, read, reply to and manage threads (contracts/admin-ui.md, contracts/groups.md). */
export const threadsPage: AdminPage = {
  nav: 'threads',
  css: CSS,
  register(router, { core, settings }) {
    const thread = (r: FormRequest): string => threadPath(r.param('id'));

    router.get('/admin/threads', async (r) => {
      const q = filtersFrom(r.query);
      const [{ threads, next_cursor }, agents] = await Promise.all([core.listThreads(r.actx, q), core.listAgents(r.actx)]);
      return { title: 'Threads', body: listBody(threads, next_cursor, q, agentMap(agents)) };
    });

    router.get('/admin/threads/new', async (r) => {
      const [agents, s] = await Promise.all([core.listAgents(r.actx), settings.get()]);
      const to = r.c.req.queries('to') ?? [];
      const subject = r.query('subject') ?? '';
      return { title: 'Start a thread', mentions: true, body: newBody({ kind: parseKind(r.query('kind')), to, subject, agents: agentMap(agents), settings: s, csrf: r.session.csrf }) };
    });

    router.post(
      '/admin/threads/new',
      async (r) => {
        const kind = parseKind(r.form.get('kind'));
        const input: OwnerPostInput = { thread_kind: kind, body: bodyOf(r.form), idempotency_key: idempotencyKey(r.form), ...mentionsOf(r.form) };
        if (kind !== 'broadcast') input.to = r.form.getAll('to');
        const subject = r.form.get('subject')?.trim();
        if (subject) input.subject = subject;
        // Read first: nothing may fail after the post, or it would be reported as not sent.
        const agents = agentMap(await core.listAgents(r.actx));
        const sent = await core.postAsOwner(r.actx, input);
        return { to: threadPath(sent.thread_id), notice: sentNotice(sent, agents, kind !== 'direct') };
      },
      {
        // Keep what fits in an address: everything but the message text.
        errorTo: (r) => {
          const q = new URLSearchParams();
          for (const id of r.form.getAll('to').slice(0, 50)) q.append('to', id.slice(0, 64));
          q.set('subject', (r.form.get('subject') ?? '').slice(0, 1000));
          return `${newPath(parseKind(r.form.get('kind')))}&${q.toString()}`;
        }
      }
    );

    router.get('/admin/threads/:id', async (r) => {
      const [detail, agents, s] = await Promise.all([core.getThread(r.actx, r.param('id')), core.listAgents(r.actx), settings.get()]);
      return {
        title: subjectOf(detail.thread),
        mentions: true,
        body: detailBody({ detail, agents: agentMap(agents), settings: s, csrf: r.session.csrf, upTo: r.query('upto') })
      };
    });

    router.post(
      '/admin/threads/:id/reply',
      async (r) => {
        const agents = agentMap(await core.listAgents(r.actx));
        const sent = await core.postAsOwner(r.actx, { thread_id: r.param('id'), body: bodyOf(r.form), idempotency_key: idempotencyKey(r.form), ...mentionsOf(r.form) });
        return { to: threadPath(sent.thread_id), notice: sentNotice(sent, agents, sent.thread_kind === 'group') };
      },
      { errorTo: thread }
    );

    router.post(
      '/admin/threads/:id/close',
      async (r) => {
        const reason = r.form.get('reason')?.trim();
        await core.setThreadStatus(r.actx, r.param('id'), 'closed', reason || undefined);
        return { to: thread(r), notice: 'Thread closed.' };
      },
      { errorTo: thread }
    );

    router.post(
      '/admin/threads/:id/reopen',
      async (r) => {
        await core.setThreadStatus(r.actx, r.param('id'), 'open');
        return { to: thread(r), notice: 'Thread reopened.' };
      },
      { errorTo: thread }
    );

    router.post(
      '/admin/threads/:id/members',
      async (r) => {
        const add = r.form.getAll('add').filter(Boolean);
        const remove = r.form.getAll('remove').filter(Boolean);
        const done = await core.updateThreadMembers(r.actx, { thread_id: r.param('id'), ...(add.length > 0 && { add }), ...(remove.length > 0 && { remove }) });
        const changes = [done.added.length > 0 && `Added ${done.added.join(', ')}.`, done.removed.length > 0 && `Removed ${done.removed.join(', ')}.`].filter(Boolean);
        return { to: thread(r), notice: changes.join(' ') || 'Nothing to change.' };
      },
      { errorTo: thread }
    );
  }
};
