/**
 * Charts for the statistics page: plain SVG, no scripts and no style attributes. Horizontal positions are
 * percentages and there is no viewBox, so a chart fits any width while its text keeps its size.
 */
import { html, type Html } from '../html.js';

/** A drawn agent, or the rest together. `slot` picks the colour: 1 to 6, or 0 for the rest. */
export interface Series {
  name: string;
  slot: number;
}
export interface Column {
  /** For the axis. */
  label: string;
  /** For the hover text. */
  title: string;
  /** One value per series, bottom first. */
  values: number[];
}

/* The colours keep neighbours apart for colour-blind readers in this order; checked on --card in light and dark. */
export const CHART_CSS = `
:root { --stats-0: #7a828c; --stats-1: #257de0; --stats-2: #f47230; --stats-3: #00b894; --stats-4: #f2a600; --stats-5: #ee7fac; --stats-6: #008a17; --stats-one: #6a4ce2; }
@media (prefers-color-scheme: dark) { :root { --stats-0: #858d97; --stats-1: #338ced; --stats-2: #e76624; --stats-3: #00a888; --stats-4: #d28e05; --stats-5: #e24d8b; --stats-6: #0aac23; --stats-one: #9887ef; } }
${[0, 1, 2, 3, 4, 5, 6].map((n) => `.stats-c${n} { fill: var(--stats-${n}); }`).join(' ')} .stats-one { fill: var(--stats-one); }
.stats-chart { display: flex; }
.stats-axis { flex: none; } .stats-plot { flex: 1; min-width: 0; overflow: visible; }
.stats-chart text, .stats-scale text { fill: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.stats-grid { stroke: var(--line); stroke-width: 1; shape-rendering: crispEdges; }
.stats-bar { x: calc(50% - min(40%, 12px)); width: min(80%, 24px); }
.stats-hit { fill: transparent; } .stats-hover:hover .stats-hit { fill: var(--line); }
.stats-legend { list-style: none; display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; margin: 0 0 0.75rem; padding: 0; font-size: 0.9rem; }
.stats-legend li { overflow-wrap: anywhere; } .stats-legend svg { margin-right: 0.4rem; vertical-align: -1px; }
.stats-rows { list-style: none; margin: 0; padding: 0; }
.stats-rows li, .stats-scale { display: grid; grid-template-columns: 13rem 1fr 6.5rem; column-gap: 1rem; align-items: center; }
.stats-rows li > * { min-width: 0; } .stats-name { overflow-wrap: anywhere; line-height: 1.25; }
.stats-rows svg, .stats-scale svg { width: 100%; display: block; overflow: visible; }
.stats-scale svg { grid-column: 2; }
.stats-value { text-align: right; font-variant-numeric: tabular-nums; }
.stats-band { stroke: var(--stats-one); stroke-width: 6; stroke-opacity: 0.4; }
.stats-dot { fill: var(--stats-one); stroke: var(--card); stroke-width: 2; }
@media (max-width: 40rem) {
  .stats-rows li { grid-template-columns: 1fr auto; padding-top: 0.5rem; } .stats-rows svg { grid-column: 1 / -1; grid-row: 2; }
  .stats-scale { grid-template-columns: 1fr; } .stats-scale svg { grid-column: 1; }
}
`;

const PLOT_H = 180;
const TOP = 8;
const GAP = 2;

const pct = (v: number): string => `${Number((v * 100).toFixed(3))}%`;
const px = (v: number): number => Number(v.toFixed(2));

/** A round step that splits `max` into at most five, in whole units. */
export function tickStep(max: number, unit: number): number {
  const rough = max / unit / 5;
  const pow = 10 ** Math.floor(Math.log10(Math.max(rough, 1e-9)));
  const step = [1, 2, 5, 10].find((m) => m * pow >= rough)! * pow;
  return Math.max(step, 1) * unit;
}

export function swatch(cls: string): Html {
  return html`<svg width="12" height="12" aria-hidden="true"><rect class="${cls}" width="12" height="12" rx="3"/></svg>`;
}

