import { beforeEach, expect, it, vi } from 'vitest'
const { call, code, viewer } = vi.hoisted(() => ({ call: vi.fn(), code: vi.fn(), viewer: vi.fn() }))
vi.mock('../api', () => ({ call }))
vi.mock('../state/actions', () => ({ openInCode: code }))
vi.mock('../ui', () => ({ viewImages: viewer }))
import { downloadFile, openChatFile, resolveDeskFile } from './fileLinks'

beforeEach(() => vi.resetAllMocks())
it('opens generated images in the image viewer, without opening Code', async () => {
  call.mockResolvedValue({ ok: true, value: new Uint8Array([0, 255, 128]) })
  await openChatFile('quick', '/desk/.those-guys/out/chat/image.PNG')
  expect(viewer).toHaveBeenCalledWith([{ src: 'data:image/png;base64,AP+A', alt: 'image.PNG' }])
  expect(code).not.toHaveBeenCalled()
})
it('saves ZIP bytes through the native save dialog, without decoding as text', async () => {
  const bytes = new Uint8Array([80, 75, 0, 255])
  call.mockResolvedValueOnce({ ok: true, value: bytes }).mockResolvedValueOnce(false)
  expect(await openChatFile('quick', '/desk/export.ZIP')).toBe(false)
  expect(call).toHaveBeenLastCalledWith('files:saveCopy', 'export.ZIP', bytes)
  expect(code).not.toHaveBeenCalled()
})
it('keeps source links opening at their line in Code', async () => {
  await openChatFile('project', '/repo/main.ts', 12)
  expect(code).toHaveBeenCalledWith('project', '/repo/main.ts', 12)
  expect(call).not.toHaveBeenCalled()
})
it('reports unreadable attachments before offering a save dialog', async () => {
  call.mockResolvedValue({ ok: false, message: 'File not found' })
  await expect(downloadFile('/desk/missing.zip')).rejects.toThrow('File not found')
  expect(call).toHaveBeenCalledTimes(1)
})

it.each(['pdf', 'docx', 'xlsx', 'pptx', 'mp4', 'mp3'])('downloads Desk %s attachments instead of opening Code', async (ext) => {
  const bytes = new Uint8Array([0, 255, 128])
  call.mockResolvedValueOnce({ ok: true, value: bytes }).mockResolvedValueOnce(true)
  await openChatFile('quick', `/desk/export.${ext}`)
  expect(call).toHaveBeenLastCalledWith('files:saveCopy', `export.${ext}`, bytes)
  expect(code).not.toHaveBeenCalled()
})

it('resolves a relative Desk output in its originating chat before a same-named root file', async () => {
  call.mockImplementation(async (name, path) => name === 'desk:dir' ? '/desk' : { ok: path === '/desk/.those-guys/out/oldchat1/report.pdf' || path === '/desk/report.pdf' })
  await expect(resolveDeskFile('report.pdf', 'oldchat1-full-id')).resolves.toBe('/desk/.those-guys/out/oldchat1/report.pdf')
  expect(call).not.toHaveBeenCalledWith('fsp:probe', '/desk/report.pdf')
})
it('resolves relative pasted files and shared outputs without a chat cwd', async () => {
  call.mockImplementation(async (name, path) => name === 'desk:dir' ? '/desk' : { ok: path === '/desk/.those-guys/pastes/drop/input.csv' || path === '/desk/.those-guys/out/legacy.pdf' })
  await expect(resolveDeskFile('.those-guys/pastes/drop/input.csv', 'chat1234')).resolves.toBe('/desk/.those-guys/pastes/drop/input.csv')
  await expect(resolveDeskFile('legacy.pdf', 'chat1234')).resolves.toBe('/desk/.those-guys/out/legacy.pdf')
})
it('keeps absolute paths and never substitutes another chat’s same-named output', async () => {
  await expect(resolveDeskFile('/elsewhere/report.pdf', 'chat1234')).resolves.toBe('/elsewhere/report.pdf')
  expect(call).not.toHaveBeenCalled()
  call.mockImplementation(async (name, path) => name === 'desk:dir' ? '/desk' : { ok: path === '/desk/.those-guys/out/other123/report.pdf' })
  await expect(resolveDeskFile('report.pdf', 'chat1234')).rejects.toThrow("report.pdf doesn't exist yet")
})
