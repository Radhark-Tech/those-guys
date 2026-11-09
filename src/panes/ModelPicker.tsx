import { useEffect, useState } from 'react'
import { AgentLogo } from './AgentMark'
import { useApp, acct, acctName, acctLogo, acctColor, effortLabel, toast, get, pickedModels, setPickedModels, shownModels } from '../state/store'
import { closePop, openMenu, confirmDlg } from '../ui'
import { call, isWin } from '../api'
import { addPane, refreshAccounts, updateAgent } from '../state/actions'
import { AGENT_NAME, type ModelChoice, type ModelInfo, type PermissionMode, type Provider } from '../../shared/types'
import { t } from '../../shared/i18n'
import { envCmd } from '../../shared/os'
import { setPref, useAutocomplete } from '../chrome/Onboarding'

const WORK: [PermissionMode, string, string][] = [
  ['default', t('Ask before edits'), t('Build asks before each edit or command.')],
  ['acceptEdits', t('Auto-approve edits'), t('Build edits files without asking; commands still ask.')],
  ['auto', t('Auto'), t('Claude approves safe actions itself and asks only for risky ones. Codex asks only to leave its sandbox. OpenCode runs everything. Antigravity uses its own auto mode where your Google plan has it.')],
  ['dontAsk', t("Don't ask"), t('Never asks: only what your saved rules allow runs, the rest is denied. For unattended runs.')],
  ['bypassPermissions', t('Bypass permissions'), t('Runs everything without asking, outside the project too. Only in folders you trust.')],
]
/** Auto in the footer: only what it does on the picked agent. */
const AUTO: Record<Provider, string> = {
  claude: t('Claude approves safe actions itself and asks only for risky ones.'),
  codex: t('Codex asks only to leave its sandbox.'),
  opencode: t('OpenCode runs everything.'),
  antigravity: t('Antigravity uses its own auto mode where your Google plan has it.'),
}
const CLOSE_KEY = 'tg.pickClose'
const PROVIDERS: [Provider, string][] = [
  ['claude', t('Another Claude login, like work or personal, with its own settings')],
  ['codex', t('Another ChatGPT login for Codex')],
  ['opencode', t("Models from 75+ providers you log into, or OpenCode's free ones")],
  ['antigravity', t("Google's agent: Gemini, Claude and GPT-OSS models on your Google sign-in")],
]
const Ic = ({ d }: { d: string }) => <svg className="mico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const PLUS = 'M12 5v14M5 12h14'
const BACK = 'M15 6l-6 6 6 6'
const ARROW = 'M5 12h14M13 6l6 6-6 6'
const KEY = 'M12.5 11.5L20 4M17 7l3 3M15 9l2 2M8 20a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'
/** What a permission mode does on Antigravity, which can't ask mid-turn: a tag on its row, and its hover. */
const AGY_WORK: Partial<Record<PermissionMode, [string, string]>> = {
  default: [t('after turn'), t('Build stops before each edit or command. On Antigravity that happens after the turn: the skipped actions are listed for you to approve and rerun.')],
  acceptEdits: [t('may block'), t("agy's accept-edits mode sometimes still blocks a write. Anything it skips shows up in the end-of-turn list.")],
}

type Entry = ReturnType<typeof get>['accounts'][number]
/** With `latest`, each agent's list starts with Default: whatever model the agent itself picks, so it never expires. */
const modelsOf = (a: Entry | undefined, latest?: boolean): ModelInfo[] => {
  if (!a) return []
  const def = a.models.find((m) => m.id === a.default) ?? a.models[0]
  return latest && def ? [{ ...def, id: 'default', label: t('Default · {model}', { model: def.label }), description: t("Follows {agent}'s default model, so it keeps working when models are retired.", { agent: AGENT_NAME[a.account.provider] }) }, ...a.models] : a.models
}

