import { agyBin } from './agyCommand'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import type { RunOptions } from './claude'
import type { Account, BlockedAction, ModelInfo } from '../../shared/types'
import { AGY_HOME, CLAUDE, contextWindowOf, defaultModelOf } from './models'
import { killTree, slash } from '../platform'
import { load, replaceFile, save } from '../store'
import { t } from '../../shared/i18n'

/** `agy models`' stdout ("Fetching…" goes to stderr). */
function agyOut(args: string[]): Promise<string> {
  const child = spawn(agyBin(), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
  const timer = setTimeout(() => killTree(child), 30_000)
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').at(-1) || `agy ${args[0]} exited ${code}`))
    })
  })
}

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const LEVEL = /-(low|medium|high|xhigh|max)$/
/** `agy models`: one `id\tName` line per model and level, grouped into one model per base with its levels as efforts. */
export function parseModels(out: string): ModelInfo[] {
  const by = new Map<string, ModelInfo>()
  for (const line of out.split('\n')) {
    const [id, name] = line.trim().split('\t')
    if (!name) continue
    const base = id.replace(LEVEL, '')
    // ponytail: agy reports no context window; Claude's from our list, 1M for Gemini, 200k otherwise
    const ctx = CLAUDE.find((c) => c.id === base)?.contextWindow ?? (base.startsWith('gemini') ? 1_000_000 : 200_000)
    const label = name.replace(/\s*\([^)]*\)$/, '')
    const m = by.get(base) ?? { id: base, label, description: `${label}, ${ctx >= 1e6 ? `${ctx / 1e6}M` : `${ctx / 1e3}k`} context.`, efforts: [], contextWindow: ctx }
    const level = id.match(LEVEL)?.[1]
    if (level) m.efforts.push(level)
    by.set(base, m)
  }
  for (const m of by.values()) m.efforts.sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b)) // agy lists high to low
  return [...by.values()]
}

/** The models the signed-in Antigravity offers; it takes both a base (with --effort) and a full id. */
export async function agyModelList(_a: Account): Promise<{ models: ModelInfo[]; default: string; known: string[] }> {
  const out = await agyOut(['models'])
  const models = parseModels(out)
  if (!models.length) throw new Error(t('agy listed no models (signed in?)'))
  return { models, default: models[0].id, known: [...models.map((m) => m.id), ...out.split('\n').map((l) => l.split('\t')[0].trim()).filter(Boolean)] }
}

const TOOL: Record<string, string> = { run_command: 'Bash', write_to_file: 'Edit', replace_file_content: 'Edit', multi_replace_file_content: 'Edit', sed_file: 'Edit', view_file: 'Read', grep_search: 'Grep', read_url_content: 'WebFetch' }
/** The permission each tool needs, as `result.denied_actions` and settings.json's allow rules name it. */
const ACTION: Record<string, string> = { run_command: 'command', view_file: 'read_file', write_to_file: 'write_file', replace_file_content: 'write_file', multi_replace_file_content: 'write_file', sed_file: 'write_file', read_url_content: 'read_url' }
const targetOf = (p: any = {}): string => String(p.CommandLine ?? p.AbsolutePath ?? p.TargetFile ?? p.Query ?? p.Url ?? '')
/** agy matches file rules on the realpath (/var is /private/var on macOS); a file not written yet by its folder's. */
const real = (f: string) => {
  if (!f) return ''
  try { return realpathSync(f) } catch {}
  try { return join(realpathSync(dirname(f)), basename(f)) } catch { return f }
}
const hostOf = (u: string) => { try { return new URL(u).host } catch { return '' } }
/** The allow rule a tool needs: agy's own, when its error names it (`user denied permission for read_file(/private/…)`), else built the same way. */
function ruleOf(action: string | undefined, p: any = {}, error = ''): string {
  const said = error.match(/permission for (\w+\(.*\))$/m)?.[1]
  if (said || !action) return said ?? ''
  const target = action === 'command' ? String(p.CommandLine ?? '') : action === 'read_url' ? hostOf(String(p.Url ?? '')) : real(String(p.AbsolutePath ?? p.TargetFile ?? ''))
  return target ? `${action}(${target})` : ''
}

const always = new Set<string>() // rules approved permanently since start
const ADDED = 'agy-rules.json' // the one-time rules in agy's settings.json, so ones a crash left behind go at the next start

/**
 * Adds or drops an allow rule in agy's settings.json, true when it did; agy rewrites the file on every run, so read it
 * each time. A `once` rule is noted, so one a crash left behind goes at the next start.
 */
