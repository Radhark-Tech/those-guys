// Puts the command line tool (sidecar/cli.ts) on PATH: a small script that runs this sidecar with --cli, told where the
// app's socket and bundle are. Named tg, or thoseguys when tg already means something in the user's shell (terragrunt…).
import { execFileSync } from 'node:child_process'
import { accessSync, chmodSync, constants, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { app } from '../sidecar/host'
import { shq } from '../shared/os'
import { cliSocketPath } from './mcp'

const MARK = '# those guys command line'

export function cliScript(name: string): string {
  const run = app.packaged ? [process.execPath] : [process.execPath, join(import.meta.dirname, '../sidecar/main.ts')] // from source: bun on main.ts
  const bundle = /^(.*?\.app)\//.exec(process.execPath)?.[1] ?? '' // what `tg` opens when the app isn't running
  return `#!/bin/sh\n${MARK}, installed from its Settings\nTG_NAME=${name} TG_SOCK=${shq(cliSocketPath(), false)} TG_APP=${shq(bundle, false)} exec ${run.map((a) => shq(a, false)).join(' ')} --cli "$@"\n`
}

/** What name means in the user's shell (a path, or an alias or function), '' when nothing. */
function lookup(name: string): string {
  try {
    // after a \0: a profile may print first (ssh-agent's "Agent pid …")
    return execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', `printf '\\0'; command -v ${name}`], { encoding: 'utf8', timeout: 5000 }).split('\0').pop()!.trim()
  } catch {
    return ''
  }
}
const ours = (file: string) => {
  try {
    return readFileSync(file, 'utf8').includes(MARK)
  } catch {
    return false
  }
}
const writable = (dir: string) => {
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** The name the tool has (tg, or thoseguys when tg is something else), and where it is when installed. */
export function cliStatus(): { name: string; dir?: string } {
  const tg = lookup('tg')
  const name = !tg || ours(tg) ? 'tg' : 'thoseguys'
  const prev = name === 'tg' ? tg : lookup(name)
  return { name, dir: prev && ours(prev) ? dirname(prev) : undefined }
}

export function installCli(): { name: string; dir: string } {
  const { name, dir: prev } = cliStatus()
  const onPath = (process.env.PATH ?? '').split(delimiter)
  const dir = prev ?? ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin'), join(homedir(), 'bin')].find((d) => onPath.includes(d) && writable(d))
  if (dir) {
    writeFileSync(join(dir, name), cliScript(name))
    chmodSync(join(dir, name), 0o755)
    return { name, dir }
  }
  // nowhere writable on PATH: /usr/local/bin, which every Mac has on it, with the admin password
  const tmp = join(mkdtempSync(join(tmpdir(), 'tg-')), name)
  writeFileSync(tmp, cliScript(name))
  const sh = `mkdir -p /usr/local/bin && install -m 755 ${shq(tmp, false)} /usr/local/bin/${name}`
  execFileSync('osascript', ['-e', `do shell script ${JSON.stringify(sh)} with administrator privileges`])
  return { name, dir: '/usr/local/bin' }
}
