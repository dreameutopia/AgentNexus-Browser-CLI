import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

const root = import.meta.dirname;

export default defineConfig({
  resolve: {
    alias: {
      '@agentnexus/protocol': resolve(root, 'packages/protocol/src/index.ts'),
      '@agentnexus/bridge': resolve(root, 'packages/bridge/src/index.ts'),
      '@agentnexus/session': resolve(root, 'packages/session/src/index.ts'),
      '@agentnexus/mcp': resolve(root, 'packages/mcp/src/index.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
