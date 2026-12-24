import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { langFor, limitLabel, notesIn, setLang, t } from './i18n'
import { eventCatalog } from './events'
import { shortcuts } from './shortcuts'
import { PT } from './pt'

// Every t('…') text in the files that import t, as the code spells it (only literals count: t(x) can't be checked).
const src = join(import.meta.dirname, '..')
const code = (readdirSync(src, { recursive: true }) as string[])
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$|\.d\.ts$/.test(f))
  .map((f) => readFileSync(join(src, f), 'utf8'))
  .filter((s) => /import \{[^}]*\bt\b[^}]*\} from '[^']*\/i18n'/.test(s))
const unescape = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c))
const texts = new Set(code.flatMap((s) => [...s.matchAll(/(?<![\w.$])t\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => unescape(m[2]))))
for (const [group, label] of Object.values(shortcuts)) { texts.add(group); texts.add(label) }
for (const { group, description } of Object.values(eventCatalog)) { texts.add(group); texts.add(description) }
const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join()

describe('i18n', () => {
  it('has Portuguese for every text the app shows, and none left over', () => {
    expect([...texts].filter((k) => !(k in PT))).toEqual([])
    expect(Object.keys(PT).filter((k) => !texts.has(k))).toEqual([])
  })
  it('keeps every {var} in the translation, and no ${} in the English', () => {
    expect(Object.entries(PT).filter(([en, pt]) => vars(en) !== vars(pt))).toEqual([])
    expect([...texts].filter((k) => k.includes('${'))).toEqual([])
  })
  it('follows the OS until a language is picked', () => {
    expect(langFor(undefined, 'pt-BR')).toBe('pt-BR')
    expect(langFor('system', 'pt-PT')).toBe('pt-BR')
    expect(langFor('system', 'en-GB')).toBe('en')
    expect(langFor('en', 'pt-BR')).toBe('en')
  })
  it("shows a release's notes in the app's language", () => {
    const body = '- Ports popover\n\n![Ports](x/assets/news/ports.gif)\n\n<details><summary>Português (Brasil)</summary>\n<!-- pt-BR -->\n\n- Popover de portas\n\n![Portas](x/assets/news/ports.gif)\n\n</details>\n'
    expect(notesIn(body, 'en')).toBe('- Ports popover\n\n![Ports](x/assets/news/ports.gif)')
    expect(notesIn(body, 'pt-BR')).toBe('- Popover de portas\n\n![Portas](x/assets/news/ports.gif)')
    expect(notesIn('- only English', 'pt-BR')).toBe('- only English') // releases from before
  })
  it('names usage limits', () => {
    expect(['five_hour', 'seven_day', 'gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'].map(limitLabel)).toEqual(['5h', 'week', 'gemini 5h', 'gemini week', 'claude/gpt 5h', 'claude/gpt week'])
  })
  it('fills vars, and falls back to English', () => {
    setLang('pt-BR')
    expect(t('No such text {n}', { n: 2 })).toBe('No such text 2')
    expect(t('No such text::button')).toBe('No such text')
    setLang('en')
  })
})
