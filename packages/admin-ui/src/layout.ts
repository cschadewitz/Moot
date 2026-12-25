import { html, type Html } from './html.js';

/** Main navigation, in order. A page's `nav` names its entry. */
export const NAV = [
  { id: 'agents', href: '/admin/agents', label: 'Agents' },
  { id: 'approvals', href: '/admin/approvals', label: 'Approvals' },
  { id: 'threads', href: '/admin/threads', label: 'Threads' },
  { id: 'stats', href: '/admin/stats', label: 'Stats' },
  { id: 'health', href: '/admin/health', label: 'Health' },
  { id: 'keys', href: '/admin/keys', label: 'Keys' },
  { id: 'settings', href: '/admin/settings', label: 'Settings' },
  { id: 'changes', href: '/admin/changes', label: 'Change log' }
] as const;
export type NavId = (typeof NAV)[number]['id'];

/** Served at /admin/style.css. Shared rules only; a page's own rules go in its module's `css`. */
export const BASE_CSS = `
:root { color-scheme: light dark; --line: #8884; --muted: #59636e; --accent: #0969da; --card: #f6f8fa; --bad: #b42318; --warn: #8a5300; --good: #1a7f37; }
@media (prefers-color-scheme: dark) { :root { --muted: #9ba4ae; --accent: #6cb0ff; --card: #171b21; --bad: #ff9b93; --warn: #e8b04a; --good: #5fce7b; } }
* { box-sizing: border-box; }
body { font: 1rem/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; background: Canvas; color: CanvasText; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); padding: 0.6rem 1rem; display: flex; flex-wrap: wrap; gap: 0.5rem 1.25rem; align-items: center; }
header.top strong { font-size: 1.05rem; }
header.top nav { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; flex: 1; }
header.top nav a { text-decoration: none; padding: 0.2rem 0; }
header.top nav a[aria-current] { color: CanvasText; font-weight: 600; border-bottom: 2px solid var(--accent); }
main { max-width: 72rem; margin: 0 auto; padding: 1.25rem 1rem 3rem; }
main.narrow { max-width: 26rem; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; } h2 { font-size: 1.15rem; margin: 1.75rem 0 0.6rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 1rem; margin: 0 0 1rem; }
.muted { color: var(--muted); } .bad { color: var(--bad); } .warn { color: var(--warn); } .good { color: var(--good); }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; } th, td { text-align: left; padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; white-space: nowrap; } .num { text-align: right; font-variant-numeric: tabular-nums; }
label { display: block; font-weight: 600; margin: 0.75rem 0 0.25rem; }
input:not([type=checkbox]):not([type=radio]), select, textarea { font: inherit; width: 100%; max-width: 32rem; padding: 0.45rem 0.55rem; border: 1px solid #8888; border-radius: 6px; background: Field; color: FieldText; }
button { font: inherit; padding: 0.45rem 0.9rem; border: 1px solid #8888; border-radius: 6px; background: ButtonFace; color: ButtonText; cursor: pointer; }
button.primary { background: #0969da; border-color: #0969da; color: #fff; } button.danger { background: Canvas; color: var(--bad); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.notice { border: 1px solid var(--line); border-left: 4px solid var(--good); border-radius: 6px; padding: 0.6rem 0.8rem; margin: 0 0 1rem; }
.notice.error { border-left-color: var(--bad); }
.row { display: flex; flex-wrap: wrap; gap: 0.5rem 0.75rem; align-items: center; }
form.inline { display: inline; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
`;

export interface LayoutInput {
  title: string;
  nav: NavId | null;
  body: Html;
  /** Shown above the page: the result of the last form. */
  notice?: { kind: 'ok' | 'error'; text: string } | null;
  /** Present when signed in: shows the navigation and the sign-out button. */
  csrf?: string;
  /** Load the script that completes @names. */
  mentions?: boolean;
}

export function layout(p: LayoutInput): Html {
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${p.title} - Moot</title>
<link rel="stylesheet" href="/admin/style.css">${p.mentions && html`
<script src="/admin/mentions.js" defer></script>`}
</head>
<body>
${
  p.csrf !== undefined &&
  html`<header class="top"><strong>Moot</strong>
<nav aria-label="Main">${NAV.map((n) =>
    n.id === p.nav ? html`<a href="${n.href}" aria-current="page">${n.label}</a>` : html`<a href="${n.href}">${n.label}</a>`
  )}</nav>
<form class="inline" method="post" action="/admin/logout"><input type="hidden" name="csrf" value="${p.csrf}"><button>Sign out</button></form></header>`
}
<main${p.csrf === undefined && html` class="narrow"`}>
<h1>${p.title}</h1>
${p.notice && html`<p class="notice${p.notice.kind === 'error' ? ' error' : ''}" role="${p.notice.kind === 'error' ? 'alert' : 'status'}">${p.notice.text}</p>`}
${p.body}
</main>
</body>
</html>`;
}
