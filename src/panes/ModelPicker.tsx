import { useEffect, useState } from 'react'
import { useApp, acct, acctName, acctLogo, acctColor, effortLabel, toast, get } from '../state/store'
import { closePop, openMenu, confirmDlg } from '../ui'
import { call } from '../api'
import { addPane, refreshAccounts, updateAgent } from '../state/actions'
import type { ModelChoice, ModelInfo, PermissionMode, Provider } from '../../shared/types'
import { t } from '../../shared/i18n'
import { setPref, useAutocomplete } from '../chrome/Onboarding'

const WORK: [PermissionMode, string, string][] = [
  ['default', t('Ask before edits'), t('Build asks before each edit or command.')],
  ['acceptEdits', t('Auto-approve edits'), t('Build edits files without asking; commands still ask.')],
  ['auto', t('Auto'), t('Claude approves safe actions itself and asks only for risky ones. Codex asks only to leave its sandbox.')],
]
const CLOSE_KEY = 'tg.pickClose'

type Entry = ReturnType<typeof get>['accounts'][number]
/** With `latest`, each agent's list starts with Default: whatever model the agent itself picks, so it never expires. */
const modelsOf = (a: Entry | undefined, latest?: boolean): ModelInfo[] => {
  if (!a) return []
  const def = a.models.find((m) => m.id === a.default) ?? a.models[0]
  return latest && def ? [{ ...def, id: 'default', label: t('Default · {model}', { model: def.label }), description: t("Follows {agent}'s default model, so it keeps working when models are retired.", { agent: a.account.provider === 'claude' ? 'Claude Code' : 'Codex' }) }, ...a.models] : a.models
}

