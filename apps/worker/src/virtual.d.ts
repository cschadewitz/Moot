/** Filled at bundle time by scripts/bundle.mjs from packages/db/migrations (sorted by name). */
declare module 'moot:migrations' {
  export const migrations: ReadonlyArray<{ name: string; sql: string }>;
}
