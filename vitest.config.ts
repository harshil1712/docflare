import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

// Unit-test config for lib code (node env, no Cloudflare/TanStack plugins).
export default defineConfig({
  resolve: {
    alias: {
      // Vite 8 compiles static .wasm imports to WASM-ESM instances (needs its
      // glue JS, which wasm-bindgen packages don't ship) — substitute the file
      // path so pdf-extract can read the bytes itself.
      '@firecrawl/pdf-inspector-wasm/pdf_inspector_wasm_bg.wasm': fileURLToPath(
        new URL('./src/lib/wasm-node-shim.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
