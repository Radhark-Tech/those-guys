// Films design/release-0.25-demo.html into the GIF What's new shows: node design/release-0.25-demo.mjs (needs Chrome and ffmpeg).
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const FPS = 12
const SECONDS = 24
const OUT = 'src/renderer/src/assets/news/split-meetings.gif'
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const dir = mkdtempSync(join(tmpdir(), 'tg-demo-'))
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=9445', `--user-data-dir=${dir}/profile`, '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' })
try {
  let targets
  for (let i = 0; i < 50 && !targets; i++) {
    await new Promise((r) => setTimeout(r, 200))
    targets = await fetch('http://127.0.0.1:9445/json/list').then((r) => r.json()).catch(() => null)
  }
  const ws = new WebSocket(targets.find((x) => x.type === 'page').webSocketDebuggerUrl)
  await new Promise((r) => ws.addEventListener('open', r))
  let id = 0
  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const n = ++id
    const on = (e) => {
      const m = JSON.parse(e.data)
      if (m.id !== n) return
      ws.removeEventListener('message', on)
      m.error ? rej(new Error(m.error.message)) : res(m.result)
    }
    ws.addEventListener('message', on)
    ws.send(JSON.stringify({ id: n, method, params }))
  })
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false })
  await cdp('Page.navigate', { url: pathToFileURL('design/release-0.25-demo.html').href })
  await new Promise((r) => setTimeout(r, 1500)) // styles and fonts
  for (let f = 0; f < FPS * SECONDS; f++) {
    await cdp('Runtime.evaluate', { expression: `render(${f / FPS})` })
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(dir, `${String(f).padStart(4, '0')}.png`), Buffer.from(data, 'base64'))
  }
  ws.close()
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(dir, '%04d.png'), '-vf',
    'scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', OUT], { stdio: 'inherit' })
  console.log(OUT)
} finally {
  chrome.kill()
  rmSync(dir, { recursive: true, force: true })
}
