import { beforeEach, expect, it, vi } from 'vitest'
import type { ModelChoice } from '../../shared/types'
const { call, createChat, toast } = vi.hoisted(() => ({ call: vi.fn(), createChat: vi.fn(), toast: vi.fn() }))
vi.mock('../api', () => ({ call, errText: (e: Error) => e.message }))
vi.mock('../state/store', () => ({ toast, get: () => ({ deskFolder: 'all', deskCols: [] }) }))
vi.mock('../state/actions', () => ({ newDeskChat: createChat }))
import { useDeskDraft, setDeskDraft, addDeskFiles, pickDeskFiles, addDeskStarter, submitDeskDraft } from './draft'
const model: ModelChoice = { accountId: 'a', model: 'm', effort: 'medium' }
const pending = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
beforeEach(() => {
  vi.resetAllMocks()
  setDeskDraft({ text: '', imgs: [], atts: [], uploads: 0, sending: false })
})
it('preserves existing text when a starter is chosen', () => {
  setDeskDraft({ text: 'My question' })
  addDeskStarter('Research this: ')
  expect(useDeskDraft.getState().text).toBe('My question\n\nResearch this: ')
})
it('blocks send while an attachment is loading and appends it to the latest draft', async () => {
  const bytes = pending<ArrayBuffer>()
  const file = { name: 'data.csv', size: 3, type: 'text/csv', arrayBuffer: () => bytes.promise } as File
  setDeskDraft({ text: 'Before upload' })
  call.mockResolvedValue('.those-guys/pastes/drop/data.csv')
  const upload = addDeskFiles([file])
  expect(useDeskDraft.getState().uploads).toBe(1)
  await submitDeskDraft(model)
  expect(createChat).not.toHaveBeenCalled()
  setDeskDraft({ text: 'Edited while uploading' })
  bytes.resolve(new ArrayBuffer(3))
  await upload
  expect(useDeskDraft.getState()).toMatchObject({ uploads: 0, text: 'Edited while uploading .those-guys/pastes/drop/data.csv ' })
})
it('tracks all simultaneous uploads, including an image that finishes after leaving the composer', async () => {
  const image = pending<string>(), file = pending<string>()
  call.mockImplementation((name) => name === 'chats:image' ? image.promise : file.promise)
  const uploads = [
    addDeskFiles([new File(['image'], 'pic.png', { type: 'image/png' })]),
    addDeskFiles([new File(['csv'], 'data.csv', { type: 'text/csv' })]),
  ]
  expect(useDeskDraft.getState().uploads).toBe(2)
  image.resolve('quick/pic.png')
  await uploads[0]
  expect(useDeskDraft.getState()).toMatchObject({ uploads: 1, imgs: ['quick/pic.png'] })
  await submitDeskDraft(model)
  expect(createChat).not.toHaveBeenCalled()
  file.resolve('input.csv')
  await uploads[1]
  expect(useDeskDraft.getState().uploads).toBe(0)
})
it('creates and sends only once when Send is pressed twice before creation completes', async () => {
  const chat = pending<string>()
  createChat.mockReturnValue(chat.promise)
  call.mockResolvedValue(undefined)
  setDeskDraft({ text: 'Question', imgs: ['quick/pic.png'], atts: [{ key: 'p:repo', label: 'Repo', dir: '/repo', text: 'Read repo' }] })
  const first = submitDeskDraft(model)
  await submitDeskDraft(model)
  expect(createChat).toHaveBeenCalledTimes(1)
  expect(useDeskDraft.getState().sending).toBe(true)
  chat.resolve('chat-id')
  await first
  expect(call).toHaveBeenCalledWith('desk:sources', 'chat-id', [{ key: 'p:repo', label: 'Repo', dir: '/repo', text: 'Read repo' }])
  expect(call).toHaveBeenCalledWith('chats:send', 'chat-id', 'Question', ['quick/pic.png'])
  expect(useDeskDraft.getState()).toMatchObject({ text: '', imgs: [], atts: [], sending: false })
})
it('keeps the draft and attachments when sending fails, and lets the user retry', async () => {
  createChat.mockResolvedValue('chat-id')
  call.mockRejectedValue(new Error('Could not send'))
  setDeskDraft({ text: 'Keep this', imgs: ['quick/pic.png'] })
  await submitDeskDraft(model)
  expect(useDeskDraft.getState()).toMatchObject({ text: 'Keep this', imgs: ['quick/pic.png'], sending: false })
  expect(toast).toHaveBeenCalledWith('Could not send')
})
it('releases the upload guard and reports a failed file without adding a broken attachment', async () => {
  call.mockRejectedValue(new Error('Disk full'))
  await addDeskFiles([new File(['csv'], 'data.csv', { type: 'text/csv' })])
  expect(useDeskDraft.getState()).toMatchObject({ text: '', uploads: 0 })
  expect(toast).toHaveBeenCalledWith('Disk full')
})
it('blocks submission during a native file picker and keeps its results in the draft', async () => {
  const picked = pending<{ images: string[]; paths: string[]; big: string[] }>()
  call.mockReturnValue(picked.promise)
  setDeskDraft({ text: 'Question' })
  const upload = pickDeskFiles()
  await submitDeskDraft(model)
  expect(createChat).not.toHaveBeenCalled()
  picked.resolve({ images: ['quick/pic.png'], paths: [], big: [] })
  await upload
  expect(useDeskDraft.getState()).toMatchObject({ text: 'Question', imgs: ['quick/pic.png'], uploads: 0 })
})