// ponytail: one file for every chat; two chats approving the same rule at once may drop each other's one-time rule
function allowRule(rule: string, on: boolean, once = true): boolean {
  const added = load<string[]>(ADDED, []).filter((r) => r !== rule)
  if (on && !once) always.add(rule)
  else if (!on && always.has(rule)) return false // an 'always' took it over: a one-time cleanup keeps it
  const file = join(AGY_HOME, 'settings.json')
  let s: any = {}
  try { s = JSON.parse(readFileSync(file, 'utf8')) } catch (e: any) { if (e?.code !== 'ENOENT') return false } // never clobber a file we can't read
  const allow: string[] = (s.permissions ??= {}).allow ??= []
  if (on === allow.includes(rule)) {
    if (on && !once) save(ADDED, added) // already there: an 'always' clears its one-time note, anything else leaves the notes alone
    return false
  }
  const next = on ? [...allow, rule] : allow.filter((r) => r !== rule)
  if (next.length) s.permissions.allow = next
  else if (delete s.permissions.allow && !Object.keys(s.permissions).length) delete s.permissions // leave no trace in the user's own settings
  writeFileSync(file + '.tmp', JSON.stringify(s, null, 2) + '\n', { mode: 0o600 })
  replaceFile(file + '.tmp', file)
  save(ADDED, on && once ? [...added, rule] : added)
  return true
}
const noAuto = new Set<string>() // accounts already told they have no auto mode
const NO_AUTO = /--mode auto is (?:not available|unavailable)/
const NOAUTO_FILE = 'agy-noauto.json'
/** Whether Google left agy's auto mode off for this sign-in: a run told us, or agy's own logs say so. */
// ponytail: once seen it stays off; clear agy-noauto.json if Google turns it on for the account
let logsRead = false // agy's logs once per start: after that, our own runs notice it
export function autoOff(): boolean {
  if (load(NOAUTO_FILE, false)) return true
  if (logsRead) return false
  logsRead = true
  const dir = join(AGY_HOME, 'log')
  try {
    if (!readdirSync(dir).some((f) => NO_AUTO.test(readFileSync(join(dir, f), 'utf8')))) return false
  } catch {
    return false
  }
  save(NOAUTO_FILE, true)
  return true
}

/** At start: drops the one-time allow rules a crash left in agy's settings.json. */
export function agySweep() {
  const left = load<string[]>(ADDED, [])
  if (!left.length) return
  left.forEach((r) => allowRule(r, false))
  save(ADDED, [])
}

/**
 * agy has no system prompt: the chat's instructions go in the first message of a new conversation, after a leading
 * /command since agy only expands one at the very start.
 */
// ponytail: tagged as background so the model doesn't answer them, which it still may; a hidden --agent would be a real system prompt
export function firstPrompt(o: Pick<RunOptions, 'prompt' | 'instructions' | 'resume'>) {
  if (!o.instructions || o.resume) return o.prompt
  const ctx = `<app_context>\nBackground from the app, not a message from the user: follow it silently, never acknowledge, repeat or answer it. Reply only to the user's message.\n\n${o.instructions}\n</app_context>`
  return o.prompt.trimStart().startsWith('/') ? `${o.prompt}\n\n${ctx}` : `${ctx}\n\n${o.prompt}`
}

type Denied = { rule: string; tool: string; target: string; action: string }
type Ran = { rule: string; tool: string; target: string; id: string; looks: number } // looks: 2 agy's permission error, 1 DONE with no output

/**
 * One turn on `agy` headless (stream-json both ways: NDJSON events out, one user line per message in). A message sent
 * while it runs is another line, which agy queues and answers as its own turn. agy can't ask before a tool: what needs
 * approval is denied and ends the turn, so the user is asked afterwards, and on approval the conversation runs again with
 * that exact command, file or edit allowed in agy's settings.json.
 */
