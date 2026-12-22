#!/usr/bin/env node
/**
 * Bundle the Worker into one ES module, apps/worker/dist/worker.js (the file infra/cloudflare uploads).
 *
 * - Workspace packages are taken from their tsc output (run `npm run build` first; `npm run build -w @moot/worker`
 *   does both).
 * - Node built-ins stay external as `node:*` imports, served by workerd's nodejs_compat. CommonJS `require()` calls
 *   to built-ins (pg) become small ESM shims, because an ES module Worker has no `require`.
 * - The `workerd`/`worker` export conditions make pg load pg-cloudflare, which connects with `cloudflare:sockets`.
 * - `moot:migrations` is a virtual module holding packages/db/migrations/*.sql, sorted by name.
 *
 * Usage: node scripts/bundle.mjs [--minify]
 */
import { readdir, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = resolve(pkgDir, '..', '..');
const migrationsDir = join(repoDir, 'packages', 'db', 'migrations');
const outfile = join(pkgDir, 'dist', 'worker.js');
const builtins = new Set(builtinModules);

/** Same file-name rule as @moot/db's MIGRATION_FILE_PATTERN. */
const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;

const migrationsPlugin = {
  name: 'moot-migrations',
  setup(b) {
    b.onResolve({ filter: /^moot:migrations$/ }, () => ({ path: 'moot-migrations', namespace: 'moot-migrations' }));
    b.onLoad({ filter: /.*/, namespace: 'moot-migrations' }, async () => {
      const names = (await readdir(migrationsDir)).filter((f) => MIGRATION_FILE.test(f)).sort();
      if (names.length === 0) throw new Error(`no migrations found in ${migrationsDir}`);
      const list = [];
      for (const name of names) list.push({ name, sql: await readFile(join(migrationsDir, name), 'utf8') });
      return {
        contents: `export const migrations = ${JSON.stringify(list)};\n`,
        loader: 'js',
        watchFiles: names.map((n) => join(migrationsDir, n))
      };
    });
  }
};

const nodeBuiltinsPlugin = {
  name: 'node-builtins',
  setup(b) {
    b.onResolve({ filter: /^(node:)?[a-z_]+(\/[a-z_]+)?$/ }, (args) => {
      const bare = args.path.replace(/^node:/, '');
      if (!builtins.has(bare)) return undefined;
      const spec = `node:${bare}`;
      if (args.kind === 'require-call') return { path: spec, namespace: 'node-builtin-require' };
      return { path: spec, external: true };
    });
    // require('events') -> module.exports = the default export of node:events (what Node's require returns).
    b.onLoad({ filter: /.*/, namespace: 'node-builtin-require' }, (args) => ({
      contents: `import mod from ${JSON.stringify(args.path)};\nmodule.exports = mod;\n`,
      loader: 'js',
      resolveDir: pkgDir
    }));
  }
};

const result = await build({
  entryPoints: [join(pkgDir, 'src', 'index.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  conditions: ['workerd', 'worker'],
  mainFields: ['module', 'main'],
  // pg-native is pg's optional native driver; it is only loaded when `pg.native` is read, which Moot never does.
  external: ['cloudflare:*', 'pg-native'],
  plugins: [migrationsPlugin, nodeBuiltinsPlugin],
  minify: process.argv.includes('--minify'),
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning'
});

const out = result.metafile.outputs[relative(process.cwd(), outfile)] ?? Object.values(result.metafile.outputs)[0];
const imports = [...new Set((out?.imports ?? []).filter((i) => i.external).map((i) => i.path))].sort();
console.log(`bundled ${relative(repoDir, outfile)} (${Math.round((out?.bytes ?? 0) / 1024)} KiB)`);
console.log(`runtime imports: ${imports.join(', ')}`);
