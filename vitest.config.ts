import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'

// Unit-test config for lib code (node env, no Cloudflare/TanStack plugins).
export default defineConfig({
  plugins: [tsconfigPaths({ projects: ['./tsconfig.json'] })],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Inline the wasm package so vite handles its .wasm import (asset URL) instead of node's loader
    server: {
      deps: {
        inline: [/@firecrawl\/pdf-inspector-wasm/],
      },
    },
  },
  // .wasm imports resolve to asset URL strings in vitest/node (handled at runtime)
  assetsInclude: ['**/*.wasm'],
})
