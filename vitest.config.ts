import { readdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Tests import workspace packages from source, so nothing needs building first.
const alias: Record<string, string> = {};
for (const dir of ['packages', 'apps']) {
  for (const name of readdirSync(resolve(import.meta.dirname, dir))) {
    const entry = resolve(import.meta.dirname, dir, name, 'src', 'index.ts');
    if (existsSync(entry)) alias[`@moot/${name}`] = entry;
  }
}

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    pool: 'forks'
  }
});
