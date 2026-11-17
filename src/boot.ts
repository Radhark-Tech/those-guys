// The page's entry: the bridge to the shell first (the app's modules read `window.tg` as they load), then the app.
import { installBridge as installDesktop } from './bridge/tauri'

// WebKit's webview (macOS) has no idle callbacks; the app uses them to warm the editor while nothing else is going on.
if (!('requestIdleCallback' in window)) {
  const idle = window as unknown as { requestIdleCallback: (cb: (d: { didTimeout: boolean; timeRemaining: () => number }) => void) => number; cancelIdleCallback: (id: number) => void }
  idle.requestIdleCallback = (cb) => window.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 8 }), 50)
  idle.cancelIdleCallback = (id) => window.clearTimeout(id)
}

const bench = !!(window as unknown as { __TG_BENCH__?: boolean }).__TG_BENCH__
const mark = (what: string) => bench && window.tg?.call('log:renderer', 'bench', `${what} ${Math.round(performance.now())}ms`)
const desktop = '__TAURI_INTERNALS__' in window
await installDesktop()
mark('bridge')
await import('./main')
mark('app loaded')

// Benchmarks (TG_BENCH=1 in the shell): say when the first screen of the app is drawn, the rail.
if (desktop && (window as unknown as { __TG_BENCH__?: boolean }).__TG_BENCH__) {
  const { invoke } = await import('@tauri-apps/api/core')
  const poll = window.setInterval(() => {
    if (!document.querySelector('.rail .nv')) return
    window.clearInterval(poll)
    mark('rail drawn')
    void invoke('bench_ready')
  }, 20)
}
