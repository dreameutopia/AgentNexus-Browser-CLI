import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  clean: true,
  sourcemap: true,
  dts: false,
  splitting: false,
  shims: true,
  // 内部 workspace 包打进单文件，三方运行时依赖保持外部（由 dependencies 安装）
  noExternal: [/^@agentnexus\//],
  external: ['ws', 'commander', 'zod', '@modelcontextprotocol/sdk'],
  loader: { '.md': 'text' },
  banner: {
    js: '#!/usr/bin/env node',
  },
});
