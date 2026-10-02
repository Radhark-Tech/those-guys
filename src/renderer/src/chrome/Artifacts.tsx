import { useEffect, useState } from 'react'
import { call, OS } from '../api'
import { openInCode, revealChat } from '../state/actions'
import { get, toast } from '../state/store'
import { openMenu } from '../ui'
import type { Paste } from '../../../shared/types'

type Out = { name: string; ts: number }
const IMG = /\.(png|jpe?g|gif|webp|svg)$/i
const TEXT = /\.(txt|md|markdown|mdx|json|jsonl|csv|tsv|ya?ml|toml|xml|html?|css|[cm]?[jt]sx?|py|rb|go|rs|sh|sql|log|ini|env|diff|patch)$/i

/** Images pasted into this project's chats (.those-guys/pastes) and files agents saved (.those-guys/out), newest first. */
export function ArtifactsView({ pid }: { pid: string }) {
  const [items, setItems] = useState<(Paste | (Out & { out: true }))[] | null>(null)
  useEffect(() => {
    setItems(null)
    Promise.all([call('chats:pastes', pid), call('chats:out', pid)]).then(([ps, os]) =>
      setItems([...ps, ...os.map((o) => ({ ...o, out: true as const }))].sort((a, b) => b.ts - a.ts)),
    )
  }, [pid])

  if (!items) return <div className="view welcome" />
  const dir = `${get().projects.find((p) => p.id === pid)?.path}/.those-guys/out`
  const outs = items.filter((i) => 'out' in i).length
  return (
    <div className="view arts">
      <div className="tbar">
        <b>Artifacts</b><small>{items.length - outs} pasted · {outs} saved · .those-guys</small>
        <button className="btn" style={{ marginLeft: 'auto' }} title={dir} onClick={() => call('chats:openOutDir', pid)}>Open in {OS.files}</button>
        <button className="btn" title={dir} onClick={() => navigator.clipboard.writeText(dir).then(() => toast('Copied path'))}>Copy path</button>
      </div>
      {!items.length && <div className="welcome"><p>Images you paste into a chat, and files agents save to .those-guys/out, show up here.</p></div>}
      <div className="agrid">
        {items.map((p) => 'out' in p ? (
          <figure key={`out/${p.name}`}>
            {/\.html?$/i.test(p.name)
              ? <div className="afile" title={'Open in browser\nRight-click to open in Code'} onClick={() => call('chats:openOut', pid, p.name)}
                  onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, [
                    { label: 'Open in Browser', onClick: () => call('chats:openOut', pid, p.name) },
                    { label: 'Open in Code', onClick: () => openInCode(pid, `${dir}/${p.name}`) },
                  ]) }}>{p.name.split('.').pop()}</div>
              : IMG.test(p.name)
              ? <img src={`tg-asset://out/${pid}/${encodeURIComponent(p.name)}`} alt={p.name} title="Open" onClick={() => call('chats:openOut', pid, p.name)} />
              : TEXT.test(p.name)
                ? <div className="afile" title="Open in Code" onClick={() => openInCode(pid, `${dir}/${p.name}`)}>{p.name.split('.').pop()}</div>
                : <div className="afile" title="Open" onClick={() => call('chats:openOut', pid, p.name)}>{p.name.split('.').pop()}</div>}
            <figcaption>
              <em>{p.name}</em>
              <small>{new Date(p.ts).toLocaleString()}</small>
            </figcaption>
          </figure>
        ) : (
          <figure key={p.name}>
            <img src={`tg-asset://img/${p.name}`} alt={p.sent?.text || 'Pasted image'} title={`Open in ${OS.viewer}`} onClick={() => call('chats:openImage', p.name)} />
            <figcaption>
              {p.sent
                ? <button onClick={() => revealChat(pid, p.sent!.chatId)} title="Open the chat">{p.sent.title}<em>{p.sent.text}</em></button>
                : <em>Not sent</em>}
              <small>{new Date(p.ts).toLocaleString()}</small>
            </figcaption>
          </figure>
        ))}
      </div>
    </div>
  )
}
