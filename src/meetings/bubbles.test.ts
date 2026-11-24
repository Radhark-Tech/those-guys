import { describe, it, expect } from 'vitest'
import { bubbles, fromNotes, lineAt, spoken } from './bubbles'

const file = '# Sync\n\n_10/1/2026 · English_\n\n**Them** [00:00:05]: Good morning.\n\n**Them** [00:00:08]: Shall we start?\n\n'

describe('transcript bubbles', () => {
  it('groups a speaker, orders by time, counts a streamed line once, and trails live words', () => {
    const streamed = ['**Them** [00:00:08]: Shall we start?\n\n', '**Me** [00:00:12]: Yes.\n\n', '**Them** [00:00:10]: Ana first.\n\n']
    expect(bubbles(file, streamed, { me: 'the roll', them: '' })).toEqual([
      { who: 'them', at: '00:00:05', text: 'Good morning. Shall we start? Ana first.' },
      { who: 'me', at: '00:00:12', text: 'Yes.', vol: 'the roll' },
    ])
  })
  it('splits a long run of one speaker where a line ends a sentence', () => {
    const long = 'We have to stay close to Thiago, okay? So that part is fine too, nobody expects trouble.'
    const t = `**Them** [00:00:12]: ${long}\n\n**Them** [00:00:23]: Jonathan is from our team and took over\n\n**Them** [00:00:30]: from Fran.\n\n`
    expect(bubbles(t, [], { me: '', them: '' })).toEqual([
      { who: 'them', at: '00:00:12', text: long },
      { who: 'them', at: '00:00:23', text: 'Jonathan is from our team and took over from Fran.' },
    ])
  })
  it('in person: lines with no side, then the names an agent put on them, a guess apart from a sure one', () => {
    const t = '**Room** [00:00:05]: Ana, is it still failing?\n\n**Ana Souza** [00:00:08]: Yes.\n\n**Ana Souza?** [00:00:10]: Over two gigabytes.\n\n'
    expect(bubbles(t, [], { me: '', them: '' })).toEqual([
      { who: 'room', at: '00:00:05', text: 'Ana, is it still failing?' },
      { who: 'name', name: 'Ana Souza', at: '00:00:08', text: 'Yes.' },
      { who: 'name', name: 'Ana Souza', guess: true, at: '00:00:10', text: 'Over two gigabytes.' },
    ])
    expect(spoken(t).map((l) => l.at)).toEqual(['00:00:05', '00:00:08', '00:00:10'])
  })
  it('starts a bubble for whoever is talking now', () => {
    expect(bubbles('', [], { me: 'hi', them: '' })).toEqual([{ who: 'me', at: '', text: '', vol: 'hi' }])
  })
})

describe('bug: timestamp navigation picks wrong bubble', () => {
  it('one long line split into bubbles: the bubble Meetings.tsx scrolls to for its time holds the searched word', () => {
    const line = '**Them** [00:31:12]: We agreed the refunds will be pro-rated for every annual plan starting next quarter. Then we moved on to hiring and the offsite.'
    const bs = bubbles(`**Me** [00:30:00]: Hi.\n${line}`, [], { me: '', them: '' })
    // Meetings.tsx scrolls to the first bubble of the cited time
    const picked = bs[lineAt(bs.map((b) => b.at), '00:31:12')[0]]
    expect(picked.text).toMatch(/refunds/)
  })
})

describe('enhanced notes', () => {
  it("tells the user's lines from the agent's, whatever markdown the agent put around them", () => {
    const mine = fromNotes('Pricing\n- annual only\n\n- ask Ana re: SSO')!
    expect(['## Pricing', '- **annual only**', '  - Ana prefers annual billing', '', '1. ask ana re: SSO'].map(mine)).toEqual([true, true, false, true, true])
    expect(fromNotes(' \n')).toBeUndefined()
  })
})
