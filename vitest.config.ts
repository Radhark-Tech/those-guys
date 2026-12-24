import { defineConfig } from 'vitest/config'

export default defineConfig({ test: { include: ['{src,backend,shared,sidecar,scripts}/**/*.test.{ts,tsx}'] } })
