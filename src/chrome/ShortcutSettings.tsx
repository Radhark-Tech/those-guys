import { useLayoutEffect, useState } from 'react'
import { binding, chord, conflict, ids, shortcuts, type Shortcut } from '../../shared/shortcuts'
import { keysFor } from '../../shared/os'
import { t } from '../../shared/i18n'
import { isWin, canDictate } from '../api'
import { captureKeys } from '../shortcuts'

const groups = [...new Set(ids.map(id => shortcuts[id][0]))]
export function ShortcutSettings({ value, save, editor }: { value: Record<string, string>; save: (v: Record<string, string>) => Promise<void>; editor: () => void }) {
  const [query, search] = useState('')
  const [active, record] = useState<Shortcut>()
  const [error, warn] = useState('')
  const [changed, filter] = useState(false)
  const [reset, confirm] = useState(false)
  const matches = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase())
  const update = (next: Record<string, string>) => {
    record(undefined)
    warn('')
    confirm(false)
    void save(next).catch(() => warn(t('Could not save shortcuts.')))
  }
  function assign(id: Shortcut, key: string) {
    const other = conflict(value, id, key, isWin)
    if (other) return warn(t('Already assigned to {action}. Clear that shortcut first.', { action: t(shortcuts[other][1]) }))
    const next = { ...value, [id]: key }
    if (key === shortcuts[id][2]) delete next[id]
    update(next)
  }
  useLayoutEffect(() => {
    if (!active) return
    return captureKeys(e => {
      if (e.key === 'Escape') { record(undefined); warn(''); return }
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return
      const key = chord(e, isWin)
      const [group,, def] = shortcuts[active]
      const plain = group === 'Tasks' || (group === 'Review' && !def.includes('⌘')) || active === 'play'
      if (!key || (!plain && !/[⌃⌥⌘]/.test(key) && !/^F\d+$/.test(key) && key !== def))
        return warn(t('Include a modifier or use a function key.'))
      if (['⌘Q', '⌘X', '⌘V', '⌘C', '⌘Z', '⇧⌘Z', '⌘A', '⌘H', '⌘M', '⌃⌘F'].includes(key) || (group === 'Tasks' && key === 'G'))
        return warn(t('This shortcut is reserved. Try another.'))
      assign(active, key)
    })
  })
  const rows = ids.filter(id => {
    if (!canDictate && ['dictate', 'clear'].includes(id) || isWin && id === 'reload') return false
    const [group, label] = shortcuts[id]
    return (!changed || id in value) && [t(group), t(label), keysFor(binding(value, id), isWin)].some(matches)
  })
  const snap = canDictate && (!changed || 'snapshot' in value) && matches(t('Capture a screenshot'))
  return <div className="shortcuts">
    <div className="keytools">
      <input className="onbin" type="search" aria-label={t('Search shortcuts')} placeholder={t('Search shortcuts')} value={query} onChange={e => search(e.target.value)} />
      <button className="btn" aria-pressed={changed} onClick={() => filter(!changed)}>{t('Modified')}</button>
      <button className="btn ghost" disabled={!Object.keys(value).length} onBlur={() => confirm(false)} onClick={() => reset ? (filter(false), update({})) : confirm(true)}>{reset ? t('Confirm reset') : t('Reset all')}</button>
    </div>
    <p>{t('Select a shortcut and press new keys. Esc cancels.')} <button className="link" onClick={editor}>{t('Editor keybindings')}</button></p>
    {error && <div className="wban warn" role="alert">{error}</div>}
    {!rows.length && !snap && <p>{t('No matching shortcuts')}</p>}
    {groups.map(group => {
      const list = rows.filter(id => shortcuts[id][0] === group)
      return list.length > 0 && <section key={group}>
        <h4>{t(group)}</h4>
        {list.map(id => {
          const [, label, def] = shortcuts[id], key = binding(value, id)
          return <div className="keyrow" key={id}>
            <span>{t(label)}</span>
            <button className="keycap" aria-pressed={active === id} aria-label={t('Change shortcut for {action}', { action: t(label) })} title={keysFor(def, isWin)}
              onBlur={() => { if (active === id) { record(undefined); warn('') } }}
              onClick={e => { e.currentTarget.focus(); warn(''); record(id === active ? undefined : id) }}>
              {active === id ? t('Press keys…') : keysFor(key, isWin) || t('Unassigned')}
            </button>
            <button className="keyedit" disabled={!key} title={t('Clear shortcut')} aria-label={t('Clear {action}', { action: t(label) })} onClick={() => assign(id, '')}>×</button>
            <button className="keyedit" disabled={!(id in value)} title={t('Reset shortcut')} aria-label={t('Reset {action}', { action: t(label) })} onClick={() => assign(id, def)}>↺</button>
          </div>
        })}
      </section>
    })}
    {snap && <section><h4>{t('Global')}</h4>
      <label className="keyrow"><span>{t('Capture a screenshot')}</span>
        <select value={value.snapshot ?? 'command'} onChange={e => {
          const next = { ...value, snapshot: e.target.value }
          if (next.snapshot === 'command') Reflect.deleteProperty(next, 'snapshot')
          update(next)
        }}>
          <option value="command">{t('Both Command keys')}</option><option value="option">{t('Both Option keys')}</option>
          <option value="shift">{t('Both Shift keys')}</option><option value="control">{t('Both Control keys')}</option><option value="">{t('Off')}</option>
        </select>
      </label></section>}
  </div>
}
