import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { resolveTestDatabaseUrl } from './support/test-db.js';

const support = (file: string): string => fileURLToPath(new URL(`./support/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    // The module under test imports Vispho's internal packages by name; these resolve to the
    // stand-ins in support/, so src/ and tests/ stay byte-identical to the snapshot.
    alias: [
      { find: /^@vispho\/database\/test-db$/, replacement: support('test-db.ts') },
      { find: /^@vispho\/database$/, replacement: support('database.ts') },
      { find: /^@vispho\/core-config$/, replacement: support('core-config.ts') },
      { find: /^@vispho\/core-errors$/, replacement: support('core-errors/index.ts') },
      { find: /^@vispho\/core-logger$/, replacement: support('core-logger.ts') },
      { find: /^@vispho\/module-observability$/, replacement: support('observability.ts') },
      { find: /^@vispho\/test-utils$/, replacement: support('test-utils.ts') },
    ],
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ['./support/test-db.ts'],
    env: {
      DATABASE_URL: resolveTestDatabaseUrl(),
    },
    pool: 'forks',
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'html', 'json-summary'],
    },
  },
});