/** Vertical bars over time, stacked by series. */
export function columnChart(p: {
  /** Read out instead of the drawing. */
  summary: string;
  columns: Column[];
  classes: string[];
  /** 1, or the size unit the axis counts in. */
  unit: number;
  format: (v: number) => string;
}): Html {
  const totals = p.columns.map((c) => c.values.reduce((a, b) => a + b, 0));
  const max = Math.max(...totals, 1);
  const step = tickStep(max, p.unit);
  const top = Math.ceil(max / step) * step;
  const y = (v: number): number => px(TOP + PLOT_H * (1 - v / top));
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const n = p.columns.length;
  // At most five labels, or four of the wider month names, so that they fit at 360 px.
  const labelEvery = Math.ceil(n / (p.columns.some((c) => c.label.length > 6) ? 4 : 5));
  const height = TOP + PLOT_H + 24;

  const bars = p.columns.map((c, i) => {
    const drawn = c.values.map((v, k) => ({ v, cls: p.classes[k]! })).filter((s) => s.v > 0);
    let below = 0;
    const marks = drawn.map((s, k) => {
      const y1 = y(below + s.v);
      const h = y(below) - y1;
      below += s.v;
      if (k < drawn.length - 1) {
        const gap = Math.min(GAP, h / 2);
        return html`<rect class="stats-bar ${s.cls}" x="10%" width="80%" y="${px(y1 + gap)}" height="${px(h - gap)}"/>`;
      }
      // Rounded at the end of the bar only: the inner svg cuts off the lower corners.
      return html`<svg y="${y1}" width="100%" height="${px(h)}"><rect class="stats-bar ${s.cls}" x="10%" width="80%" height="${px(h + 4)}" rx="4"/></svg>`;
    });
    return html`<svg class="stats-hover" x="${pct(i / n)}" width="${pct(1 / n)}" height="${TOP + PLOT_H}"><title>${c.title}</title><rect class="stats-hit" width="100%" height="100%"/>${marks}</svg>`;
  });

  return html`<div class="stats-chart">
<svg class="stats-axis" width="56" height="${height}" aria-hidden="true">${ticks.map((t) => html`<text x="48" y="${y(t) + 4}" text-anchor="end">${p.format(t)}</text>`)}</svg>
<svg class="stats-plot" height="${height}" role="img" aria-label="${p.summary}">${ticks.map((t) => html`<line class="stats-grid" x1="0" x2="100%" y1="${y(t)}" y2="${y(t)}"/>`)}
${bars}
${p.columns.map((c, i) => i % labelEvery === 0 && html`<text x="${pct((i + 0.5) / n)}" y="${height - 6}" text-anchor="middle">${c.label}</text>`)}</svg>
</div>`;
}

/** One horizontal bar per row, longest at the full width, with its value beside it. */
export function barRows(rows: Array<{ name: Html; title: string; value: number; text: string; cls: string }>): Html {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return html`<ul class="stats-rows">${rows.map((r) => {
    const w = r.value / max;
    return html`<li class="stats-hover"><span class="stats-name">${r.name}</span>
<svg height="28" aria-hidden="true"><title>${r.title}</title><rect class="stats-hit" width="100%" height="28"/><rect class="${r.cls}" y="6" width="${pct(w)}" height="16" rx="4"/><rect class="${r.cls}" y="6" width="${pct(w / 2)}" height="16"/></svg>
<span class="stats-value">${r.text}</span></li>`;
  })}</ul>`;
}

const SCALE: ReadonlyArray<readonly [number, string]> = [
  [1, '1 s'], [10, '10 s'], [60, '1 min'], [600, '10 min'], [3600, '1 h'], [21_600, '6 h'], [86_400, '1 day'],
  [604_800, '1 week'], [2_592_000, '30 days'], [31_536_000, '1 year'], [315_360_000, '10 years']
];

/**
 * Shortest, median and longest wait per row, on a logarithmic scale: answers take from seconds to days, and an
 * even scale would press all but the slowest against the edge.
 */
export function rangeRows(rows: Array<{ name: Html; title: string; min: number; median: number; max: number; text: string }>): Html {
  const least = Math.min(...rows.map((r) => r.min));
  const most = Math.max(...rows.map((r) => r.max));
  const from = Math.max(SCALE.findLastIndex(([s]) => s <= least), 0);
  const found = SCALE.findIndex(([s], i) => i > from && s >= most);
  const ticks = SCALE.slice(from, (found < 0 ? SCALE.length - 1 : found) + 1);
  const lo = Math.log(ticks[0]![0]);
  const hi = Math.log(ticks[ticks.length - 1]![0]);
  // Waits under a second sit on the left edge.
  const at = (s: number): number => Math.min(Math.max((Math.log(Math.max(s, 1)) - lo) / (hi - lo), 0), 1);
  const grid = (h: number): Html[] => ticks.map(([s]) => html`<line class="stats-grid" x1="${pct(at(s))}" x2="${pct(at(s))}" y1="0" y2="${h}"/>`);
  // From the right, so that the end of the scale always has its label.
  const labels: Array<readonly [number, string]> = [];
  for (const t of ticks.toReversed()) if (labels.length === 0 || at(labels.at(-1)![0]) - at(t[0]) >= 0.15) labels.push(t);

  return html`<ul class="stats-rows">${rows.map(
    (r) => html`<li class="stats-hover"><span class="stats-name">${r.name}</span>
<svg height="36" aria-hidden="true"><title>${r.title}</title><rect class="stats-hit" width="100%" height="36"/>${grid(36)}<line class="stats-band" x1="${pct(at(r.min))}" x2="${pct(at(r.max))}" y1="18" y2="18"/><circle class="stats-dot" cx="${pct(at(r.median))}" cy="18" r="7"/></svg>
<span class="stats-value">${r.text}</span></li>`
  )}</ul>
<div class="stats-scale" aria-hidden="true"><svg height="22">${labels.map(([s, text]) => html`<text x="${pct(at(s))}" y="16" text-anchor="${at(s) === 0 ? 'start' : at(s) === 1 ? 'end' : 'middle'}">${text}</text>`)}</svg></div>`;
}
