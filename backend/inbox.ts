// The app's bell: what's waiting on you, newest first. Loops write to it; it keeps a week, at most 100.
import { randomUUID } from 'node:crypto'
import type { InboxItem } from '../shared/types'
import { send } from './chats'
import { load, save } from './store'

const WEEK = 7 * 86_400_000
const all = () => load<InboxItem[]>('inbox.json', []).filter((x) => Date.now() - x.at < WEEK)
const put = (list: InboxItem[]) => (save('inbox.json', list.slice(0, 100)), send('inbox', list.slice(0, 100)))

// a loop's notes once waited here to be kept for every loop; they stay in the loop's own memory now
export const listInbox = () => all().filter((x) => x.act !== 'fact')

/** A new item at the top; an older one about the same run gives way (only the latest state of a run is waiting on you). */
export function addInbox(x: Omit<InboxItem, 'id' | 'at'>) {
  put([{ ...x, id: randomUUID(), at: Date.now() }, ...all().filter((o) => !x.chatId || o.chatId !== x.chatId)])
}

/** Read one, or all ('' ). */
export const readInbox = (id: string) => put(all().map((x) => (!id || x.id === id ? { ...x, read: true } : x)))

/** The run's items are done with (it went on, or was stopped). */
export const clearRun = (chatId: string) => put(all().filter((x) => x.chatId !== chatId))
