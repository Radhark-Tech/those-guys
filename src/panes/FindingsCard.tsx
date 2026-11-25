import { useState } from 'react'
import { call } from '../api'
import { openInCode, send, startFresh } from '../state/actions'
import { get } from '../state/store'
import { t } from '../../shared/i18n'

type Finding = { file: string; line?: number; summary: string; short_summary?: string; failure_scenario?: string; verdict?: 'CONFIRMED' | 'PLAUSIBLE'; outcome?: 'fixed' | 'skipped' | 'no_change_needed'; by?: string[] }

/**
 * A code review's findings (Claude's ReportFindings call) as a card: each with how sure it is or what became of it,
 * what goes wrong, and where, a click from the file. Apply fixes asks the chat to fix what's still open. One card per
 * review: `after`, the same review reported again with what became of each finding, changes this card's rows in place,
 * and a finding still open whose file was `edited` since reads as being fixed. `stale`: a later review has its own card.
 */
export function FindingsCard({ pid, chatId, root, input, after, edited = '', busy, stale }: { pid: string; chatId: string; root?: string; input: unknown; after?: unknown; edited?: string; busy: boolean; stale: boolean }) {
  const o = (input ?? {}) as { findings?: Finding[]; level?: string; reviewers?: string[]; round?: number; readOnly?: boolean } // reviewers, round: a review the app ran (/ship's Review again)
  const list = (x: unknown) => { const l = (x as { findings?: Finding[] } | undefined)?.findings; return Array.isArray(l) ? l.filter((f) => f && typeof f.file === 'string' && typeof f.summary === 'string') : [] }
  const then = list(after)
  const first = list(input)
  // the second report may reword, reorder or leave findings out: by place when it has them all, else by file and line
  const fs = first.map((f, i) => ({ ...f, outcome: f.outcome ?? (then.length === first.length ? then[i] : then.find((x) => x.file === f.file && x.line === f.line))?.outcome }))
  const fixing = (f: Finding) => busy && !stale && !f.outcome && edited.includes(f.file.replace(/^\.\//, ''))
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
        <span className="bgt">{[o.round && t('round {n}', { n: o.round }), o.reviewers?.length && o.reviewers.join(t(' and ')), o.level && t('{level} effort', { level: o.level }), !fs.length ? t('no findings') : fs.length === 1 ? t('1 finding') : t('{n} findings', { n: fs.length }), fixed && t('{n} fixed', { n: fixed })].filter(Boolean).join(', ')}</span>
        {!stale && !o.readOnly && fs.some((f) => !f.outcome) && <button className="btn" disabled={busy} onClick={() => send(chatId, t('Apply the fixes for the findings above.'))}>{t('Apply fixes')}</button>}
      </div>
      {fs.map((f, i) => (
        <div key={i} className={f.outcome ? 'fnr done' : 'fnr'}>
          <div>{fixing(f) ? <span className="fnt fixing"><i />{t('Fixing')}</span> : tag(f) && <span className={`fnt${f.outcome === 'fixed' ? ' done' : f.outcome ? '' : f.verdict === 'CONFIRMED' ? ' sure' : ''}`}>{tag(f)}</span>}{f.short_summary || f.summary}{f.by?.length && o.reviewers && o.reviewers.length > 1 ? <span className="fnby">{f.by.map((b) => <i key={b}>{b}</i>)}</span> : null}</div>
          {f.short_summary && <p>{f.summary}</p>}
          {f.failure_scenario && <p>{f.failure_scenario}</p>}
          <button className="fnf" title={t('Open in Code')} onClick={() => open(f)}>{f.file}{f.line ? `:${f.line}` : ''}</button>
        </div>
      ))}
    </div>
  )
}

/** Under the line that /ship's pull request merged: the work is shipped, so the next thing starts in a fresh chat that knows what this one left. */
export function ShippedCard({ chatId, shipped }: { chatId: string; shipped: { pr: number; url: string; base?: string } }) {
  const [home, setHome] = useState(false)
  return (
    <div className="bgc shpd">
      <div><b>{t('This work is shipped.')}</b><p>{t('Start the next thing in a fresh chat. Handed off, it starts from a brief of this one: the goal, what’s done, what merged in #{n} and what its review left open.', { n: shipped.pr })}</p></div>
      {shipped.base && !home && <button className="btn" title={t('Switches this checkout to {base} and pulls it.', { base: shipped.base })} onClick={() => (setHome(true), void call('ship:home', chatId, shipped.base!))}>{t('Back to {base}', { base: shipped.base })}</button>}
      <button className="btn" onClick={() => void startFresh(chatId, shipped, false)}>{t('Start fresh')}</button>
      <button className="btn pri" onClick={() => void startFresh(chatId, shipped, true)}>{t('Hand off & start fresh')}</button>
    </div>
  )
}
