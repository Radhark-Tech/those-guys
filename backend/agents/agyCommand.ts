import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isWin, which, wslOf } from '../platform'
import { shq } from '../../shared/os'

/** Resolve the native CLI even when it was installed after the app inherited PATH. */
export function agyBin(): string {
  const local = isWin
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    : join(homedir(), '.local', 'bin', 'agy')
  return existsSync(local) ? local : which('agy') ?? 'agy'
}

/** Installation and login happen in the same terminal, without requiring a fresh PATH. */
export function agyLoginCmd(cwd?: string): string {
  if (!isWin || wslOf(cwd)) {
    const bin = shq(wslOf(cwd) ? 'agy' : agyBin(), false)
    return `if command -v ${bin} >/dev/null 2>&1; then ${bin}; elif [ -x ~/.local/bin/agy ]; then ~/.local/bin/agy; else curl -fsSL https://antigravity.google/cli/install.sh | bash && ~/.local/bin/agy; fi`
  }
  const bin = shq(agyBin(), true)
  return `$agyCli = ${bin}; if (-not (Get-Command $agyCli -ErrorAction SilentlyContinue)) { irm https://antigravity.google/cli/install.ps1 | iex; $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') + ';' + $env:Path; $agyCli = Join-Path $env:LOCALAPPDATA 'agy\\bin\\agy.exe'; if (-not (Test-Path -LiteralPath $agyCli)) { $agyCli = 'agy' } }; & $agyCli`
}
