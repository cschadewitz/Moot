/**
 * Cloudflare Workers module entry for Moot. Bundled by scripts/bundle.mjs into dist/worker.js, which
 * infra/cloudflare uploads. `moot:migrations` is a virtual module the bundler fills with packages/db/migrations.
 */
import { migrations } from 'moot:migrations';
import { createWorker } from './worker.js';

export default createWorker({ migrations });
