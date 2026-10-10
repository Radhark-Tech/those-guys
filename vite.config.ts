import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// VS Code's services are singletons spread across many packages. Pre-bundling them in dev splits them into
// duplicate copies (the editor then talks to the wrong model service), so dev serves them as plain ESM.
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const vscodePackages = Object.keys(pkg.dependencies).filter(
  (d) => d.startsWith('@codingame/') || ['monaco-editor', 'vscode', 'monaco-languageclient'].includes(d)
)

// The renderer only: the shell (src-tauri) and the sidecar (src/sidecar, built by scripts/build-sidecar.mjs) are not Vite's.
export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer', import.meta.url)),
  base: './',
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  // Tauri's dev window loads this address
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
  clearScreen: false,
  // VS Code's workers (editor, TextMate) are ES modules
  worker: { format: 'es' },
  build: {
    outDir: fileURLToPath(new URL('./dist-web', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      // @vscode/diff imports node:fs/promises only on a `process.versions.node` branch, which never runs in the renderer.
      onwarn(w, warn) {
        if (!(w.message.includes('node:fs/promises') && w.message.includes('@vscode/diff'))) warn(w)
      },
    },
  },
  optimizeDeps: {
    exclude: vscodePackages,
    // CommonJS pieces those packages use still need converting to ESM
    include: ['vscode-languageclient/browser', 'vscode-jsonrpc/browser', 'vscode-languageclient > vscode-languageserver-protocol/browser'],
  },
})
