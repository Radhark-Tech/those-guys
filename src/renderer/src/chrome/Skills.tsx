import { useEffect, useState } from 'react'
import { useApp, acctColor, acctIcon, acctName, toast } from '../state/store'
import { confirmDlg } from '../ui'
import { call, mod, kbd } from '../api'
import type { Skill } from '../../../shared/types'

/** Every account's skills (<home>/skills/<name>/SKILL.md), each one editable in place. */
export function SkillsView() {
  const accounts = useApp((s) => s.accounts)
  const [lists, setLists] = useState<Record<string, Skill[]>>({})
  const [sel, setSel] = useState<{ accountId: string; name: string } | null>(null)
  const [text, setText] = useState('')
  const [saved, setSaved] = useState('')
  const reload = () => Promise.all(accounts.map(async ({ account: a }) => [a.id, await call('skills:list', a.id)] as const)).then((e) => setLists(Object.fromEntries(e)))
  useEffect(() => {
    reload()
  }, [accounts])
  useEffect(() => {
    if (sel) call('skills:read', sel.accountId, sel.name).then((t) => { setText(t); setSaved(t) })
  }, [sel?.accountId, sel?.name])

  const dirty = !!sel && text !== saved
  const save = async () => {
    if (!sel || !dirty) return
    await call('skills:write', sel.accountId, sel.name, text)
    setSaved(text)
    toast(`Saved ${sel.name}.`)
    reload()
  }
  const del = (accountId: string, name: string) => confirmDlg({
    title: `Delete “${name}”?`,
    body: `Moves its folder to the Trash. ${acctName(accountId)} stops seeing it in new chats.`,
    yes: 'Delete skill',
    onYes: async () => {
      await call('skills:trash', accountId, name)
      if (sel?.accountId === accountId && sel.name === name) setSel(null)
      reload()
    },
  })
  const open = (accountId: string, name: string) => {
    if (dirty) return confirmDlg({ title: 'Discard your changes?', body: `${sel!.name} has unsaved edits.`, yes: 'Discard', onYes: () => setSel({ accountId, name }) })
    setSel({ accountId, name })
  }

  return (
    <div className="view skills">
      <nav className="slist" aria-label="Skills">
        <div className="shead"><b>Skills</b></div>
        <div className="sscroll">
          {accounts.map(({ account: a }) => (
            <div key={a.id} className="sgroup">
              <div className="sh"><span style={{ color: `var(${acctColor(a.id)})` }}>{acctIcon(a.id)}</span> {acctName(a.id)}</div>
              {(lists[a.id] ?? []).map((k) => (
                <button key={k.name} className="sess" aria-current={sel?.accountId === a.id && sel.name === k.name} onClick={() => open(a.id, k.name)} title={k.description}>
                  <span className="nm">{k.name}{k.description && <em>{k.description}</em>}</span>
                  <span className="x" role="button" aria-label={`Delete ${k.name}`} onClick={(e) => { e.stopPropagation(); del(a.id, k.name) }}>×</span>
                </button>
              ))}
              {lists[a.id]?.length === 0 && <p className="sempty">No skills.</p>}
            </div>
          ))}
          {!accounts.length && <p className="sempty">No accounts yet.</p>}
        </div>
      </nav>
      {sel ? (
        <div className="skedit">
          <div className="tbar">
            <b>{sel.name}</b><small>{acctName(sel.accountId)} · SKILL.md{dirty && ' · edited'}</small>
            <span className="grow" />
            <button className="tb" onClick={() => del(sel.accountId, sel.name)}>Delete</button>
            <button className="tb" disabled={!dirty} onClick={save}>Save <kbd>{kbd('⌘S')}</kbd></button>
          </div>
          <textarea value={text} spellCheck={false} aria-label="SKILL.md" onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (mod(e) && e.key.toLowerCase() === 's') { e.preventDefault(); save() } }} />
        </div>
      ) : <div className="welcome"><p>Pick a skill to edit it.</p></div>}
    </div>
  )
}
