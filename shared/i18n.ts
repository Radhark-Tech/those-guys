import { PT } from './pt'

/** The app's UI language. English is the source: every text is written in English and looked up in PT. */
export type Lang = 'en' | 'pt-BR'
export type LangPref = Lang | 'system'
export const LANGS: Record<Lang, string> = { en: 'English', 'pt-BR': 'Português (Brasil)' }

// The renderer knows it before any module runs (the preload asks main); main sets it once the app is ready.
let lang: Lang = (globalThis as { tg?: { lang?: Lang } }).tg?.lang ?? 'en'
export const getLang = () => lang
export const setLang = (l: Lang) => void (lang = l)
/** The language for a pref: `system` (or unset) follows the OS's first preferred language. */
export const langFor = (pref: LangPref | undefined, system: string): Lang => (pref && pref !== 'system' ? pref : /^pt/i.test(system) ? 'pt-BR' : 'en')

/**
 * `en` in the app's language, `{name}` filled from vars. Text without a translation stays English.
 * `Done::button`: the same English that needs another translation there; the `::` part never shows.
 */
export function t(en: string, vars?: Record<string, string | number>): string {
  const s = (lang === 'pt-BR' && PT[en]) || en.replace(/::\w+$/, '')
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s
}

/** The locale dates are written in: the app's language, or the OS's own format when that already is English. */
export const dateLocale = () => (lang === 'pt-BR' ? 'pt-BR' : /^pt/i.test(Intl.DateTimeFormat().resolvedOptions().locale) ? 'en-US' : undefined)
