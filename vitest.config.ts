import { defineConfig } from 'vitest/config'

// vite.config.ts is the renderer's (its root is src/renderer): the tests of main, shared and the renderer all run from here.
export default defineConfig({ test: { include: ['src/**/*.test.{ts,tsx}'] } })
