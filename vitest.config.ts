import { defineConfig } from 'vitest/config'

// Unit-test config for lib code (node env, no Cloudflare/TanStack plugins).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
