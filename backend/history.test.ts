import { describe, it, expect, vi } from 'vitest'
vi.mock('../sidecar/host', () => ({ app: {}, Window: {}, notify: () => {}, desktop: {} }))
vi.mock('./accounts', () => ({ listAccounts: () => [] }))
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseClaude, parseCodex, parseOpencode, scan } from './history'

const j = (o: object) => JSON.stringify(o)

describe('history parsers', () => {
  it('reads a Claude Code session: prompts and replies, no hooks or tool results', () => {
    const lines = [
      j({ type: 'queue-operation', sessionId: 's1' }),
      j({ type: 'user', isMeta: true, cwd: '/p/etop', sessionId: 's1', message: { content: '<command-name>/clear</command-name>' } }),
      j({ type: 'user', cwd: '/p/etop', sessionId: 's1', timestamp: '2026-09-28T17:49:38Z', message: { content: [{ type: 'text', text: 'lets plan a small game' }] } }),
      j({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: '' }] } }),
      j({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }),
      j({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Sure, what genre?' }] } }),
      '{"torn',
    ]
    const p = parseClaude(lines, 'claude-default')!
    expect(p).toMatchObject({ cwd: '/p/etop', sessionId: 's1', model: 'claude-opus-5-5', title: 'lets plan a small game' })
    expect(p.entries.map((e) => e.t)).toEqual(['user', 'turn_start', 'text', 'turn_end'])
  })

  it('reads a Codex rollout from its completed items', () => {
    const lines = [
      j({ type: 'session_meta', payload: { id: 'c1', cwd: '/p/api' } }),
      j({ type: 'turn_context', payload: { model: 'gpt-6-astra' } }),
      j({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context/>' }] } }),
      j({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'explain the audio flow' }] } } }),
      j({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'Looking…' }] } } }),
      j({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'It uses STT.' }] } } }),
    ]
    const p = parseCodex(lines, 'codex-default')!
    expect(p).toMatchObject({ cwd: '/p/api', sessionId: 'c1', model: 'gpt-6-astra', title: 'explain the audio flow' })
    expect(p.entries.map((e) => e.t)).toEqual(['user', 'turn_start', 'text', 'text', 'turn_end'])
  })

  it('reads an OpenCode export: text parts only, model as provider/model', () => {
    const x = {
      info: { id: 'ses_1', directory: '/p/web' },
      messages: [
        { info: { role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'why is the build slow' }] },
        { info: { role: 'assistant', providerID: 'deepseek', modelID: 'deepseek-v4-pro', time: { created: 2 } }, parts: [{ type: 'step-start' }, { type: 'tool' }, { type: 'text', text: 'The cache is off.' }] },
      ],
    }
    const p = parseOpencode(x, 'opencode-default')!
    expect(p).toMatchObject({ cwd: '/p/web', sessionId: 'ses_1', model: 'deepseek/deepseek-v4-pro', title: 'why is the build slow' })
    expect(p.entries.map((e) => e.t)).toEqual(['user', 'turn_start', 'text', 'turn_end'])
  })

  it('skips a session with no real prompt', () => {
    expect(parseCodex([j({ type: 'session_meta', payload: { id: 'c2', cwd: '/p' } })], 'x')).toBeNull()
  })
})

describe('scan', () => {
  it("doesn't read again a Codex session file of another project while it's unchanged", async () => {
    const home = mkdtempSync(join(tmpdir(), 'tg-hist-'))
    mkdirSync(join(home, 'sessions'))
    const file = join(home, 'sessions', 'rollout-1.jsonl')
    const at = new Date(Date.now() - 3600e3)
    const write = (cwd: string) => {
      writeFileSync(file, [j({ type: 'session_meta', payload: { id: 'c1', cwd } }), j({ type: 'event_msg', payload: { type: 'user_message', message: 'hi' } })].join('\n'))
      utimesSync(file, at, at)
    }
    const a = { id: 'codex-t', provider: 'codex', configDir: home } as any
    const [mine, other] = [join(process.cwd(), 'src'), join(process.cwd(), 'backend')]
    write(other)
    expect(await scan(new Set(), new Set(), home, mine, [a])).toEqual([])
    write(mine) // same mtime: still taken for the other project's
    expect(await scan(new Set(), new Set(), home, mine, [a])).toEqual([])
    expect((await scan(new Set(), new Set(), home, undefined, [a])).map((p) => p.path)).toEqual([mine])
  })
})
