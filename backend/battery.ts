// This computer's battery, for a paired phone. Null for one without: a desktop, or one that can't say.
// ponytail: macOS and Windows; Linux (/sys/class/power_supply) when someone runs it on a notebook there
import { execFile } from 'node:child_process'
import { isWin } from './platform'

/** `plugged`: on mains, charging or full. */
export interface RemoteBattery { pct: number; plugged: boolean }

const of = (pct: string | undefined, plugged: boolean): RemoteBattery | null => (pct === undefined ? null : { pct: Math.min(100, Number(pct)), plugged })
/** `pmset -g batt`; a UPS is listed there too, and isn't a notebook's battery. */
export const parsePmset = (out: string) => of(out.match(/InternalBattery[^\n]*?\t(\d{1,3})%/)?.[1], out.includes("'AC Power'"))
/** `<percent> <Win32_Battery.BatteryStatus>`, whose 1, 4 and 5 are running on battery. */
export const parseWin = (out: string) => { const m = out.match(/^\s*(\d{1,3}) (\d+)/); return of(m?.[1], !['1', '4', '5'].includes(m?.[2] ?? '')) }

export const battery = () => new Promise<RemoteBattery | null>((ok) => {
  const run = (cmd: string, args: string[], parse: (out: string) => RemoteBattery | null) => execFile(cmd, args, { timeout: 10_000, windowsHide: true }, (e, out) => ok(e ? null : parse(out)))
  if (process.platform === 'darwin') run('/usr/bin/pmset', ['-g', 'batt'], parsePmset)
  else if (isWin) run('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Battery | Select-Object -First 1 | ForEach-Object { "$($_.EstimatedChargeRemaining) $($_.BatteryStatus)" }'], parseWin)
  else ok(null)
})
