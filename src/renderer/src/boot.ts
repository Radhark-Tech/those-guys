// The page's entry: the bridge to the shell first (the app's modules read `window.tg` as they load), then the app.
import { installBridge } from './bridge/tauri'

// WebKit's webview (macOS) has no idle callbacks; the app uses them to warm the editor while nothing else is going on.
if (!('requestIdleCallback' in window)) {
  const idle = window as unknown as { requestIdleCallback: (cb: (d: { didTimeout: boolean; timeRemaining: () => number }) => void) => number; cancelIdleCallback: (id: number) => void }
  idle.requestIdleCallback = (cb) => window.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 8 }), 50)
  idle.cancelIdleCallback = (id) => window.clearTimeout(id)
}

await installBridge()
await import('./main')
