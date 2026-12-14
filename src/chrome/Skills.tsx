import { hot } from '../shortcuts'
import { useEffect, useRef, useState } from 'react'
import { useApp, acctColor, acctIcon, acctName, toast } from '../state/store'
import { TeamsView, SkillsTabs } from '../workflows/Teams'
import { confirmDlg } from '../ui'
import { call, kbd } from '../api'
import { AGENT_NAME, type Provider, type Skill } from '../../shared/types'
import { t, dateLocale } from '../../shared/i18n'

/** A shared skill as skills:export writes it: every file of its folder, base64. */
interface Tg { tg: 1; kind: 'skill'; name: string; provider?: Provider; app?: string; exported?: number; files: Record<string, string> }
const parseTg = (text: string): Tg | null => {
  try {
    const tg = JSON.parse(text)
    return tg?.tg === 1 && tg.kind === 'skill' && typeof tg.files?.['SKILL.md'] === 'string' ? tg : null
  } catch {
    return null
  }
}
const bytes = (b64: string) => Math.floor((b64.length * 3) / 4)
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`)
// the open skill and its draft, kept while another view is shown (this one unmounts)
let kept: { sel: { accountId: string; name: string } | null; text: string; saved: string } = { sel: null, text: '', saved: '' }
const RUNS = /(^|\/)scripts\/|\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1|bat|exe)$/i

/** Every account's skills (<home>/skills/<name>/SKILL.md), each one editable in place. */
export function SkillsView() {
  const tab = useApp((s) => s.skillsTab)
  const accounts = useApp((s) => s.accounts)
  const [lists, setLists] = useState<Record<string, Skill[]>>({})
  const [sel, setSel] = useState(kept.sel)
  const [text, setText] = useState(kept.text)
  const [saved, setSaved] = useState(kept.saved)
  const [q, setQ] = useState('')
  kept = { sel, text, saved }
  const draft = useRef(kept.text !== kept.saved) // came back to unsaved edits: don't read over them
  const reload = () => Promise.all(accounts.map(async ({ account: a }) => [a.id, await call('skills:list', a.id)] as const)).then((e) => setLists(Object.fromEntries(e)))
  useEffect(() => {
    reload()
  }, [accounts])
  useEffect(() => {
    if (draft.current) return void (draft.current = false)
    if (sel) call('skills:read', sel.accountId, sel.name).then((t) => { setText(t); setSaved(t) })
  }, [sel?.accountId, sel?.name])

  const [incoming, setIncoming] = useState<{ text: string; tg: Tg } | null>(null)
  const picker = useRef<HTMLInputElement>(null)
  const pick = async (file?: File) => {
    if (!file) return
    const text = await file.text()
    const tg = parseTg(text)
    if (!tg) return toast(t('{file} isn’t a skill shared from those guys.', { file: file.name }))
    setIncoming({ text, tg })
  }
  const share = (accountId: string, name: string) =>
    call('skills:export', accountId, name).then(
      () => toast(t('Saved {name}.tg to Downloads.', { name })),
      (e) => toast(t('Failed: {error}', { error: String(e?.message ?? e) })),
    )

  const dirty = !!sel && text !== saved
  const save = async () => {
    if (!sel || !dirty) return
    await call('skills:write', sel.accountId, sel.name, text)
    setSaved(text)
    toast(t('Saved {name}.', { name: sel.name }))
    reload()
  }
  const del = (accountId: string, name: string) => confirmDlg({
    title: t('Delete “{name}”?', { name }),
    body: t('Moves its folder to the Trash. {account} stops seeing it in new chats.', { account: acctName(accountId) }),
    yes: t('Delete skill'),
    onYes: async () => {
      await call('skills:trash', accountId, name)
      if (sel?.accountId === accountId && sel.name === name) setSel(null)
      reload()
    },
  })
  const open = (accountId: string, name: string) => {
    if (dirty) return confirmDlg({ title: t('Discard your changes?'), body: t('{name} has unsaved edits.', { name: sel!.name }), yes: t('Discard'), onYes: () => setSel({ accountId, name }) })
    setSel({ accountId, name })
  }

  const needle = q.trim().toLowerCase()
  const shown = accounts
    .map(({ account: a }) => ({ a, skills: (lists[a.id] ?? []).filter((k) => `${k.name} ${k.description ?? ''}`.toLowerCase().includes(needle)) }))
    .filter(({ skills }) => !needle || skills.length) // while searching, drop accounts with no match

  if (tab === 'teams') return <TeamsView />
  return (
    <div className="view skills">
      <nav className="slist" aria-label="Skills">
        <div className="shead"><b>Skills</b>
          <button className="ib" title={t('Import a .tg skill someone shared')} disabled={!accounts.length} onClick={() => picker.current?.click()}>
            <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 4v11M7 10l5 5 5-5M5 20h14" /></svg>{t('Import')}
          </button>
          <input ref={picker} type="file" accept=".tg" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = '' }} />
        </div>
        <SkillsTabs />
        <input className="sfind" type="search" placeholder={t('Search skills…')} aria-label={t('Search skills…')} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQ('')} />
        <div className="sscroll">
          {shown.map(({ a, skills }) => (
            <div key={a.id} className="sgroup">
              <div className="sh"><span style={{ color: `var(${acctColor(a.id)})` }}>{acctIcon(a.id)}</span> {acctName(a.id)}</div>
              {skills.map((k) => (
                <button key={k.name} className="sess" aria-current={sel?.accountId === a.id && sel.name === k.name} onClick={() => open(a.id, k.name)} title={k.description}>
                  <span className="nm">{k.name}{k.description && <em>{k.description}</em>}</span>
                  <span className="x" role="button" aria-label={t('Delete {name}', { name: k.name })} onClick={(e) => { e.stopPropagation(); del(a.id, k.name) }}>×</span>
                </button>
              ))}
              {lists[a.id]?.length === 0 && <p className="sempty">{t('No skills.')}</p>}
            </div>
          ))}
          {needle && !shown.length && <p className="sempty">{t('No skills match “{q}”.', { q: q.trim() })}</p>}
          {!accounts.length && <p className="sempty">{t('No accounts yet.')}</p>}
        </div>
      </nav>
      {sel ? (
        <div className="skedit">
          <div className="tbar">
            <b>{sel.name}</b><small>{acctName(sel.accountId)} · SKILL.md{dirty && ` · ${t('edited')}`}</small>
            <span className="grow" />
            <button className="tb" title={t('Save as a .tg file to send to someone')} onClick={() => share(sel.accountId, sel.name)}>{t('Share')}</button>
            <button className="tb" onClick={() => del(sel.accountId, sel.name)}>{t('Delete')}</button>
            <button className="tb" disabled={!dirty} onClick={save}>{t('Save')} <kbd>{kbd('⌘S')}</kbd></button>
          </div>
          <textarea value={text} spellCheck={false} aria-label="SKILL.md" onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (hot(e, 'save')) { e.preventDefault(); save() } }} />
        </div>
      ) : <div className="welcome"><p>{t('Pick a skill to edit it.')}</p></div>}
      {incoming && <ImportDlg {...incoming} lists={lists} onClose={() => setIncoming(null)}
        onDone={(accountId, name) => { setIncoming(null); reload(); setSel({ accountId, name }) }} />}
    </div>
  )
}

/** What a .tg holds, and which account it goes into: one for the agent it was made for unless another is picked. */
function ImportDlg({ text, tg, lists, onClose, onDone }: { text: string; tg: Tg; lists: Record<string, Skill[]>; onClose: () => void; onDone: (accountId: string, name: string) => void }) {
  const accounts = useApp((s) => s.accounts)
  const [accountId, setAccountId] = useState(() => (accounts.find((a) => a.account.provider === tg.provider) ?? accounts[0]).account.id)
  const [keepBoth, setKeepBoth] = useState(true)
  const [busy, setBusy] = useState(false)
  const provider = accounts.find((a) => a.account.id === accountId)?.account.provider
  const taken = new Set((lists[accountId] ?? []).map((k) => k.name))
  const clash = taken.has(tg.name)
  let n = 2
  while (taken.has(`${tg.name}-${n}`)) n++
  const name = clash && keepBoth ? `${tg.name}-${n}` : tg.name
  const files = Object.entries(tg.files).map(([path, b64]) => ({ path, n: bytes(b64) })).sort((a, b) => a.path.localeCompare(b.path))
  const md = new TextDecoder().decode(Uint8Array.from(atob(tg.files['SKILL.md']), (c) => c.charCodeAt(0)))
  const description = md.match(/^description:[ \t]*["']?(.+?)["']?$/m)?.[1]
  const made = tg.provider ? AGENT_NAME[tg.provider] : t('an unknown agent')
  const go = async () => {
    setBusy(true)
    try {
      await call('skills:import', accountId, text, name, clash && !keepBoth)
      toast(t('Imported {name}.', { name }))
      onDone(accountId, name)
    } catch (e: any) {
      setBusy(false)
      toast(t('Failed: {error}', { error: String(e?.message ?? e) }))
    }
  }
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dlg skimport" role="dialog" aria-label={t('Import “{name}”?', { name: tg.name })} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <h3>{t('Import “{name}”?', { name: tg.name })}</h3>
        {description && <p>{description}</p>}
        <dl>
          <dt>{t('Made for')}</dt>
          <dd>{made} <span className={`pill ${tg.provider === provider ? 'ok' : 'w'}`}>{tg.provider === provider ? t('matches') : t('different agent')}</span></dd>
          {tg.exported && <><dt>{t('Shared')}</dt><dd>{new Date(tg.exported).toLocaleDateString(dateLocale())}{tg.app && ` · those guys ${tg.app}`}</dd></>}
          <dt>{t('Files')}</dt><dd>{files.length === 1 ? t('1 file') : t('{n} files', { n: files.length })} · {size(files.reduce((s, f) => s + f.n, 0))}</dd>
        </dl>
        <ul className="files">
          {files.map((f) => <li key={f.path}>{f.path}{RUNS.test(f.path) ? <span className="run">{t('runs code')}</span> : <span>{size(f.n)}</span>}</li>)}
        </ul>
        <label className="field">{t('Install into')}
          <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            {accounts.map(({ account: a }) => <option key={a.id} value={a.id}>{acctName(a.id)}{a.provider === tg.provider ? ` · ${t('matches')}` : ''}</option>)}
          </select>
        </label>
        {tg.provider !== provider && <p className="warn">{t('This skill was written for {made}. {agent} reads the same SKILL.md, but tools or commands it names may not exist there.', { made, agent: provider ? AGENT_NAME[provider] : '' })}</p>}
        {clash && <label className="chk"><input type="checkbox" checked={keepBoth} onChange={(e) => setKeepBoth(e.target.checked)} />{keepBoth ? t('Keep both: install as {name}', { name }) : t('Replace the {name} already there (it goes to the Trash)', { name })}</label>}
        <div className="acts">
          <button className="btn ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn go" autoFocus disabled={busy} onClick={go}>{t('Import')}</button>
        </div>
      </div>
    </div>
  )
}
