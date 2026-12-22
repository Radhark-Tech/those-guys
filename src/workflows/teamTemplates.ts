// Teams to start from, after how people run agent teams: a reviewer that never wrote the code, tests before code,
// a bug reproduced before it's fixed. With Claude and Codex both there, checks go to the other provider (blind spots
// that don't overlap); with one, they go to another model or a higher effort of it.
import type { Account, ModelChoice, ModelInfo, Team, Worker } from '../../shared/types'
import { t } from '../../shared/i18n'

type Entry = { account: Account; models: ModelInfo[]; default: string }
/** 'model effort' per account mix: Claude and Codex, Claude only, Codex only. */
type Seat = [both: string, claude: string, codex: string]
export interface Template { name: string; blurb: string; lead: Seat; workers: (Omit<Worker, 'model'> & { seat: Seat })[]; instructions: string }

/** The first id the account offers wins, else its default. ponytail: pinned ids, add the new ones as models ship. */
const MODELS: Record<string, string[]> = {
  opus: ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5'],
  fable: ['claude-fable-5-1', 'claude-fable-5'],
  sonnet: ['claude-sonnet-5-5', 'claude-sonnet-5'],
  astra: ['gpt-6-astra'],
  sol: ['gpt-6.1-sol', 'gpt-6-sol'],
  luna: ['gpt-6-luna'],
}
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const LEAD: Seat = ['opus high', 'opus high', 'astra high']

// Roles, briefs and instructions are what the agents read, so they stay English.
export const TEMPLATES: Template[] = [
  {
    name: t('Build & review'),
    blurb: t('Everyday work: one implementer, and a reviewer that reads every diff it didn’t write.'),
    lead: LEAD,
    workers: [
      { role: 'implementer', mode: 'lead', seat: ['opus high', 'fable high', 'sol high'], brief: 'Makes each change it is handed and runs the project checks before reporting.' },
      { role: 'reviewer', mode: 'review', seat: ['astra xhigh', 'opus max', 'astra ultra'], brief: 'Reads each diff against its step for bugs, security and missed cases, marks findings blocking or minor. Never edits.' },
    ],
    instructions: 'Work through the task one step at a time. Hand each step to the implementer with the files involved and what done means, and have it run the project checks (typecheck, tests, lint) before it reports. Then send the diff to the reviewer, who returns findings marked blocking or minor, each with file:line. The implementer fixes the blocking ones; minor ones go in your report. After two review rounds that still have blocking findings, stop and ask the user. Before calling a step done, run the checks yourself and read the diff.',
  },
  {
    name: t('Test-first'),
    blurb: t('Features with clear behaviour: tests are written and seen failing first, then implementers make them pass.'),
    lead: LEAD,
    workers: [
      { role: 'tester', mode: 'lead', seat: ['astra high', 'opus xhigh', 'astra xhigh'], brief: 'Writes tests for the asked behaviour first and shows they fail for the right reason. Fixes tests, never the code.' },
      { role: 'implementer', mode: 'lead', many: true, seat: ['fable high', 'sonnet high', 'sol medium'], brief: 'Makes the failing tests pass in the files it is given. Never edits tests.' },
    ],
    instructions: 'Start every behaviour change with the tester: it writes tests for what the task asks, runs them and shows they fail for the right reason. Then split the work by files and run one implementer per part that touches its own files. Implementers make the tests pass without changing them; a test that looks wrong goes back to the tester. After each part lands, run the full test suite and the typecheck yourself. After three failed attempts on the same part, stop and ask the user.',
  },
  {
    name: t('Bug hunt'),
    blurb: t('Hard bugs: reproduced first, two independent root causes, then the smallest fix.'),
    lead: LEAD,
    workers: [
      { role: 'reproducer', mode: 'lead', seat: ['sonnet medium', 'sonnet medium', 'luna high'], brief: 'Turns the bug report into a failing test or script that shows the bug. Doesn’t fix it.' },
      { role: 'investigator', mode: 'review', seat: ['opus max', 'opus max', 'astra ultra'], brief: 'Finds the root cause from the reproduction, with file:line evidence. Never edits.' },
      { role: 'second opinion', mode: 'review', seat: ['astra xhigh', 'fable xhigh', 'sol xhigh'], brief: 'Finds the root cause on its own, without seeing the investigator’s answer. Never edits.' },
      { role: 'fixer', mode: 'lead', seat: ['opus high', 'opus high', 'astra high'], brief: 'Makes the smallest fix at the root cause, checks every caller of what it changes.' },
    ],
    instructions: 'Fix nothing before the bug is reproduced: the reproducer writes a failing test or script that shows it. Give the reproduction to the investigator and the second opinion separately; each returns a root cause with evidence (file:line, logs) without seeing the other’s answer. If they disagree, show each the other’s cause once to refute or accept; still apart, ask the user. Hand the agreed cause to the fixer for the smallest fix at the root, not the symptom. Done means the reproduction passes, the full test suite passes and you have read the diff.',
  },
]

/** The template as a new team on the accounts there are. */
export function fromTemplate(tpl: Template, accounts: Entry[]): Team {
  const claude = accounts.find((a) => a.account.provider === 'claude')
  const codex = accounts.find((a) => a.account.provider === 'codex')
  const mix = claude && codex ? 0 : claude ? 1 : 2
  const pick = (seat: Seat): ModelChoice => {
    const [key, want] = seat[mix].split(' ')
    const e = MODELS[key][0].startsWith('claude-') ? claude : codex
    if (!e) return { accountId: '', model: 'default', effort: want }
    const id = MODELS[key].find((m) => e.models.some((x) => x.id === m))
    // an effort the model lacks: the highest it has below it
    const has = e.models.find((x) => x.id === (id ?? e.default))?.efforts ?? [want]
    const effort = has.includes(want) ? want : has.filter((x) => EFFORTS.indexOf(x) < EFFORTS.indexOf(want)).at(-1) ?? has[0]
    return { accountId: e.account.id, model: id ?? 'default', effort }
  }
  return {
    id: '',
    name: tpl.name,
    model: pick(tpl.lead),
    mode: 'auto',
    workers: tpl.workers.map(({ seat, ...w }) => ({ ...w, model: pick(seat) })),
    instructions: tpl.instructions,
  }
}