/** One column per choice (agent, model, effort, permissions); each click applies at once. Build/Plan/Review stays in the composer. */
export function ModelPicker({ value, onPick, work, onWork, latest }: { value: ModelChoice | null; onPick: (m: ModelChoice) => void; work?: PermissionMode; onWork?: (m: PermissionMode) => void; latest?: boolean }) {
  const accounts = useApp((s) => s.accounts)
  const complete = useAutocomplete()
  const limits = useApp((s) => s.limits)
  const outdated = useApp((s) => s.outdated)
  // the popover's props are a snapshot, so the picker tracks what's been chosen itself
  const [sel, setSel] = useState(value)
  const [hi, setHi] = useState(value?.accountId ?? accounts[0]?.account.id)
  const [wk, setWk] = useState(work)
  const [autoClose, setAutoClose] = useState(() => {
    try {
      return localStorage.getItem(CLOSE_KEY) === '1'
    } catch {
      return false
    }
  })
  const [adding, setAdding] = useState(accounts.length === 0)
  const [prov, setProv] = useState<Provider>('claude')
  // what's known now, then what each CLI offers (one logged in or updated meanwhile): accounts:changed brings it in
  useEffect(() => {
    void refreshAccounts()
    void call('accounts:refresh')
  }, [])
  const [label, setLabel] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const remove = (id: string) => confirmDlg({
    title: t('Remove {account}?', { account: acctName(id) }),
    body: t('It leaves the app. Its login and config folder stay on disk; chats on it need another account picked.'),
    yes: t('Remove account'),
    onYes: async () => {
      await call('accounts:remove', id)
      await refreshAccounts()
    },
  })
  const rename = async (id: string, to: string) => {
    setRenaming(null)
    if (!to.trim() || to.trim() === acct(id)?.account.label) return
    await call('accounts:rename', id, to.trim())
    await refreshAccounts()
  }

  const cur = accounts.find((a) => a.account.id === hi)
  const behind = outdated.find((o) => o.provider === cur?.account.provider)
  const info = (m: ModelChoice | null) => modelsOf(get().accounts.find((a) => a.account.id === m?.accountId), latest).find((x) => x.id === m?.model)
  const selInfo = info(sel)
  const done = () => autoClose && closePop()
  const pick = (accountId: string, model: string, effort = sel?.effort ?? 'high') => {
    const efforts = info({ accountId, model, effort })?.efforts ?? []
    const m = { accountId, model, effort: efforts.includes(effort) ? effort : efforts.includes('high') ? 'high' : efforts.at(-1) ?? effort }
    setSel(m)
    onPick(m)
    done()
  }
  const add = async () => {
    const pid = get().active
    const { account, loginCmd } = await call('accounts:add', prov, label || (prov === 'claude' ? 'work' : 'personal'), pid || undefined)
    await refreshAccounts()
    closePop()
    if (pid) await addPane(pid, 'shell', { cmd: loginCmd, name: `log in · ${account.label}` })
    toast(t('Log in to {account} in the new pane. Its models show up here after that.', { account: acctName(account.id) }))
  }
  const bars = (id: string) =>
    (['five_hour', 'seven_day'] as const).map((k) => {
      const u = limits[`${id}:${k}`]?.utilization
      if (u == null) return null
      const left = Math.max(0, Math.round((1 - u) * 100))
      return (
        <span key={k} className={`ubar${left < 30 ? ' hot' : ''}`} style={{ ['--v' as any]: `${left}%` }}>
          <small>{k === 'five_hour' ? t('5 hours') : t('Weekly')}</small><small>{t('{n}% left', { n: left })}</small><em />
        </span>
      )
    })

  return (
    <div className="mpick">
      <div className="mcols">
        <div className="mcol">
          <span className="lab">{t('Agent')}</span>
          {accounts.map((entry) => {
            const { account: a } = entry
            const models = modelsOf(entry, latest)
            const on = sel?.accountId === a.id
            return (
              <div key={a.id}>
                <button className={`arow${a.id === hi ? ' hi' : ''}${on ? ' on' : ''}`} style={{ ['--c' as any]: `var(${acctColor(a.id)})` }}
                  onMouseEnter={() => setHi(a.id)} onClick={() => renaming !== a.id && (on ? setHi(a.id) : models[0] && pick(a.id, models[0].id))}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    openMenu(e.clientX, e.clientY, [
                      { icon: '✎', label: t('Rename'), onClick: () => setRenaming(a.id) },
                      { sep: true },
                      { icon: '×', label: t('Remove account'), danger: true, onClick: () => remove(a.id) },
                    ])
                  }}>
                  <span className="ag">{acctLogo(a.id)}</span>
                  {renaming === a.id ? (
                    <input className="agt ren" defaultValue={a.label} autoFocus aria-label={t('Account name')} onFocus={(e) => e.target.select()}
                      onClick={(e) => e.stopPropagation()} onBlur={(e) => rename(a.id, e.target.value)}
                      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setRenaming(null) }}
                      onKeyUp={(e) => e.key === ' ' && e.preventDefault()} /> // inside the row's button: Space's keyup would click it
                  ) : <b className="agt">{acctName(a.id)}</b>}
                  <span className="ck">{on ? '✓' : ''}</span>
                </button>
                {on && bars(a.id)}
              </div>
            )
          })}
          {adding ? (
            <div className="addacct">
              <select value={prov} onChange={(e) => setProv(e.target.value as Provider)} aria-label={t('Provider')}>
                <option value="claude">Claude Code</option>
                <option value="codex">Codex</option>
              </select>
              <input placeholder={t('label, e.g. work')} value={label} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} aria-label={t('Account label')} autoFocus />
              <button className="btn go" onClick={add}>{t('Add')}</button>
            </div>
          ) : (
            <button className="mlink" onClick={() => setAdding(true)}>{t('+ Add an account')}</button>
          )}
        </div>
        <div className="mcol">
          <span className="lab">{t('Model')}</span>
          {cur && modelsOf(cur, latest).map((m) => (
            <button key={m.id} className={`mrow${sel?.accountId === cur.account.id && sel.model === m.id ? ' on' : ''}`} title={m.description} onClick={() => pick(cur.account.id, m.id)}>
              {m.label}
            </button>
          ))}
          {cur && !cur.models.length && <span className="mnone">{t('No models yet. Log in first.')}</span>}
          {behind && (
            <div className="mold">
              {t('{agent} {latest} is out, you have {have}. Newer models need it.', { agent: behind.provider === 'claude' ? 'Claude Code' : 'Codex', latest: behind.latest, have: behind.have })}
              <button className="mlink" onClick={() => { const pid = get().active; if (pid) { closePop(); void updateAgent(pid, behind.provider) } else toast(t('Open a project first: the update runs in one of its shell panes.')) }}>{t('Update now')}</button>
            </div>
          )}
        </div>
        <div className="mcol">
          <span className="lab">{t('Effort')}</span>
          {sel && selInfo?.efforts.map((e) => (
            <button key={e} className={`mrow${sel.effort === e ? ' on' : ''}`} onClick={() => pick(sel.accountId, sel.model, e)}>
              {effortLabel(e)}
            </button>
          ))}
        </div>
        {onWork && (
          <div className="mcol">
            <span className="lab">{t('Permissions')}</span>
            {WORK.map(([m, label, tip]) => (
              <button key={m} className={`mrow${m === wk ? ' on' : ''}`} title={tip} onClick={() => { setWk(m); onWork(m); done() }}>{label}</button>
            ))}
          </div>
        )}
      </div>
      <div className="mfoot">
        <span className="grow">{[selInfo?.description, WORK.find(([m]) => m === wk)?.[2]].filter(Boolean).join(' ')}</span>
        {onWork && <label title={t('Suggests how your prompt goes on as you type (Tab takes it), from Haiku or Codex Luna at their lowest effort')}><input type="checkbox" checked={complete} onChange={(e) => setPref({ autocomplete: e.target.checked })} /> {t('Autocomplete')}</label>}
        <label><input type="checkbox" checked={autoClose} onChange={(e) => {
          setAutoClose(e.target.checked)
          try {
            localStorage.setItem(CLOSE_KEY, e.target.checked ? '1' : '0')
          } catch {}
        }} /> {t('Close after selection')}</label>
      </div>
    </div>
  )
}
