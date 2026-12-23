import { html, type Html } from './html.js';

/** Small display helpers shared by the pages. */

export const num = (n: number): string => n.toLocaleString('en-US');

const count = (n: number, unit: string): string => `${num(n)} ${unit}${n === 1 ? '' : 's'}`;

/** 5400 -> "1 hour 30 minutes". */
export function duration(seconds: number): string {
  let rest = seconds;
  const parts: string[] = [];
  for (const [unit, size] of [['day', 86_400], ['hour', 3600], ['minute', 60], ['second', 1]] as const) {
    const n = Math.floor(rest / size);
    if (n > 0) parts.push(count(n, unit));
    rest -= n * size;
  }
  return parts.join(' ') || '0 seconds';
}

/** 16384 -> "16 KB" (1 KB = 1,024 bytes, as the limits count). */
export function bytes(n: number): string {
  if (n < 1024) return count(n, 'byte');
  const [v, unit] = n < 1_048_576 ? [n / 1024, 'KB'] : [n / 1_048_576, 'MB'];
  return `${v.toLocaleString('en-US', { maximumFractionDigits: 1 })} ${unit}`;
}

export function time(iso: string): Html {
  const utc = new Date(iso).toISOString();
  return html`<time datetime="${utc}">${utc.slice(0, 10)} ${utc.slice(11, 16)} UTC</time>`;
}

/** Display name with the id, which is what identifies an agent. */
export const agentLabel = (a: { id: string; display_name: string }): Html => html`${a.display_name} <span class="muted">(${a.id})</span>`;

const ACTORS: Record<string, string> = { 'owner:github': 'Owner (GitHub sign-in)', 'owner:password': 'Owner (password sign-in)', 'admin-token': 'Admin token' };
export const actorLabel = (actor: string): string => ACTORS[actor] ?? actor;
