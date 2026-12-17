#!/usr/bin/env node
/** Bundle the email relay into one ES module, apps/email-relay/dist/email-relay.js (uploaded by infra/cloudflare). */
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = join(pkgDir, 'dist', 'email-relay.js');
const result = await build({
  entryPoints: [join(pkgDir, 'src', 'index.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  conditions: ['workerd', 'worker'],
  mainFields: ['module', 'main'],
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning'
});
const out = Object.values(result.metafile.outputs)[0];
const imports = [...new Set((out?.imports ?? []).filter((i) => i.external).map((i) => i.path))];
console.log(`bundled ${relative(resolve(pkgDir, '..', '..'), outfile)} (${Math.round((out?.bytes ?? 0) / 1024)} KiB); runtime imports: ${imports.join(', ') || 'none'}`);
