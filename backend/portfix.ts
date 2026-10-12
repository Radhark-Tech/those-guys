// Reading "port already in use" from a shell's output, and the same command moved to another port.
// The move is launch-time only (a flag, PORT=, a temp compose override): project files are never written.

/** Port a line of output says is taken, -1 when it says so without naming one, null when it's something else. */
export function conflictPort(line: string): number | null {
  // servers that pick the next port on their own (Vite, Next): nothing to fix
  if (/trying (another|\d+)|instead|using port/i.test(line)) return null
  const m =
    line.match(/EADDRINUSE\b.*?:(\d{2,5})\b/) ??
    line.match(/\bport (\d{2,5}) (?:is|was) (?:already )?in use/i) ??
    line.match(/address already in use.*?:(\d{2,5})\b/i) ??
    line.match(/:(\d{2,5})\)?:? (?:bind: )?address already in use/i) ??
    line.match(/bind\(\d\) for "[^"]*" port (\d{2,5})/) ?? // puma
    line.match(/Bind for [\w.:[\]]*?:(\d{2,5}) failed: port is already allocated/) ?? // docker
    line.match(/\(\s*'[^']*',\s*(\d{2,5})\s*\): address already in use/) // uvicorn
  if (m) return Number(m[1])
  return /address already in use|EADDRINUSE|port is already in use|that port is already in use/i.test(line) ? -1 : null
}

/** A port written in a command line: `--port 8080`, `-p 8080`, `:8080`, `runserver 8080`, `PORT=8080`. */
export function portIn(cmd: string): number | null {
  const m = cmd.match(/(?:--port[= ]|--publish[= ]|-p[= ]?|PORT=|runserver (?:[\w.]+:)?|http\.server |[\w\]]:)(\d{2,5})(?![\d.])/)
  if (m) return Number(m[1])
  if (/\brunserver\b/.test(cmd) || /\bhttp\.server\b/.test(cmd)) return 8000
  return null
}

const SH = (s: string) => /[;&|<>`$(]/.test(s) // runs more than one program: a flag at the end lands on the wrong one

/** The flag a dev server takes for its port, from the tool its command line names. */
function flagFor(text: string, to: number): string | null {
  if (/\bnext\b(?! ?lint| ?build)/.test(text) || /\bgatsby\b/.test(text) || /\bstorybook\b/.test(text) || /\bhugo server\b/.test(text) || /\brails (s|server)\b/.test(text)) return `-p ${to}`
  if (/\bvite\b(?! build)/.test(text) || /\bastro dev\b/.test(text) || /\bastro\b$/.test(text) || /\bsvelte-kit dev\b/.test(text)) return `--port ${to} --strictPort`
  if (/\b(nuxi?|ng serve|vue-cli-service serve|webpack(-dev-server| serve)|remix|react-router dev|flask run|uvicorn|jekyll serve|parcel|http-server|wrangler dev|vitepress dev|docusaurus start)/.test(text)) return `--port ${to}`
  if (/\bphp artisan serve\b/.test(text)) return `--port=${to}`
  if (/\b(manage\.py )?runserver\b/.test(text) || /\bhttp\.server\b/.test(text)) return String(to) // positional
  return null
}

/**
 * The command that failed, moved from port `from` to `to`; null when it can't be moved from outside.
 * `scripts` is the project's package.json scripts, for `pnpm dev` and friends.
 */
export function withPort(cmd: string, from: number, to: number, scripts: Record<string, string> = {}): string | null {
  cmd = cmd.trim()
  if (!cmd) return null
  // docker: only the host side of a mapping moves
  if (/\b(docker|podman)( container)? run\b/.test(cmd)) {
    const re = new RegExp(`((?:-p|--publish)(?:=|\\s+)['"]?(?:[\\d.]+:)?)${from}:`)
    return re.test(cmd) ? cmd.replace(re, `$1${to}:`) : null
  }
  if (/\bdocker(-| )compose\b/.test(cmd)) return null // a compose file's ports move through composeOverride
  // the port is in the command already: swap the number everywhere it stands alone
  const lit = new RegExp(`(?<![\\d.])${from}(?![\\d.])`, 'g')
  const has = (s: string) => s.search(lit) >= 0 // search ignores the g flag's lastIndex; test wouldn't
  if (has(cmd)) return cmd.replace(lit, String(to))
  if (/^make\b/.test(cmd)) return `${cmd} PORT=${to}`
  const pm = cmd.match(/^(pnpm|npm|yarn|bun)(?:\s+run)?\s+([\w:.-]+)(.*)$/)
  if (pm) {
    const [, tool, name, rest] = pm
    const body = scripts[name]
    if (body === undefined) return `PORT=${to} ${cmd}`
    // the script names the port itself: run its program straight, with the number swapped
    if (has(body)) {
      if (SH(body)) return null
      const exec = { pnpm: 'pnpm exec', npm: 'npx --no-install', yarn: 'yarn', bun: 'bunx' }[tool]
      return `${exec} ${body.replace(lit, String(to))}${rest}`
    }
    const flag = SH(body) || /\b(concurrently|run-p|npm-run-all|turbo|nx)\b/.test(body) ? null : flagFor(body, to)
    if (!flag) return `PORT=${to} ${cmd}`
    return `PORT=${to} ${cmd}${tool === 'npm' && !/\s--(\s|$)/.test(rest) ? ' --' : ''} ${flag}`
  }
  const flag = SH(cmd) ? null : flagFor(cmd, to)
  return flag ? `PORT=${to} ${cmd} ${flag}` : `PORT=${to} ${cmd}`
}

/**
 * A compose override moving host port `from` to `to`: the service's whole port list with that one swapped
 * (`!override` replaces the list instead of adding to it; Compose 2.24+). null when no service maps `from`.
 */
export function composeOverride(yaml: string, from: number, to: number): string | null {
  const lines = yaml.split(/\r?\n/)
  const ind = (l: string) => l.match(/^ */)![0].length
  const at = lines.findIndex((l) => /^services:\s*$/.test(l))
  if (at < 0) return null
  let svc = '', svcInd = -1, portsInd = -1
  const ports: Record<string, string[]> = {}
  for (const l of lines.slice(at + 1)) {
    if (!l.trim() || /^\s*#/.test(l)) continue
    const i = ind(l)
    if (i === 0) break // the next top-level key
    if (svcInd < 0) svcInd = i
    if (i === svcInd) {
      svc = l.trim().replace(/:\s*$/, '')
      portsInd = -1
    } else if (/^\s*ports:\s*$/.test(l)) portsInd = i
    else if (portsInd >= 0 && i > portsInd && /^\s*-/.test(l)) (ports[svc] ??= []).push(l.trim().replace(/^-\s*/, '').replace(/^['"]|['"]$/g, ''))
    else if (portsInd >= 0 && i <= portsInd) portsInd = -1
  }
  const host = new RegExp(`^((?:[\\d.]+:)?)${from}:`)
  const hit = Object.entries(ports).find(([, list]) => list.some((p) => host.test(p)))
  if (!hit) return null
  const [name, list] = hit
  return `services:\n  ${name}:\n    ports: !override\n${list.map((p) => `      - "${p.replace(host, `$1${to}:`)}"`).join('\n')}\n`
}
