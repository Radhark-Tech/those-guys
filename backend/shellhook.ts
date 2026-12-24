// Shell integration for the app's shell panes: before each command, zsh and bash print it as OSC 633;E
// (VS Code's sequence; xterm ignores it), so the app knows what to rerun on another port. At each prompt they print
// their folder as OSC 633;P;Cwd=, so the pane header's branch chip follows a cd.
// The hook lives in the app's data folder and sources the user's own startup files: their config is never written.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

// Said with each command, so what a program prints (a server's log, a file) can't pass for something you typed.
export const SECRET = randomBytes(12).toString('hex')

// Each wrapper file sources the user's own (from the folder ZDOTDIR pointed to before), then points ZDOTDIR back
// here so zsh reads the next wrapper. .zshrc adds the hook and hands ZDOTDIR back for good: .zlogin and any
// subshell then use the user's files directly.
const zsource = (f: string) => `if [[ -f "\${TG_USER_ZDOTDIR:-$HOME}/${f}" && "\${TG_USER_ZDOTDIR:-$HOME}" != "$TG_ZDOTDIR" ]]; then
  ZDOTDIR="\${TG_USER_ZDOTDIR:-$HOME}"
  . "$ZDOTDIR/${f}"
  TG_USER_ZDOTDIR="$ZDOTDIR"
fi
ZDOTDIR="$TG_ZDOTDIR"
`
// /etc/zshrc set HISTFILE while ZDOTDIR was ours: point it back at the user's, so the pane shares Terminal's history.
const ZSHRC = `[[ "$HISTFILE" == "$TG_ZDOTDIR"/* ]] && HISTFILE="\${TG_USER_ZDOTDIR:-$HOME}/.zsh_history"
${zsource('.zshrc')}__tg_preexec() { builtin printf '\\e]633;E;${SECRET};%s\\a' "\${1//[[:cntrl:]]/ }"; }
__tg_precmd() { builtin printf '\\e]633;P;Cwd=%s\\a' "\${PWD//[[:cntrl:]]/ }"; }
autoload -Uz add-zsh-hook && add-zsh-hook preexec __tg_preexec && add-zsh-hook precmd __tg_precmd
ZDOTDIR="\${TG_USER_ZDOTDIR:-$HOME}"
`

// bash: a login shell can't take --rcfile, so the pane runs an interactive one with this file, which reads the
// same files a login shell would. The DEBUG trap fires per simple command; __tg_ready lets only the first one
// after a prompt through, and \`history 1\` is the whole line as typed.
const BASHRC = `[ -f /etc/profile ] && . /etc/profile
if [ -f ~/.bash_profile ]; then . ~/.bash_profile; elif [ -f ~/.bash_login ]; then . ~/.bash_login; elif [ -f ~/.profile ]; then . ~/.profile; fi
__tg_preexec() {
  [ "$__tg_ready" = 1 ] || return
  __tg_ready=0
  local c; c=$(HISTTIMEFORMAT= builtin history 1); c="\${c#*[0-9] }"; c="\${c#"\${c%%[! ]*}"}"
  builtin printf '\\e]633;E;${SECRET};%s\\a' "\${c//[[:cntrl:]]/ }"
}
trap '__tg_preexec' DEBUG
__tg_cwd() { builtin printf '\\e]633;P;Cwd=%s\\a' "\${PWD//[[:cntrl:]]/ }"; }
PROMPT_COMMAND="\${PROMPT_COMMAND:+$PROMPT_COMMAND;}__tg_cwd;__tg_ready=1" # the folder first: once ready, the DEBUG trap would take __tg_cwd for a typed command
`

/** Write the hook files into `dir` (rewritten every launch, so an app update's hook applies). */
export function writeHooks(dir: string) {
  const z = join(dir, 'zsh')
  mkdirSync(z, { recursive: true })
  writeFileSync(join(z, '.zshenv'), zsource('.zshenv'))
  writeFileSync(join(z, '.zprofile'), zsource('.zprofile'))
  writeFileSync(join(z, '.zshrc'), ZSHRC, { mode: 0o600 })
  writeFileSync(join(dir, 'bashrc'), BASHRC, { mode: 0o600 })
  return { zdotdir: z, bashrc: join(dir, 'bashrc') }
}

/**
 * The commands typed in a stretch of output, the folder its last prompt was in, and what to keep for the next one (a
 * sequence split across chunks).
 */
export function typedCommands(pend: string, data: string, secret = SECRET): { cmds: string[]; cwd?: string; pend: string } {
  const s = pend + data
  const cmds = [...s.matchAll(/\x1b\]633;E;(\w+);([^\x07]*)\x07/g)].filter((m) => m[1] === secret).map((m) => m[2])
  const cwd = [...s.matchAll(/\x1b\]633;P;Cwd=([^\x07]*)\x07/g)].at(-1)?.[1]
  const cut = s.lastIndexOf('\x1b]633;')
  return { cmds, ...(cwd && { cwd }), pend: cut >= 0 && !s.includes('\x07', cut) ? s.slice(cut, cut + 4096) : '' }
}
