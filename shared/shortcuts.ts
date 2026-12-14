// Persist overrides by command id. ⌘ is Ctrl on Windows, ⌃ is always physical Control.
export const shortcuts = {
  more: ['Chat', 'Increase reasoning effort', '⌥⌘↑'],
  less: ['Chat', 'Decrease reasoning effort', '⌥⌘↓'],
  send: ['Chat', 'Send or steer', '↩'],
  queue: ['Chat', 'Queue message', 'Tab'],
  older: ['Chat', 'Older prompt', '↑'],
  newer: ['Chat', 'Newer prompt', '↓'],
  stage: ['Chat', 'Cycle chat mode', '⇧Tab'],
  steps: ['Chat', 'Cycle plan steps', '⇧⌘S'],
  prompts: ['Chat', 'Search past prompts', '⌃R'],
  later: ['Chat', 'Send later', '⇧⌘↩'],
  interrupt: ['Chat', 'Stop response', '⌃C'],
  dictate: ['Chat', 'Dictate', '⌥Space'],
  desk: ['Navigation', 'Desk', '⌘0'],
  sessions: ['Navigation', 'Sessions', '⌘1'],
  code: ['Navigation', 'Code', '⌘2'],
  review: ['Navigation', 'Review', '⌘3'],
  skills: ['Navigation', 'Skills and teams', '⌘4'],
  artifacts: ['Navigation', 'Artifacts', '⌘5'],
  workflows: ['Navigation', 'Loops', '⌘6'],
  meetings: ['Navigation', 'Meetings', '⌘7'],
  console: ['Navigation', 'Console', '⌘8'],
  tasks: ['Navigation', 'Tasks', '⌘9'],
  settings: ['Navigation', 'Settings', '⌘,'],
  theme: ['Navigation', 'Switch light and dark themes', '⌥⌘T'],
  split: ['Navigation', 'Split project or terminal', '⌘\\'],
  left: ['Navigation', 'Previous side or editor tab', '⌥⌘←'],
  right: ['Navigation', 'Next side or editor tab', '⌥⌘→'],
  prev: ['Navigation', 'Previous project', '⌃⇧Tab'],
  next: ['Navigation', 'Next project', '⌃Tab'],
  prevAlt: ['Navigation', 'Previous project (alternate)', '⇧⌘['],
  nextAlt: ['Navigation', 'Next project (alternate)', '⇧⌘]'],
  find: ['Navigation', 'Find in chat, review or meeting', '⌘F'],
  ask: ['Navigation', 'Ask in Review or Meetings', '⌘J'],
  confirm: ['Navigation', 'Confirm or submit a form', '⌘↩'],
  session: ['Sessions', 'New session', '⌘N'],
  shell: ['Sessions', 'New terminal', '⌘T'],
  down: ['Sessions', 'Split down', '⇧⌘D'],
  zoom: ['Sessions', 'Toggle full-size pane', '⇧⌘↩'],
  close: ['Sessions', 'Close pane or editor tab', '⌘W'],
  done: ['Sessions', 'Finish session', '⌘D'],
  clear: ['Sessions', 'Clear terminal', '⌘K'],
  file: ['Code', 'Go to file', '⌘P'],
  commands: ['Code', 'Command palette', '⇧⌘P'],
  sidebar: ['Code', 'Toggle sidebar', '⌘B'],
  panel: ['Code', 'Toggle terminal', '⌘J'],
  problems: ['Code', 'Toggle problems', '⇧⌘M'],
  explorer: ['Code', 'Show Explorer', '⇧⌘E'],
  search: ['Code', 'Search in files', '⇧⌘F'],
  scm: ['Code', 'Show Source Control', '⇧⌘G'],
  markdown: ['Code', 'Toggle Markdown preview', '⇧⌘V'],
  wrap: ['Code', 'Toggle word wrap', '⌥Z'],
  save: ['Code', 'Save', '⌘S'],
  saveAll: ['Code', 'Save all', '⌥⌘S'],
  reopen: ['Code', 'Reopen closed tab', '⇧⌘T'],
  openFile: ['Code', 'Open selected file', '⌘↓'],
  rename: ['Code', 'Rename in Explorer', 'F2'],
  trash: ['Code', 'Move to Trash', '⌘⌫'],
  fold: ['Review', 'Collapse all repositories', '⌥⌘['],
  expand: ['Review', 'Expand all repositories', '⌥⌘]'],
  boardIn: ['Review', 'Zoom in on diagram', '='],
  boardPlus: ['Review', 'Zoom in on diagram (alternate)', '⇧='],
  boardOut: ['Review', 'Zoom out on diagram', '-'],
  boardReset: ['Review', 'Reset diagram zoom', '0'],
  nextRow: ['Review', 'Next pull request', 'J'],
  prevRow: ['Review', 'Previous pull request', 'K'],
  nextSuggestion: ['Review', 'Next suggestion', 'N'],
  prevSuggestion: ['Review', 'Previous suggestion', '⇧N'],
  accept: ['Review', 'Accept suggestion', 'A'],
  edit: ['Review', 'Edit suggestion', 'E'],
  discuss: ['Review', 'Discuss suggestion', 'D'],
  taskCommands: ['Tasks', 'Task commands', '⌘K'],
  taskNext: ['Tasks', 'Next task', 'J'],
  taskPrev: ['Tasks', 'Previous task', 'K'],
  taskToday: ['Tasks', 'Today', 'G T'],
  taskAll: ['Tasks', 'All open', 'G A'],
  taskOver: ['Tasks', 'Overdue', 'G O'],
  taskAgent: ['Tasks', 'With an agent', 'G G'],
  taskFilter: ['Tasks', 'Filter tasks', '/'],
  taskAdd: ['Tasks', 'New task', 'C'],
  taskHelp: ['Tasks', 'Keys in Tasks', '⇧/'],
  taskUndo: ['Tasks', 'Undo last task action', 'U'],
  taskDone: ['Tasks', 'Toggle task completion', 'X'],
  taskEdit: ['Tasks', 'Edit task', 'E'],
  taskClaude: ['Tasks', 'Hand to Claude', 'A'],
  taskCodex: ['Tasks', 'Hand to Codex', '⇧A'],
  taskStart: ['Tasks', 'Start without an agent', 'S'],
  taskKeep: ['Tasks', 'Keep it for later', 'T'],
  taskSnooze: ['Tasks', 'Snooze till the next call', 'Z'],
  taskDate: ['Tasks', 'Snooze till…', '⇧Z'],
  taskDismiss: ['Tasks', 'Dismiss', 'D'],
  taskOpen: ['Tasks', 'Open the meeting', 'O'],
  taskSession: ['Tasks', 'Open session', '↩'],
  play: ['Meetings', 'Play or pause audio', 'Space'],
  reload: ['Window', 'Reload', '⌘R'],
  devtools: ['Window', 'Toggle developer tools', '⌥⌘I'],
  zoomIn: ['Window', 'Zoom in', '⌘='],
  zoomOut: ['Window', 'Zoom out', '⌘-'],
  actual: ['Window', 'Actual size', ''],
} as const
export type Shortcut = keyof typeof shortcuts
export const ids = Object.keys(shortcuts) as Shortcut[]
export type Bindings = Partial<Record<Shortcut, string>>
export const binding = (prefs: Bindings, id: Shortcut): string => prefs[id] ?? shortcuts[id][2]
const named: Record<string, string> = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Enter: '↩', Backspace: '⌫', ' ': 'Space',
  BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`', Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/',
}
export type Key = Pick<KeyboardEvent, 'code' | 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>
export function chord(e: Key, win: boolean) {
  if (win && e.metaKey) return ''
  const k = /^Key[A-Z]$|^Digit\d$/.test(e.code) ? e.code.slice(-1) : named[e.code] ?? named[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key)
  if (!k || (!/^(?:[A-Z0-9←↑→↓↩⌫]|Tab|Space|Home|End|PageUp|PageDown|Delete|F(?:[1-9]|1[0-9]))$/.test(k) && !"-=[]\\;',./`".includes(k))) return ''
  return (e.ctrlKey && !win ? '⌃' : '') + (e.altKey ? '⌥' : '') + (e.shiftKey ? '⇧' : '') + ((win ? e.ctrlKey : e.metaKey) ? '⌘' : '') + k
}
export const platformKey = (key: string, win: boolean) => win ? key.replace('⌃', '⌘').replace('⌘⇧', '⇧⌘') : key
export function conflict(prefs: Bindings, id: Shortcut, key: string, win: boolean) {
  if (!key) return
  return ids.find(other => {
    if (id === other || platformKey(binding(prefs, other), win) !== platformKey(key, win)) return false
    const [group,, def] = shortcuts[id], [otherGroup,, otherDef] = shortcuts[other]
    if (key === def && key === otherDef) return false // same default in different contexts
    return group === otherGroup || !['Review', 'Tasks'].includes(group) || !['Review', 'Tasks'].includes(otherGroup)
  })
}
export function accelerator(key: string) {
  if (!key) return ''
  const names: Record<string, string> = { '↑': 'Up', '↓': 'Down', '←': 'Left', '→': 'Right', '↩': 'Enter', '⌫': 'Backspace' }
  const base = key.replace(/^[⌘⌃⌥⇧]+/, '')
  return [key.includes('⌃') && 'Ctrl', key.includes('⌥') && 'Alt', key.includes('⇧') && 'Shift', key.includes('⌘') && 'CmdOrCtrl', names[base] ?? base].filter(Boolean).join('+')
}
