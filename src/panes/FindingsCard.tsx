import { openInCode, send } from '../state/actions'
import { get } from '../state/store'
import { t } from '../../shared/i18n'

type Finding = { file: string; line?: number; summary: string; short_summary?: string; failure_scenario?: string; verdict?: 'CONFIRMED' | 'PLAUSIBLE'; outcome?: 'fixed' | 'skipped' | 'no_change_needed' }

/**
 * A code review's findings (Claude's ReportFindings call) as a card: each with how sure it is or what became of it,
 * what goes wrong, and where, a click from the file. Apply fixes asks the chat to fix what's still open; `stale`: a
 * later card has the same review's outcomes, so this one offers nothing.
 */
export function FindingsCard({ pid, chatId, root, input, busy, stale }: { pid: string; chatId: string; root?: string; input: unknown; busy: boolean; stale: boolean }) {
  const o = (input ?? {}) as { findings?: Finding[]; level?: string }
  const fs = Array.isArray(o.findings) ? o.findings.filter((f) => f && typeof f.file === 'string' && typeof f.summary === 'string') : []
  const fixed = fs.filter((f) => f.outcome === 'fixed').length
  const open = (f: Finding) => {
    const base = root ?? get().projects.find((p) => p.id === pid)?.path ?? ''
    void openInCode(pid, /^([a-z]:)?[\\/]/i.test(f.file) ? f.file : `${base}/${f.file.replace(/^\.\//, '')}`, f.line)
  }
  const tag = (f: Finding) => f.outcome === 'fixed' ? t('Fixed') : f.outcome === 'skipped' ? t('Skipped') : f.outcome ? t('No change needed') : f.verdict === 'CONFIRMED' ? t('Confirmed') : f.verdict === 'PLAUSIBLE' ? t('Plausible') : ''
  return (
    <div className="bgc fnd">
      <div className="bgh">
        <b>{t('Code review')}</b>
        <span className="bgt">{[o.level && t('{level} effort', { level: o.level }), !fs.length ? t('no findings') : fs.length === 1 ? t('1 finding') : t('{n} findings', { n: fs.length }), fixed && t('{n} fixed', { n: fixed })].filter(Boolean).join(', ')}</span>
        {!stale && fs.some((f) => !f.outcome) && <button className="btn" disabled={busy} onClick={() => send(chatId, t('Apply the fixes for the findings above.'))}>{t('Apply fixes')}</button>}
      </div>
      {fs.map((f, i) => (
        <div key={i} className="fnr">
          <div>{tag(f) && <span className={`fnt${f.outcome ? ' done' : f.verdict === 'CONFIRMED' ? ' sure' : ''}`}>{tag(f)}</span>}{f.short_summary || f.summary}</div>
          {f.short_summary && <p>{f.summary}</p>}
          {f.failure_scenario && <p>{f.failure_scenario}</p>}
          <button className="fnf" title={t('Open in Code')} onClick={() => open(f)}>{f.file}{f.line ? `:${f.line}` : ''}</button>
        </div>
      ))}
    </div>
  )
}
