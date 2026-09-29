import { useEffect, useState } from 'react'
import { call } from '../api'
import { revealChat } from '../state/actions'
import type { Paste } from '../../../shared/types'

/** Images pasted into this project's chats (<repo>/.those-guys/pastes), newest first. */
export function ArtifactsView({ pid }: { pid: string }) {
  const [items, setItems] = useState<Paste[] | null>(null)
  useEffect(() => {
    setItems(null)
    call('chats:pastes', pid).then(setItems)
  }, [pid])

  if (!items) return <div className="view welcome" />
  if (!items.length) return <div className="view welcome"><p>Images you paste into a chat show up here.</p></div>
  return (
    <div className="view arts">
      <div className="tbar"><b>Artifacts</b><small>{items.length} pasted · .those-guys/pastes</small></div>
      <div className="agrid">
        {items.map((p) => (
          <figure key={p.name}>
            <img src={`tg-asset://img/${p.name}`} alt={p.sent?.text || 'Pasted image'} title="Open in Preview" onClick={() => call('chats:openImage', p.name)} />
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
