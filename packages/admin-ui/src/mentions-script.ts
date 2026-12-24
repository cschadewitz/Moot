/**
 * The only script on the admin pages, served at /admin/mentions.js to the pages that name it (contracts/admin-ui.md).
 * It completes @names in a group or broadcast message and lists the ids of the agents mentioned in hidden `mentions`
 * fields. Without it the form still works: the server finds @names and @ids in the text by itself.
 *
 * The textarea carries the agents and the pattern that finds them as data attributes. Text from others is only ever set as
 * textContent or a value, never parsed as HTML.
 */
export const MENTIONS_JS = `'use strict';
for (const box of document.querySelectorAll('textarea[data-agents]')) {
  const form = box.form;
  const agents = JSON.parse(box.dataset.agents);
  const byTerm = new Map();
  for (const a of agents) byTerm.set(a.name.toLowerCase(), a);
  for (const a of agents) byTerm.set(a.id, a);

  const list = document.createElement('ul');
  list.id = box.id + '-agents';
  list.className = 'mentions-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Agents');
  list.hidden = true;
  const status = document.createElement('p');
  status.className = 'mentions-status';
  status.setAttribute('role', 'status');
  const fields = document.createElement('div');
  box.after(list, status, fields);
  box.setAttribute('aria-autocomplete', 'list');
  box.setAttribute('aria-controls', list.id);
  box.setAttribute('autocomplete', 'off');

  let shown = [];
  let active = 0;
  let start = 0;

  /** Members of a new group are the ticked ones; otherwise the page says who receives the message. */
  const receives = (a) => {
    const tick = [...form.querySelectorAll('input[type=checkbox][name=to]')].find((x) => x.value === a.id);
    return tick ? tick.checked : a.receives;
  };

  const sync = () => {
    const found = new Set();
    for (const m of box.value.matchAll(new RegExp(box.dataset.pattern, 'giu'))) {
      const a = m[1] === undefined ? undefined : byTerm.get(m[1].toLowerCase());
      if (a && receives(a)) found.add(a);
    }
    fields.replaceChildren(...[...found].map((a) => {
      const f = document.createElement('input');
      f.type = 'hidden';
      f.name = 'mentions';
      f.value = a.id;
      return f;
    }));
    const text = found.size > 0 ? 'Asks for an answer from: ' + [...found].map((a) => a.name).join(', ') + '.' : 'Nobody is mentioned yet, so nobody is asked to answer.';
    if (status.textContent !== text) status.textContent = text;
  };

  const close = () => {
    list.hidden = true;
    shown = [];
    box.removeAttribute('aria-activedescendant');
  };
  const highlight = (i) => {
    active = i;
    [...list.children].forEach((li, n) => li.setAttribute('aria-selected', String(n === i)));
    box.setAttribute('aria-activedescendant', list.children[i].id);
    list.children[i].scrollIntoView({ block: 'nearest' });
  };
  const pick = (a) => {
    // Where an older name means another agent, only the id is certain.
    const term = byTerm.get(a.name.toLowerCase()) === a ? a.name : a.id;
    box.setRangeText('@' + term + ' ', start, box.selectionStart, 'end');
    close();
    sync();
    box.focus();
  };
  const suggest = () => {
    const before = box.value.slice(0, box.selectionStart);
    const m = box.selectionStart === box.selectionEnd && /(?<![A-Za-z0-9_.@/-])@([^@\\n]{0,100})$/.exec(before);
    const q = m ? m[1].toLowerCase() : '';
    const hits = m
      ? agents.filter((a) => receives(a) && [a.name, a.id, ...a.name.split(/\\s+/)].some((t) => t.toLowerCase().startsWith(q))).slice(0, 8)
      : [];
    if (hits.length === 0) return close();
    start = m.index;
    shown = hits;
    list.replaceChildren(...hits.map((a, i) => {
      const li = document.createElement('li');
      li.id = list.id + '-' + i;
      li.setAttribute('role', 'option');
      const id = document.createElement('span');
      id.className = 'muted';
      id.textContent = ' (' + a.id + ')';
      li.append(a.name, id);
      // Before the click takes the focus out of the text.
      li.addEventListener('pointerdown', (e) => e.preventDefault());
      li.addEventListener('click', () => pick(a));
      return li;
    }));
    list.hidden = false;
    highlight(0);
  };

  box.addEventListener('input', () => { suggest(); sync(); });
  box.addEventListener('click', suggest);
  box.addEventListener('blur', close);
  box.addEventListener('keyup', (e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) suggest(); });
  box.addEventListener('keydown', (e) => {
    if (list.hidden || e.isComposing) return;
    if (e.key === 'ArrowDown') highlight((active + 1) % shown.length);
    else if (e.key === 'ArrowUp') highlight((active + shown.length - 1) % shown.length);
    else if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) pick(shown[active]);
    else if (e.key === 'Escape') close();
    else return;
    e.preventDefault();
  });
  form.addEventListener('change', sync);
  // The browser may fill the text in again after going back.
  window.addEventListener('pageshow', sync);
  sync();
}
`;
