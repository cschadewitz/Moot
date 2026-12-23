/** Server-rendered HTML. Every interpolated value is escaped unless it is itself Html. */
export class Html {
  constructor(readonly text: string) {}
  toString(): string {
    return this.text;
  }
}

type Value = Html | string | number | boolean | null | undefined | readonly Value[];

export function esc(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

function render(v: Value): string {
  if (v === null || v === undefined || v === false || v === true) return '';
  if (v instanceof Html) return v.text;
  if (Array.isArray(v)) return v.map((x: Value) => render(x)).join('');
  return esc(String(v));
}

/**
 * html`<p>${text}</p>`: strings and numbers are escaped, Html is inserted as is, arrays are joined, and
 * null, undefined and booleans render nothing. Always quote attributes: html`<a href="${url}">`.
 */
export function html(parts: TemplateStringsArray, ...values: Value[]): Html {
  let out = parts[0]!;
  values.forEach((v, i) => {
    out += render(v) + parts[i + 1]!;
  });
  return new Html(out);
}