/** One column per choice (agent, model, effort, permissions); each click applies at once. Build/Plan/Review stays in the composer. */
export function ModelPicker({ value, onPick, work, onWork, latest, lead, readOnly }: { value: ModelChoice | null; onPick: (m: ModelChoice) => void; work?: PermissionMode; onWork?: (m: PermissionMode) => void; latest?: boolean; lead?: boolean; readOnly?: boolean }) {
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
  // a sheet over the Model, Effort and Permissions columns: adding an account, or models to an OpenCode one
  const [sheet, setSheet] = useState<'account' | 'models' | null>(accounts.length ? null : 'account')
  const [sheetFor, setSheetFor] = useState<string>() // the OpenCode account models are being added to; hovering another doesn't change it
  useEffect(() => {
    if (!sheet) return
    // Esc folds the sheet first, the picker on the next one
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), setSheet(null))
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [sheet])
  const [prov, setProv] = useState<Provider>('claude')
  // what's known now, then what each CLI offers (one logged in or updated meanwhile): accounts:changed brings it in
  useEffect(() => {
    void refreshAccounts()
    void call('accounts:refresh')
  }, [])
  const hasAgy = accounts.some((a) => a.account.provider === 'antigravity')
  const [noAuto, setNoAuto] = useState(false) // Google left agy's auto mode off for this sign-in
  useEffect(() => {
    if (hasAgy) void call('antigravity:noAuto').then(setNoAuto, () => {})
  }, [hasAgy])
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

  const [, redraw] = useState(0)
  /** What the model column lists: the Default row, then the account's shown models (OpenCode lists only those picked). */
  const listOf = (a: Entry | undefined) => {
    const shown = a ? shownModels(a, sel?.accountId === a.account.id ? sel.model : undefined) : []
    return modelsOf(a, latest).filter((m) => m.id === 'default' || shown.some((x) => x.id === m.id))
  }
  const toggleModel = (accountId: string, id: string) => {
    const on = pickedModels(accountId)
    setPickedModels(accountId, on.includes(id) ? on.filter((x) => x !== id) : [...on, id])
    redraw((n) => n + 1)
  }
  /** OpenCode's own login flow, in a shell pane: pick a provider, paste its key. Its models come in when the picker next opens. */
  const login = async (a: Entry['account']) => {
    const pid = get().active
    if (!pid) return toast(t('Open a project first: the login runs in one of its shell panes.'))
    closePop()
    await addPane(pid, 'shell', { cmd: envCmd(a.configDir ? { XDG_DATA_HOME: a.configDir } : {}, 'opencode auth login', isWin), name: `log in · ${acctName(a.id)}` })
  }

  const cur = accounts.find((a) => a.account.id === hi)
  const oc = accounts.find((a) => a.account.id === sheetFor && a.account.provider === 'opencode')
  const behind = outdated.find((o) => o.provider === cur?.account.provider)
  const info = (m: ModelChoice | null) => modelsOf(get().accounts.find((a) => a.account.id === m?.accountId), latest).find((x) => x.id === m?.model)
  const selInfo = info(sel)
  const selProvider = sel && acct(sel.accountId)?.account.provider
  const selAgy = selProvider === 'antigravity'
  const done = () => autoClose && closePop()
  const pick = (accountId: string, model: string, effort = sel?.effort ?? 'high', ultracode = !!sel?.ultracode) => {
    const efforts = info({ accountId, model, effort })?.efforts ?? []
    const m: ModelChoice = { accountId, model, effort: efforts.includes(effort) ? effort : efforts.includes('high') ? 'high' : efforts.at(-1) ?? effort }
    if (ultracode && sel?.accountId === accountId) m.ultracode = true // stays on while the same Claude account changes model or effort
    setSel(m)
    onPick(m)
    done()
  }
  const reconnectAgy = async () => {
    const pid = get().active
    if (!pid) return toast(t('Open a project first: the login runs in one of its shell panes.'))
    const { account, loginCmd } = await call('accounts:add', 'antigravity', 'default', pid)
    closePop()
    await addPane(pid, 'shell', { cmd: loginCmd, name: `log in · ${account.label}` })
  }
  const add = async () => {
    const pid = get().active
    const { account, loginCmd } = await call('accounts:add', prov, label || (prov === 'claude' ? 'work' : prov === 'codex' ? 'personal' : 'default'), pid || undefined)
    await refreshAccounts()
    closePop()
    if (pid) await addPane(pid, 'shell', { cmd: loginCmd, name: `log in · ${account.label}` })
    toast(t('Log in to {account} in the new pane. Its models show up here after that.', { account: acctName(account.id) }))
  }
  const bars = (id: string) =>
    (['five_hour', 'seven_day'] as const).map((k) => {
      const u = limits[`${id}:${k}`]?.utilization
      if (u == null) return null
      const used = Math.min(100, Math.round(u * 100)) // as used, like the status bar's
      return (
        <span key={k} className={`ubar${used > 70 ? ' hot' : ''}`} style={{ ['--v' as any]: `${used}%` }}>
          <small>{k === 'five_hour' ? t('5 hours') : t('Weekly')}</small><small>{t('{n}% used', { n: used })}</small><em />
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
            const models = listOf(entry)
            const on = sel?.accountId === a.id
            const agy = a.provider === 'antigravity'
            const off = (lead || readOnly) && agy // agy takes no per-run MCP server, so no crew tools, and has no way to stop edits
            return (
              <div key={a.id}>
                <button className={`arow${a.id === hi ? ' hi' : ''}${on ? ' on' : ''}`} style={{ ['--c' as any]: `var(${acctColor(a.id)})` }} aria-disabled={off || undefined}
                  title={off ? readOnly ? t("Antigravity can't do read-only work: it has no way to stop edits.") : t('An orchestrator runs the crew tools through a per-run MCP server. agy can only add MCP servers globally, so it can join a team but not lead one.') : undefined}
                  onMouseEnter={() => !off && setHi(a.id)} onClick={() => { if (renaming === a.id || off) return; if (sheet === 'models' && sheetFor !== a.id) setSheet(null); setHi(a.id); if (!on && models[0]) pick(a.id, models[0].id) }}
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
                  {off && <span className="why">{readOnly ? t('no read-only') : t("can't lead a team")}</span>}
                  <span className="ck">{on ? '✓' : ''}</span>
                </button>
                {on && (agy ? <span className="nobar">{t("No usage numbers: agy doesn't report limits or cost")}</span> : bars(a.id))}
              </div>
            )
          })}
          <button className={`mghost${sheet === 'account' ? ' on' : ''}`} onClick={() => setSheet(sheet === 'account' ? null : 'account')}>
            <span className="gtile"><Ic d={PLUS} /></span><span>{t('Add an account')}</span>
          </button>
        </div>
        {sheet === 'account' ? (
          <div className="msheet">
            <div className="msh"><button className="mback" onClick={() => setSheet(null)} aria-label={t('Back')}><Ic d={BACK} /></button><b>{t('Add an account')}</b></div>
            <div className="maccts">
              {PROVIDERS.map(([p, blurb]) => p === 'antigravity' && hasAgy ? ( // agy signs in one Google account per user
                <div key={p} className="macct" role="button" tabIndex={0} onClick={() => void reconnectAgy()} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void reconnectAgy() } }} title={t('Log in')}>
                  <span className="mlogo"><AgentLogo provider={p} /></span>
                  <b>{AGENT_NAME[p]}</b>
                  <small>{t('Log in')}</small>
                </div>
              ) : (
                <div key={p} className={`macct${prov === p ? ' on' : ''}`} style={{ ['--c' as any]: `var(--${p})` }} role="radio" aria-checked={prov === p} tabIndex={0} onClick={() => setProv(p)} onKeyDown={(e) => e.target === e.currentTarget && e.key === 'Enter' && setProv(p)}>
                  <span className="mlogo"><AgentLogo provider={p} /></span>
                  <b>{AGENT_NAME[p]}</b>
                  <small>{blurb}</small>
                  {prov === p && (
                    <div className="mform">
                      <input placeholder={t('Label, e.g. work')} value={label} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} aria-label={t('Account label')} autoFocus />
                      <button className="btn go" onClick={add}>{t('Log in')}<Ic d={ARROW} /></button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : sheet === 'models' && oc ? (
          <div className="msheet">
            <div className="msh"><button className="mback" onClick={() => setSheet(null)} aria-label={t('Back')}><Ic d={BACK} /></button><span className="ag">{acctLogo(oc.account.id)}</span><b>{t('Add models to {account}', { account: acctName(oc.account.id) })}</b></div>
            <div className="mhalves">
              <div className="mhalf">
                <span className="lab">{t('Your own providers')}</span>
                <button className="mbig" onClick={() => login(oc.account)}>
                  <span className="mbi"><Ic d={KEY} /></span>
                  <span className="mbt"><b>{t('Log in to a provider')}</b><small>{t('OpenCode asks which one (Anthropic, OpenAI, OpenRouter, 75+) and for its key, in a shell pane. Its models show up here after.')}</small></span>
                </button>
                {oc.models.some((m) => !m.free) && <span className="lab">{t('Logged in')}</span>}
                {[...new Set(oc.models.filter((m) => !m.free).map((m) => m.description))].map((p) => {
                  return <div key={p}>
                    <span className="lab">{p}</span>
                    {oc.models.filter((m) => !m.free && m.description === p).map((m) => {
                      const on = pickedModels(oc.account.id).includes(m.id)
                      return (
                        <button key={m.id} className={`mrow fr${on ? ' lit' : ''}`} role="switch" aria-checked={on} onClick={() => toggleModel(oc.account.id, m.id)}>
                          {m.label}<span className="mswitch"><i /></span>
                        </button>
                      )
                    })}
                  </div>
                })}
              </div>
              <div className="mhalf">
                <span className="lab">{t('Free from OpenCode · shown in the list when on')}</span>
                {oc.models.filter((m) => m.free).map((m) => {
                  const on = pickedModels(oc.account.id).includes(m.id)
                  return (
                    <button key={m.id} className={`mrow fr${on ? ' lit' : ''}`} role="switch" aria-checked={on} onClick={() => toggleModel(oc.account.id, m.id)}>
                      {m.label}<span className="mswitch"><i /></span>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        ) : (<>
        <div className="mcol">
          <span className="lab">{t('Model')}</span>
          {cur && listOf(cur).map((m) => (
            <button key={m.id} className={`mrow${sel?.accountId === cur.account.id && sel.model === m.id ? ' on' : ''}`} title={m.description} onClick={() => pick(cur.account.id, m.id)}>
              {m.label}
            </button>
          ))}
          {cur && !cur.models.length && <span className="mnone">{t('No models yet. Log in first.')}</span>}
          {behind && (
            <div className="mold">
              {t('{agent} {latest} is out, you have {have}. Newer models need it.', { agent: AGENT_NAME[behind.provider], latest: behind.latest, have: behind.have })}
              <button className="mlink" onClick={() => { const pid = get().active; if (pid) { closePop(); void updateAgent(pid, behind.provider) } else toast(t('Open a project first: the update runs in one of its shell panes.')) }}>{t('Update now')}</button>
            </div>
          )}
          {cur?.account.provider === 'opencode' && (
            <button className="mghost sm" onClick={() => { setSheetFor(cur.account.id); setSheet('models') }}>
              <span className="gtile"><Ic d={PLUS} /></span><span className="gt"><span>{t('Add models')}</span><small>{t('log in, or pick free ones')}</small></span>
            </button>
          )}
        </div>
        <div className="mcol">
          <span className="lab">{t('Effort')}</span>
          {sel && selInfo?.efforts.map((e) => (
            <button key={e} className={`mrow${sel.effort === e ? ' on' : ''}`} onClick={() => pick(sel.accountId, sel.model, e)}>
              {effortLabel(e)}
            </button>
          ))}
          {sel && acct(sel.accountId)?.account.provider === 'claude' && (
            <button className={`mrow ucr${sel.ultracode ? ' lit' : ''}`} role="switch" aria-checked={!!sel.ultracode} onClick={() => pick(sel.accountId, sel.model, sel.effort, !sel.ultracode)}>
              <span className="ucb"><b>Ultracode</b><small>{t('Runs each task as a workflow of agents. Slower, about 4× the tokens: for the hardest tasks.')}</small></span>
              <span className="mswitch"><i /></span>
            </button>
          )}
        </div>
        {onWork && (
          <div className="mcol">
            <span className="lab">{t('Permissions')}</span>
            {WORK.filter(([m]) => !(selAgy && noAuto && m === 'auto')).map(([m, label, tip]) => {
              const on = m === (selAgy && noAuto && wk === 'auto' ? 'default' : wk) // the chat keeps Auto for other agents; agy runs its default
              const tag = selAgy ? AGY_WORK[m] : undefined
              return (
                <button key={m} className={`mrow${on ? ' on' : ''}${m === 'bypassPermissions' ? ' danger' : ''}`}
                  title={tag?.[1] ?? tip} onClick={() => {
                  const go = () => { setWk(m); onWork(m); done() }
                  if (m !== 'bypassPermissions' || on) return go()
                  confirmDlg({ title: t('Bypass permissions?'), body: t('The agent runs every command and edit without asking, including outside this project. Use it only in folders you trust.'), yes: t('Bypass permissions'), onYes: go })
                }}>{label}{tag && <span className="tag">{tag[0]}</span>}</button>
              )
            })}
          </div>
        )}
        </>)}
      </div>
      <div className="mfoot">
        <span className="grow">{[selInfo?.description, (selAgy && (wk === 'default' || (wk === 'auto' && noAuto)) ? AGY_WORK.default![1] : (wk === 'auto' && selProvider ? AUTO[selProvider] : WORK.find(([m]) => m === wk)?.[2]))].filter(Boolean).join(' ')}</span>
        {onWork && selAgy && <label className="off" title={t("Ghost text comes from Haiku or Codex Luna. There's no Antigravity model for it yet.")}><input type="checkbox" checked={false} disabled /> {t('Autocomplete')}</label>}
        {onWork && !selAgy && <label title={t('Suggests how your prompt goes on as you type (Tab takes it), from Haiku or Codex Luna at their lowest effort')}><input type="checkbox" checked={complete} onChange={(e) => setPref({ autocomplete: e.target.checked })} /> {t('Autocomplete')}</label>}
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
