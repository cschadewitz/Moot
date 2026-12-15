// Entry point for `node --test examples/demo/test/` (see package.json "main").
// Loads every *.test.mjs file in this directory into one test run.
import { readdirSync } from 'node:fs';

const dir = new URL('./', import.meta.url);
for (const name of readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort()) {
  await import(new URL(name, dir).href);
}
