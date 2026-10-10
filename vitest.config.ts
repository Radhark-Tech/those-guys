import { defineConfig } from 'vitest/config'

export default defineConfig({ test: { include: ['{src,backend,shared,sidecar}/**/*.test.{ts,tsx}'] } })