export async function runAntigravity(o: RunOptions): Promise<void> {
  // o.disallow only comes with mcp (an orchestrator), so it is moot here
  // agy's plan mode is only a hint to the model and deny rules would need its global settings.json, so nothing makes it read-only
  if (o.mode === 'review') return o.emit({ t: 'error', text: t("Antigravity can't do read-only work: it has no way to stop edits. Pick another agent.") })
  if (o.mcp) return o.emit({ t: 'error', text: t("Antigravity can't run a team's crew tools. Pick another agent for the orchestrator.") })
  let session = o.resume
  let ctx: number | undefined
  let send: ((text: string, images?: string[]) => boolean) | undefined
  o.onLive?.({ steer: async (text, images) => !!send?.(text, images) })
  const asks = !!o.askBlocked && o.mode !== 'dontAsk' // what's blocked is put to the user at the end
  const once: string[] = [] // rules allowed for this turn only
  const tried = new Set<string>()
  let skipAll = false
  let exited: Promise<unknown> = Promise.resolve()
  let prompt = firstPrompt(o)
  let images = o.images ?? []
  try {
    for (;;) {
      const denied = await run(prompt, images)
      if (!denied || o.signal.aborted) return
      // ponytail: with no rule to write, or one agy didn't honour, approving means every tool for the rerun, and the card says so; drop when rules always work
      const items: BlockedAction[] = denied.map((d) => ({ tool: d.tool, target: d.target, action: d.action, rule: tried.has(d.rule) ? '' : d.rule }))
      const a = asks ? await o.askBlocked!(items) : null
      if (o.signal.aborted) return
      if (!a || ('allow' in a && !a.allow.length)) return o.emit({ t: 'turn_end', ctx })
      images = []
      if ('instead' in a) {
        prompt = a.instead
        await exited // one agy at a time, as after an approval
        continue
      }
      await exited // agy rewrites settings.json as it exits: a rule written before could be lost
      const ok = items.filter((d) => a.allow.includes(d.rule || d.action))
      for (const d of ok) {
        if (!d.rule) skipAll = true
        else {
          tried.add(d.rule)
          // agy's allow list is global: 'always' keeps the rule for every project, chat and the user's own agy (the card says so)
          if (allowRule(d.rule, true, !a.always) && !a.always) once.push(d.rule)
        }
      }
      prompt = `The user approved ${ok.map((d) => d.target || d.action).join(', ')}. Do it now.` // the agent's prompt, in English like the others
    }
  } finally {
    send = undefined
    void exited.then(() => once.forEach((r) => allowRule(r, false))) // once agy is gone, so it can't write one back
  }

  /** One agy process: its turns until no message is left, then the denials to ask about, or null when the turn is over. */
  function run(text: string, imgs: string[]): Promise<Denied[] | null> {
    const flags = [
      ...(o.model && o.model !== 'default' ? ['--model', o.model] : []),
      ...(o.effort ? ['--effort', o.effort] : []),
      ...(session ? ['--conversation', session] : []),
      ...[...(o.dirs ?? []), ...new Set(imgs.map(dirname))].flatMap((d) => ['--add-dir', d]),
      ...(skipAll || o.mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : []),
      ...(o.mode === 'auto' ? ['--mode', 'auto'] : o.mode === 'acceptEdits' ? ['--mode', 'accept-edits'] : o.mode === 'plan' ? ['--mode', 'plan'] : []),
    ]
    const asked = session
    const workspace = [o.cwd, ...(o.dirs ?? []), ...imgs.map(dirname)]
    const child = spawn(agyBin(), [...flags, '--output-format', 'stream-json', '--input-format', 'stream-json'], { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    exited = new Promise((r) => (child.on('close', r), child.on('error', r)))
    let stderr = ''
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-4000)
      if (NO_AUTO.test(String(d)) && !noAuto.has(o.account.id)) {
        noAuto.add(o.account.id)
        save(NOAUTO_FILE, true)
        o.emit({ t: 'notice', text: t('This Antigravity account has no auto mode, so it runs in the default mode.') })
      }
    })
    child.stdin.on('error', () => {}) // a write after agy exited must not crash main

    let over = false
    let prompts = 0 // lines agy hasn't answered yet
    let reply = '' // the agent's text since its last tool call
    let last = '' // the whole reply, for plan mode
    let planFile = ''
    const started = new Set<number>()
    let ran: Record<string, Ran[]> = {} // this turn's tools, per permission they needed
    const denied = new Map<string, Denied>()
    const flush = () => {
      if (reply.trim()) o.emit({ t: 'text', text: reply.trim() })
      reply = ''
    }
    const write = (line: string, im: string[] = []) => {
      prompts++
      child.stdin.write(JSON.stringify({ event: 'user', message: { content: line + im.map((p) => ` @${p}`).join('') } }) + '\n')
      return true
    }
    // an image outside the workspace would be denied: false sends it as a new turn, which adds its folder
    send = (line, im = []) => !over && prompts > 0 && !o.signal.aborted && im.every((p) => workspace.some((d) => !relative(d, p).startsWith('..'))) && write(line, im)

    return new Promise((resolve) => {
      const finish = (v: Denied[] | null) => {
        if (over) return
        over = true
        child.stdin.end()
        setTimeout(() => child.exitCode == null && killTree(child), 3000).unref()
        resolve(v)
      }
      o.signal.addEventListener('abort', () => (killTree(child), finish(null))) // agy has no cancel; its .db keeps the finished steps

      const step = (s: any) => {
        if (s.step_type === 'agent_response') {
          if (s.text_delta) (reply += s.text_delta), (last += s.text_delta)
          if (s.usage?.input_tokens) ctx = Math.round((s.usage.input_tokens / contextWindowOf(o.account, o.model === 'default' ? defaultModelOf(o.account) : o.model)) * 100)
        } else if (s.step_type === 'tool') {
          const name = s.tool_name ?? s.tool_info?.name ?? 'tool'
          const target = targetOf(s.tool_info?.parameters)
          if (name === 'write_to_file' && slash(target).startsWith(slash(join(AGY_HOME, 'brain')) + '/') && target.endsWith('.md')) planFile = target
          if (!started.has(s.step_index)) {
            started.add(s.step_index)
            flush()
            o.emit({ t: 'tool_start', id: String(s.step_index), name: TOOL[name] ?? name, summary: target })
          }
          if (s.state === 'DONE' || s.state === 'ERROR') {
            const err = String(s.tool_info?.error?.message ?? '')
            const rule = ruleOf(ACTION[name], s.tool_info?.parameters, err)
            const action = rule.slice(0, rule.indexOf('(')) || ACTION[name]
            // a denied step says ERROR with agy's permission message, or DONE with no output
            const looks = /permission/.test(err) ? 2 : s.state === 'DONE' && !s.tool_info?.output ? 1 : 0
            if (action) (ran[action] ??= []).push({ rule, tool: TOOL[name] ?? name, target, id: String(s.step_index), looks })
            const out = String(s.tool_info?.output ?? err).trim()
            o.emit({ t: 'tool_result', id: String(s.step_index), ok: s.state === 'DONE', summary: out.split(/\r?\n/)[0].slice(0, 120) || s.state.toLowerCase() })
          }
        }
      }

      async function result(r: any) {
        if (r.status !== 'SUCCESS') {
          if (!o.signal.aborted) o.emit({ t: 'error', text: `Antigravity: ${r.error || r.status}` })
          if (prompts > 1 && !o.signal.aborted) o.emit({ t: 'notice', text: t('Antigravity stopped, so the messages sent after the failed one were not answered.') })
          return finish(null)
        }
        // the source of truth for denials: a denied command's step can still say DONE
        // one tool per denial: of that permission's not yet listed, the one that looks most denied, the latest on a tie
        for (const d of r.denied_actions ?? []) {
          const l = (ran[d.action] ?? []).filter((x) => !denied.has(x.id)).reduce<Ran | undefined>((b, x) => (!b || x.looks >= b.looks ? x : b), undefined)
          if (l?.looks) o.emit({ t: 'tool_result', id: l.id, ok: false, summary: asks ? t('needs your OK, listed below') : t('needs your OK'), blocked: true }) // over the "done" agy said
          denied.set(l?.id ?? d.action, { rule: l?.rule ?? '', action: d.action, tool: l?.tool ?? d.display_name ?? d.action, target: l?.target ?? '' })
        }
        ran = {}
        if (--prompts > 0 || over) return
        flush()
        if (o.signal.aborted) return finish(null)
        if (denied.size) return finish([...denied.values()])
        if (o.mode === 'plan') {
          let plan = last.trim()
          try { if (planFile) plan = readFileSync(planFile, 'utf8').trim() || plan } catch {}
          last = ''
          if (plan) {
            const a = await o.askPlan(plan)
            if (o.signal.aborted) return finish(null)
            if ('feedback' in a && a.feedback) return void write(a.feedback)
          }
        }
        o.emit({ t: 'turn_end', ctx })
        finish(null)
      }

      createInterface({ input: child.stdout }).on('line', (line) => {
        let msg: any
        try {
          msg = JSON.parse(line)
        } catch {
          return
        }
        if (msg.event === 'init' && msg.conversation_id) {
          if (asked && msg.conversation_id !== asked) o.emit({ t: 'notice', text: t('Antigravity lost the earlier conversation and started a new one.') })
          if (msg.conversation_id !== session) o.onSession((session = msg.conversation_id))
        } else if (msg.event === 'step_update') step(msg.step_update ?? {})
        else if (msg.event === 'result') result(msg.result ?? {})
      })

      child.on('error', (err) => {
        o.emit({ t: 'error', text: t('Could not start agy: {error}. Is it installed and on PATH?', { error: err.message }) })
        finish(null)
      })
      child.on('close', () => {
        if (!over && !o.signal.aborted) o.emit({ t: 'error', text: `${t('agy exited before the turn finished.')} ${stderr.split('\n').filter(Boolean).slice(-3).join(' ')}` })
        finish(null)
      })
      write(text, imgs)
    })
  }
}
