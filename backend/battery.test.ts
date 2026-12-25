import { expect, it } from 'vitest'
import { parsePmset, parseWin } from './battery'

it('reads a notebook’s battery, and none on a desktop', () => {
  const mac = (from: string, rest: string) => parsePmset(`Now drawing from '${from}'\n -${rest}\n`)
  expect(mac('Battery Power', 'InternalBattery-0 (id=23265379)\t71%; discharging; 7:56 remaining present: true')).toEqual({ pct: 71, plugged: false })
  expect(mac('AC Power', 'InternalBattery-0 (id=23265379)\t100%; charged; 0:00 remaining present: true')).toEqual({ pct: 100, plugged: true })
  expect(mac('AC Power', 'Back-UPS (id=1)\t90%; charging present: true')).toBeNull()
  expect(parsePmset("Now drawing from 'AC Power'\n")).toBeNull()
  expect(parseWin('55 1\r\n')).toEqual({ pct: 55, plugged: false })
  expect(parseWin('98 2\r\n')).toEqual({ pct: 98, plugged: true })
  expect(parseWin('')).toBeNull()
})
