import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { desktop } from '../sidecar/host'
import type { Skill } from '../shared/types'
import { getAccount } from './accounts'
import { codexHome } from './agents/models'
import { t } from '../shared/i18n'

/** Each account keeps its skills in its own config home: <home>/skills/<name>/SKILL.md. */
function dirOf(accountId: string, name?: string): string {
  const a = getAccount(accountId)
  if (!a) throw new Error(t('No such account'))
  const home = { claude: a.configDir ?? join(homedir(), '.claude'), codex: codexHome(a), opencode: join(homedir(), '.config', 'opencode'), antigravity: join(homedir(), '.agents') }[a.provider]
  if (name != null && (!/^[\w.-]+$/.test(name) || name.startsWith('.'))) throw new Error(t('Bad skill name'))
  return name == null ? join(home, 'skills') : join(home, 'skills', name)
}

export function listSkills(accountId: string): Skill[] {
  const root = dirOf(accountId)
  let names: string[] = []
  try {
    names = readdirSync(root).filter((n) => existsSync(join(root, n, 'SKILL.md')))
  } catch {}
  return names.map((name) => ({ name, description: descriptionOf(readFileSync(join(root, name, 'SKILL.md'), 'utf8')) }))
}

/** The frontmatter's description on one line, also when it's a YAML block (`description: >`) or wraps onto indented lines. */
export function descriptionOf(md: string): string {
  const fm = md.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
  const m = fm.match(/^description:[ \t]*(.*)((?:\n(?:[ \t]+.*)?)*)/m)
  if (!m) return ''
  const first = /^[>|][+-]?\d*$/.test(m[1].trim()) ? '' : m[1]
  return [first, ...m[2].split('\n')].map((l) => l.trim()).filter(Boolean).join(' ').replace(/^["']|["']$/g, '')
}

export const readSkill = (accountId: string, name: string) => readFileSync(join(dirOf(accountId, name), 'SKILL.md'), 'utf8')
export const writeSkill = (accountId: string, name: string, text: string) => writeFileSync(join(dirOf(accountId, name), 'SKILL.md'), text)
/** To the system trash, not rm: a deleted skill can still be dug back out. */
export const trashSkill = (accountId: string, name: string) => desktop.trash(dirOf(accountId, name))
