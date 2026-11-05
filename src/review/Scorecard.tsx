import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { set, toast } from '../state/store'
import { openMeeting } from '../state/actions'
import { call, errText } from '../api'
import { stored, keep } from '../meetings/Meetings'
import { scorecard, openIssues, itemKey, type Card, type CardItem, type ItemKind, type Scorecard as Score, type Status } from '../../shared/scorecard'
import type { ContextSource, CtxRef, ReviewGuide, ReviewState } from '../../shared/types'
import { t, dateLocale } from '../../shared/i18n'

/* ---------- where a finding came from: each source's own mark ---------- */

const JIRA = 'M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z'
const LINEAR = 'M2.9 13.8l7.3 7.3c-3.6-.6-6.7-3.6-7.3-7.3zM2.5 11.6l9.9 9.9c.9 0 1.7-.2 2.5-.4L2.9 9.1c-.2.8-.4 1.6-.4 2.5zm1.3-4.9l13.5 13.5c.7-.3 1.3-.7 1.9-1.2L4.9 4.8c-.4.6-.8 1.2-1.1 1.9zm2.5-3.1C8 2.2 9.9 1.5 12 1.5c5.8 0 10.5 4.7 10.5 10.5 0 2.1-.7 4-1.9 5.6L6.3 3.6z'
const GITHUB = 'M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.3-3.1-.2-.4-.6-1.6 0-3.2 0 0 1-.3 3.4 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8.1 3.2.8.8 1.3 1.9 1.3 3.2 0 4.6-2.8 5.6-5.5 5.9.5.4.9 1.1.9 2.2v3.3c0 .3.1.7.8.6A12 12 0 0 0 12 .3'
const Ic = ({ d, c }: { d: string; c?: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden style={c ? { color: c } : undefined}><path d={d} /></svg>
/** The app's mark, small: tg_ in its three colours. */
export const TgMark = () => <span className="tgm" aria-hidden><i>t</i><i>g</i><i>_</i></span>
const SESSIONS = <svg className="mk str" viewBox="0 0 24 24" aria-hidden style={{ color: 'var(--claude)' }}><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M7 10l3 2-3 2M13 15h4" /></svg>
const WEB = <svg className="mk str" viewBox="0 0 24 24" aria-hidden style={{ color: 'var(--tunnel)' }}><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>
const fill = (d: string, c: string) => <svg className="mk" viewBox="0 0 24 24" aria-hidden><path fill={c} d={d} /></svg>

type Kind = ContextSource['kind'] | 'pr' | 'web'
/** A source's mark; `lockup`: a meeting's tg_ with "Meetings" written under it, where there's room. */
export function Mark({ kind, lockup }: { kind: Kind; lockup?: boolean }) {
  if (kind === 'jira') return fill(JIRA, '#2684FF')
  if (kind === 'linear') return fill(LINEAR, '#5E6AD2')
  if (kind === 'session') return SESSIONS
  if (kind === 'web') return WEB
  if (kind === 'pr') return fill(GITHUB, 'var(--muted)')
  return lockup ? <span className="tglk"><TgMark /><small>{t('Meetings')}</small></span> : <TgMark />
}
const KIND_LABEL = (): Record<ContextSource['kind'], string> => ({ jira: 'Jira', linear: 'Linear', meeting: t('Meetings'), task: t('Meeting task'), session: t('Sessions') })

/** A citation as the source it points at: one of the PR's, the PR itself, or a web page. */
const resolve = (r: CtxRef, sources: ContextSource[]) => {
  if (r.source === 'pr') return { kind: 'pr' as Kind, title: t('This PR'), url: undefined, src: undefined }
  if (/^https?:\/\//.test(r.source)) return { kind: 'web' as Kind, title: new URL(r.source).host, url: r.source, src: undefined }
  const src = sources.find((s) => s.id === r.source)
  return src ? { kind: src.kind as Kind, title: src.title, url: src.url, src } : null
}
/** Where a source opens: its page, or its meeting in the app. */
const openSrc = (src: ContextSource | undefined, url?: string) => (src?.meetingId ? () => openMeeting(src.meetingId!) : url ? () => window.open(url) : undefined)

/** "Context from": each source a finding came from, its mark in one column, what it says under its name, and Open. */
export function ContextFrom({ ctx, sources }: { ctx?: CtxRef[]; sources: ContextSource[] }) {
  const rows = (ctx ?? []).flatMap((r) => { const x = resolve(r, sources); return x ? [{ r, x }] : [] })
  if (!rows.length) return null
  return (
    <div className="ctxf">
      <span className="ctxl">{t('Context from')}</span>
      {rows.map(({ r, x }, i) => {
        const open = openSrc(x.src, x.url)
        const label = x.kind === 'jira' ? t('Open in Jira') : x.kind === 'linear' ? t('Open in Linear') : x.src?.meetingId ? t('Open the meeting') : x.kind === 'web' ? t('Open') : undefined
        return (
          <div key={i} className="ctxr">
            <span className="sm"><Mark kind={x.kind} lockup /></span>
            <div className="s1"><b>{x.title}</b><small>{[x.src && KIND_LABEL()[x.src.kind], r.where].filter(Boolean).join(' · ')}</small></div>
            {open && label ? <button className="open" onClick={open}>{label} ↗</button> : <span />}
            {(r.quote || x.kind === 'web') && <div className="s2">{r.quote ? <q>{r.quote}</q> : <a className="url" href={x.url} onClick={(e) => (e.preventDefault(), window.open(x.url))}>{x.url}</a>}</div>}
          </div>
        )
      })}
    </div>
  )
}

/** The intent's side: what the guide read besides the diff, each one left out with ×, and the popover to change them. */
export function FromList({ sources, onLeave, onEdit }: { sources: ContextSource[]; onLeave: (id: string) => void; onEdit: (el: Element) => void }) {
  return (
    <aside className="from">
      <h6>{t('From')}</h6>
      {sources.map((s) => (
        <div key={s.id} className="fr" title={s.why}>
          <Mark kind={s.kind} /><b>{s.title}</b><small>{KIND_LABEL()[s.kind]}</small>
          <button className="scx" title={t('Leave out of the next guide')} aria-label={t('Leave out of the next guide')} onClick={() => onLeave(s.id)}><Ic d="M6 6l12 12M18 6L6 18" /></button>
        </div>
      ))}
      <button className="ed" onClick={(e) => onEdit(e.currentTarget)}>+ {t('Edit context')}</button>
    </aside>
  )
}

/* ---------- the scorecard ---------- */

const STATUS = (): Record<Status, [string, string]> => ({ crit: [t('Critical'), 'var(--err)'], look: [t('Needs a look'), 'var(--warn)'], good: [t('Good'), 'var(--ok)'] })
const LEVEL = (): [string, string][] => [[t('Low'), 'var(--ok)'], [t('Medium'), 'var(--warn)'], [t('High'), 'var(--err)']]
const REC = (): Record<Score['rec'], [string, string]> => ({ no: [t("Don't approve"), 'var(--err)'], look: [t('Look first'), 'var(--warn)'], yes: [t('Approve'), 'var(--ok)'] })
export const ITEM = (): Record<ItemKind, string> => ({
  missing: t('Missing'), partial: t('Partial'), unsure: t('Unsure'), done: t('Done::ask'), extra: t('Assumption'),
  sensitive: t('Touches'), migration: t('Migration'), untested: t('Untested'), size: t('Size'), ci: t('CI'),
  debug: t('Debug'), todo: t('TODO'), weakened: t('Weakened'), slop: t('Caution'),
  cve: 'CVE', oldcve: 'CVE', secret: t('Secret'), risky: t('Risky'), security: t('Security'), alerts: t('Repo'),
})
/** An item's words; the repo's alerts are a count. */
export const itemText = (x: CardItem) => (x.kind === 'alerts' ? t('{n} Dependabot alerts, not from this PR', { n: x.text }) : x.text)
const SEV_C = { bad: 'var(--err)', caution: 'var(--warn)', ok: 'var(--ok)', extra: 'var(--shell)' }
const Pill = ({ label, c }: { label: string; c: string }) => <span className="scpill" style={{ ['--c' as any]: c }}>{label}</span>
/** The first source an item cites, as a mark: where it came from at a glance. */
const ItemMark = ({ x, sources }: { x: CardItem; sources: ContextSource[] }) => {
  const r = x.ctx?.map((c) => resolve(c, sources)).find(Boolean)
  return r && r.kind !== 'pr' ? <span className="scmk" title={r.title}><Mark kind={r.kind} /></span> : null
}

function Gauge({ v, c }: { v: number; c: string }) {
  const r = 22, len = 2 * Math.PI * r
  return (
    <svg className="scg" viewBox="0 0 56 56" aria-label={String(v)}>
      <circle cx="28" cy="28" r={r} fill="none" stroke="var(--raised)" strokeWidth="5" />
      <circle cx="28" cy="28" r={r} fill="none" stroke={c} strokeWidth="5" strokeDasharray={`${(len * v) / 100} ${len}`} transform="rotate(-90 28 28)" />
      <text x="28" y="33" textAnchor="middle">{v}</text>
    </svg>
  )
}

type Key = 'intent' | 'risk' | 'slop' | 'security'
const TITLES = (): Record<Key, string> => ({ intent: t('Intent drift'), risk: t('Risk'), slop: t('Slop'), security: t('Security') })
const FILE = (x: CardItem) => (x.file ? `${x.file.split('/').pop()}${x.line ? `:${x.line}` : ''}` : '')

/**
 * The score and the recommendation beside four cards; the card hovered (or clicked to keep it) is listed in full below them,
 * each item with why it's there. ask: an unsure ask or an assumption to the author; drop: an item off this PR's scorecard.
 */
export function ScoreRow({ g, st, sources, go, ask, drop }: { g: ReviewGuide; st: ReviewState; sources: ContextSource[]; go: (path: string, line?: number) => void; ask?: (x: CardItem) => void; drop?: (x: CardItem, el: Element) => void }) {
  const s = useMemo(() => scorecard(g, openIssues(g, st.dropped), st.dropped), [g, st.dropped])
  const first: Key = s.intent.status === 'crit' ? 'intent' : s.security.status === 'crit' ? 'security' : 'intent'
  const [shown, setShown] = useState<Key>(first)
  const [pinned, setPinned] = useState<Key | null>(null)
  const [rec, rc] = REC()[s.rec]
  const delta = g.prev ? s.total - g.prev.total : 0
  /** Hovering a card lists it below; clicking (or Enter) keeps it there. */
  const pick = (k: Key) => ({
    onMouseEnter: () => setShown(pinned ?? k), onMouseLeave: () => pinned && setShown(pinned),
    onClick: () => (setPinned(k), setShown(k)), onKeyDown: (e: ReactKeyboardEvent) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setPinned(k), setShown(k)),
  })
  const card = (k: Exclude<Key, 'risk'>, c: Card) => {
    const [label, color] = STATUS()[c.status]
    const top = c.items.filter((x) => x.sev !== 'ok').slice(0, 2)
    return (
      <div key={k} role="button" tabIndex={0} className={`scc ${c.status}${shown === k ? ' sel' : ''}`} {...pick(k)}>
        <div className="sch"><div><b>{TITLES()[k]}</b><Pill label={label} c={color} /></div><Gauge v={c.score} c={color} /></div>
        {k === 'intent' && s.little && <p className="little">{t('Little context, needs a human check')}</p>}
        {top.map((x, i) => <p key={i}><b style={{ color: SEV_C[x.sev] }}>{ITEM()[x.kind]}</b><span>{itemText(x)}</span><ItemMark x={x} sources={sources} /></p>)}
        {!top.length && <p className="none">{t('Nothing found')}</p>}
        {c.items.filter((x) => x.sev !== 'ok').length > 2 && <span className="scmore">+{c.items.filter((x) => x.sev !== 'ok').length - 2} {t('more')}</span>}
      </div>
    )
  }
  const [lv, lc] = LEVEL()[s.risk.level - 1]!
  const detail = (k: Key) => {
    const items = k === 'risk' ? s.risk.items : s[k].items
    const head = k === 'risk' ? <Pill label={lv} c={lc} /> : <Pill label={STATUS()[s[k].status][0]} c={STATUS()[s[k].status][1]} />
    return (
      <div className="scd">
        <header><b>{TITLES()[k]}</b>{head}<span className="grow" /><small>{pinned ? t('Click another card to see it here') : t('Hover a card to see it here · click to keep it')}</small></header>
        {items.length ? (
          <div className="scdg">{items.map((x, i) => {
            const src = x.ctx?.map((c) => ({ c, r: resolve(c, sources) })).find((y) => y.r)
            return (
              <div key={i} className="scdi" onClick={() => x.file && go(x.file, x.line)} role={x.file ? 'button' : undefined}>
                <div className="scd1">
                  <b style={{ color: SEV_C[x.sev] }}>{ITEM()[x.kind]}</b><span>{itemText(x)}</span>{x.file && <span className="scf">{FILE(x)}</span>}
                  {drop && k !== 'risk' && <button className="scx" title={t('Dismiss from this PR')} aria-label={t('Dismiss from this PR')} onClick={(e) => (e.stopPropagation(), drop(x, e.currentTarget))}><Ic d="M6 6l12 12M18 6L6 18" /></button>}
                </div>
                {x.why && <p className="scw">{x.why}</p>}
                {src?.r && <div className="scd2"><span className="sm"><Mark kind={src.r.kind} /></span><span><b>{src.r.title}</b> <small>{[src.r.src && KIND_LABEL()[src.r.src.kind], src.c.where].filter(Boolean).join(' · ')}</small></span></div>}
                {ask && (x.kind === 'unsure' || x.kind === 'extra') && (
                  <div className="scq">{st.done[`a:${itemKey(x)}`]
                    ? <span><Ic d="M5 12l5 5L20 7" />{t('Asked in your review')}</span>
                    : <button className="btn ghost sm" title={x.question} onClick={(e) => (e.stopPropagation(), ask(x))}>{t('Ask the author')}</button>}
                  </div>
                )}
              </div>
            )
          })}</div>
        ) : <p className="none">{t('Nothing found')}</p>}
      </div>
    )
  }
  return (
    <section className="scr">
      <div className="scrow">
        <div className="sct" style={{ ['--c' as any]: rc }}>
          <div className="sctn"><b>{s.total}</b><small>/100</small></div>
          <span className="screc">{rec}</span>
          {g.prev && delta !== 0 && <span className="scdl">{delta < 0 ? '▼' : '▲'} {t('{n} since {sha}', { n: Math.abs(delta), sha: g.prev.sha.slice(0, 7) })}</span>}
        </div>
        <div className="scs">
          {card('intent', s.intent)}
          <div role="button" tabIndex={0} className={`scc risk${shown === 'risk' ? ' sel' : ''}`} style={{ ['--c' as any]: lc }} {...pick('risk')}>
            <div className="sch"><div><b>{TITLES().risk}</b><Pill label={lv} c={lc} /></div><span className="scbars">{[0, 1, 2].map((i) => <i key={i} className={i < s.risk.level ? 'lit' : ''} style={{ height: 10 + i * 8 }} />)}</span></div>
            {s.risk.items.slice(0, 2).map((x, i) => <p key={i}><b style={{ color: lc }}>{ITEM()[x.kind]}</b><span>{x.text}</span></p>)}
            {!s.risk.items.length && <p className="none">{t('Touches nothing sensitive')}</p>}
          </div>
          {card('slop', s.slop)}
          {card('security', s.security)}
        </div>
      </div>
      {detail(shown)}
    </section>
  )
}

/* ---------- the scorecard as an image: drawn here, copied by main ---------- */

const CSSV = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888'
/** The PR's scorecard as a PNG: the score, every card's items in full with their files, and the open P0 to P2 issues. Always dark: it's pasted anywhere. */
export async function drawScorecard(g: ReviewGuide, st: ReviewState, pr: { repo: string; number: number; title: string; author: string; head: string; base: string; additions: number; deletions: number }): Promise<Uint8Array> {
  const s = scorecard(g, openIssues(g, st.dropped), st.dropped)
  const W = 1040, P = 24, K = 2
  const C = { bg: '#151626', pane: '#1C1E31', line: '#2C2F48', text: '#F1EFFA', muted: '#AEADC8', faint: '#72739A', err: '#FF5C7A', warn: '#FFC53D', ok: '#4ADE80', shell: '#A99BFF', link: '#3DB8FF', t: '#FF7A45', g: '#9AA6FF', u: '#FF3D8B' }
  const sevC = { bad: C.err, caution: C.warn, ok: C.ok, extra: C.shell }
  const stC = { crit: C.err, look: C.warn, good: C.ok }
  const sans = CSSV('--sans') || 'system-ui', mono = CSSV('--mono') || 'ui-monospace'
  const cards: { title: string; pill: string; pc: string; score?: number; rows: CardItem[] }[] = [
    { title: TITLES().intent, pill: STATUS()[s.intent.status][0], pc: stC[s.intent.status], score: s.intent.score, rows: s.intent.items.filter((x) => x.sev !== 'ok') },
    { title: TITLES().risk, pill: LEVEL()[s.risk.level - 1]![0], pc: [C.ok, C.warn, C.err][s.risk.level - 1]!, rows: s.risk.items },
    { title: TITLES().slop, pill: STATUS()[s.slop.status][0], pc: stC[s.slop.status], score: s.slop.score, rows: s.slop.items },
    { title: TITLES().security, pill: STATUS()[s.security.status][0], pc: stC[s.security.status], score: s.security.score, rows: s.security.items },
  ].map((c) => ({ ...c, rows: c.rows.slice(0, 8) }))
  const issues = g.steps.flatMap((x) => x.checks).filter((c) => c.priority !== undefined && c.priority <= 2 && !(st.dropped ?? []).includes(`${c.file} — ${c.title ?? ''}`)).sort((a, b) => a.priority! - b.priority!).slice(0, 8)
  const ROW = 22, CW = (W - 2 * P - 12) / 2
  const cardH = (c: (typeof cards)[number]) => 46 + Math.max(1, c.rows.length) * ROW + 10
  const pairs = [Math.max(cardH(cards[0]!), cardH(cards[1]!)), Math.max(cardH(cards[2]!), cardH(cards[3]!))]
  const H = 92 + 16 + pairs[0]! + 12 + pairs[1]! + 16 + (issues.length ? 44 + issues.length * 24 + 12 : 0) + 44
  const cv = new OffscreenCanvas(W * K, H * K)
  const x = cv.getContext('2d')!
  x.scale(K, K)
  const grad = x.createLinearGradient(0, 0, W, H)
  grad.addColorStop(0, '#1c1e31'); grad.addColorStop(1, C.bg)
  x.fillStyle = grad; x.fillRect(0, 0, W, H)
  const font = (w: number, size: number, f = sans) => (x.font = `${w} ${size}px ${f}`)
  const fit = (s: string, max: number) => { if (x.measureText(s).width <= max) return s; let t = s; while (t && x.measureText(t + '…').width > max) t = t.slice(0, -1); return t + '…' }
  const text = (s: string, X: number, Y: number, c: string, max = 9999) => ((x.fillStyle = c), x.fillText(fit(s, max), X, Y))
  const box = (X: number, Y: number, w: number, h: number, fillC: string, stroke: string, r = 10) => { x.beginPath(); x.roundRect(X, Y, w, h, r); x.fillStyle = fillC; x.fill(); x.strokeStyle = stroke; x.lineWidth = 1; x.stroke() }
  const pill = (s: string, X: number, Y: number, c: string) => { font(700, 10.5); const w = x.measureText(s.toUpperCase()).width + 12; box(X, Y - 13, w, 18, c + '24', c + '00', 4); text(s.toUpperCase(), X + 6, Y, c); return w }
  // header: the app's mark, the PR, its score and the recommendation
  box(P, 22, 40, 40, '#1c1e31', C.line, 9)
  font(800, 16, mono); x.fillStyle = C.t; x.fillText('t', P + 7, 48); x.fillStyle = C.g; x.fillText('g', P + 17, 48); x.fillStyle = C.u; x.fillText('_', P + 27, 48)
  font(700, 18); text(pr.title, P + 54, 40, C.text, W - P * 2 - 54 - 300)
  font(400, 12.5); text(`${pr.repo} #${pr.number} · ${pr.author} · ${pr.head} → ${pr.base} · +${pr.additions} −${pr.deletions}`, P + 54, 60, C.faint, W - P * 2 - 54 - 300)
  const [rec, ] = REC()[s.rec]
  font(700, 15); const rw = x.measureText(rec).width
  text(rec, W - P - rw, 54, { no: C.err, look: C.warn, yes: C.ok }[s.rec])
  font(400, 13); const sw = x.measureText('/100').width
  text('/100', W - P - rw - 14 - sw, 54, C.faint)
  font(700, 40); const nw = x.measureText(String(s.total)).width
  text(String(s.total), W - P - rw - 14 - sw - 4 - nw, 56, C.text)
  x.fillStyle = C.line; x.fillRect(0, 84, W, 1)
  // the cards, two by two, every item with its file
  let y = 100
  cards.forEach((c, i) => {
    const X = P + (i % 2) * (CW + 12), Y = y + (i < 2 ? 0 : pairs[0]! + 12), h = pairs[i < 2 ? 0 : 1]!
    box(X, Y, CW, h, C.pane, c.pc + '80')
    font(650, 14); text(c.title, X + 14, Y + 26, C.text)
    const tw = x.measureText(c.title).width
    pill(c.pill, X + 14 + tw + 10, Y + 26, c.pc)
    if (c.score !== undefined) { font(700, 18); const w = x.measureText(String(c.score)).width; text(String(c.score), X + CW - 14 - w, Y + 28, C.text) }
    if (!c.rows.length) { font(400, 12.5); text(t('Nothing found'), X + 14, Y + 56, C.faint) }
    c.rows.forEach((r, j) => {
      const ry = Y + 56 + j * ROW
      font(700, 10.5); text(ITEM()[r.kind].toUpperCase(), X + 14, ry, i === 1 ? c.pc : sevC[r.sev], 86)
      const f = FILE(r)
      font(400, 11.5, mono); const fw = f ? Math.min(150, x.measureText(f).width) : 0
      if (f) text(f, X + CW - 14 - fw, ry, C.link, 150)
      font(400, 12.5); text(itemText(r), X + 106, ry, C.text, CW - 120 - fw - 10)
    })
  })
  y += pairs[0]! + 12 + pairs[1]! + 16
  // the open issues
  if (issues.length) {
    const h = 44 + issues.length * 24
    box(P, y, W - 2 * P, h, C.pane, C.line)
    font(600, 11); text(t('Issues').toUpperCase(), P + 14, y + 24, C.faint)
    issues.forEach((c, j) => {
      const ry = y + 50 + j * 24, pc = [C.err, '#FF8A5C', C.warn][c.priority!]!
      box(P + 14, ry - 13, 24, 17, pc, pc, 4); font(700, 10.5, mono); text(`P${c.priority}`, P + 18, ry, '#fff')
      const f = `${c.file.split('/').pop()}${c.line ? `:${c.line}` : ''}`
      font(400, 11.5, mono); const fw = Math.min(200, x.measureText(f).width); text(f, W - P - 14 - fw, ry, C.link, 200)
      font(400, 13); text(c.title ?? c.claim, P + 48, ry, C.text, W - 2 * P - 80 - fw)
    })
    y += h + 12
  }
  font(400, 11.5); text(t('Reviewed at {sha} · {date}', { sha: g.headSha.slice(0, 7), date: new Date().toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short', year: 'numeric' }) }), P, H - 18, C.faint)
  const brand = 'those guys'; const bw = x.measureText(brand).width; text(brand, W - P - bw, H - 18, C.faint)
  return new Uint8Array(await (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer())
}

/** Copies the scorecard as an image and says so, with Show to open it. */
export async function shareScorecard(g: ReviewGuide, st: ReviewState, pr: Parameters<typeof drawScorecard>[2]) {
  try {
    await call('prs:copyScorecard', pr.repo, pr.number, await drawScorecard(g, st, pr))
    toast(t('Review scorecard copied as an image. Paste it in Slack, the PR or anywhere.'), () => void call('prs:showScorecard', pr.repo, pr.number), t('Show'))
  } catch (e) {
    toast(errText(e))
  }
}

/* ---------- the tip: a review can read more when Jira or Linear and Meetings are on ---------- */

const TIP_KEY = 'tg.reviewTip'
/** After a guide or review: if no tracker is connected or no meeting was recorded (and it wasn't turned off), a dialog to connect them. */
export function useSourcesTip(): [ReactNode, () => void] {
  const [miss, setMiss] = useState<{ tracker: boolean; meetings: boolean } | null>(null)
  const check = () => void (!stored<boolean>(TIP_KEY) && call('prs:sourcesMissing').then((m) => (m.tracker || m.meetings) && setMiss(m), () => {}))
  const close = () => setMiss(null)
  useEffect(() => {
    if (!miss) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && close()
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [miss])
  const go = (view: 'tasks' | 'meetings') => (close(), view === 'meetings' ? openMeeting(null) : set({ view }))
  const node = miss && (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg sctip" role="dialog" aria-modal="true" aria-label={t('This review can be better')}>
        <header><Ic d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.8.7 1 1.5 1 2.5h6c0-1 .2-1.8 1-2.5A6 6 0 0 0 12 3z" c="var(--warn)" /><b>{t('This review can be better')}</b><span className="grow" /><button className="scx" aria-label={t('Close')} onClick={close}><Ic d="M6 6l12 12M18 6L6 18" /></button></header>
        <p>{t('Did you know you can connect more sources? Reviews read them to check the PR against what was asked.')}</p>
        <div className="tipl">
          {miss.tracker && <><button onClick={() => go('tasks')}><Mark kind="jira" /><span>{t('Connect {tracker}', { tracker: 'Jira' })}</span></button><button onClick={() => go('tasks')}><Mark kind="linear" /><span>{t('Connect {tracker}', { tracker: 'Linear' })}</span></button></>}
          {miss.meetings && <button onClick={() => go('meetings')}><TgMark /><span>{t('Record meetings')}</span></button>}
        </div>
        <footer><button className="dsa" onClick={() => (keep(TIP_KEY, true), close())}>{t("Don't show again")}</button><span className="grow" /><button className="btn go sm" autoFocus onClick={close}>{t('Not now')}</button></footer>
      </div>
    </div>
  )
  return [node, check]
}

/** The context the next guide or review reads, each ticked or left out; for the popover that starts one. */
export function ContextPick({ repo, n }: { repo: string; n: number }) {
  const [list, setList] = useState<ContextSource[] | null>(null)
  useEffect(() => void call('prs:context', repo, n).then(setList, () => setList([])), [repo, n])
  if (!list?.length) return null
  const put = (l: ContextSource[]) => (setList(l), call('prs:setContext', repo, n, l.filter((x) => !x.on).map((x) => x.id)).catch((e) => toast(errText(e))))
  return (
    <>
      <h6>{t('Context')} <small>{t('the diff is always read')}</small></h6>
      <div className="rrules ctxp">{list.map((x) => (
        <label key={x.id} className={`rrule${x.on ? '' : ' off'}`}>
          <input type="checkbox" checked={x.on} onChange={() => put(list.map((y) => (y.id === x.id ? { ...y, on: !y.on } : y)))} />
          <Mark kind={x.kind} /><span>{x.title}<small>{KIND_LABEL()[x.kind]} · {x.why}</small></span>
        </label>
      ))}</div>
      {list.some((x) => x.on) && <div className="rrow"><button className="btn ghost sm" onClick={() => put(list.map((y) => ({ ...y, on: false })))}>{t('Diff only')}</button></div>}
    </>
  )
}
