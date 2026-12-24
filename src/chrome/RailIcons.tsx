/* The left rail's icons: hairlines at rest, the open view filled in its own colour (--c). .f fills, .k is knocked out
   in the button's background when filled; classed parts move in app.css on hover and once on opening. */

const INF = 'M12 12c-2-2.7-3.6-4-5.5-4a4 4 0 0 0 0 8c1.9 0 3.5-1.3 5.5-4c2 2.7 3.6 4 5.5 4a4 4 0 0 0 0-8c-1.9 0-3.5 1.3-5.5 4z'

const RAIL = {
  // Desk: three lines of a note, the last one short
  desk: <><path className="l1" d="M4 6h16" /><path className="l2" d="M4 12h16" /><path className="l3" d="M4 18h10" /></>,
  sessions: <><path className="f bub" d="M5 4.5h14a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5h-7l-4.5 3.5v-3.5H5A2.5 2.5 0 0 1 2.5 15V7A2.5 2.5 0 0 1 5 4.5z" /><g className="k" strokeWidth="2.4"><path className="d" d="M8 11h.01" /><path className="d" d="M12 11h.01" /><path className="d" d="M16 11h.01" /></g></>,
  code: <><rect className="f" x="2.5" y="4" width="19" height="16" rx="3" /><path className="k l" d="M9.5 9.5L7 12l2.5 2.5" /><path className="k r" d="M14.5 9.5L17 12l-2.5 2.5" /></>,
  review: <><circle className="f" cx="6" cy="6" r="2.5" /><circle className="f" cx="18" cy="18" r="2.5" /><path d="M6 8.5V21" /><path className="wire" d="M11 6h5a2 2 0 0 1 2 2v7.5" /><path className="arr" d="M13.5 3.5L11 6l2.5 2.5" /></>,
  skills: <><path className="f main" d="M10 3.5c.6 3.9 2.6 5.9 6.5 6.5-3.9.6-5.9 2.6-6.5 6.5-.6-3.9-2.6-5.9-6.5-6.5 3.9-.6 5.9-2.6 6.5-6.5z" /><path className="f tw" d="M18 14.5c.3 1.9 1.1 2.7 3 3-1.9.3-2.7 1.1-3 3-.3-1.9-1.1-2.7-3-3 1.9-.3 2.7-1.1 3-3z" /><path className="tw" d="M18.5 3v3M17 4.5h3" /></>,
  artifacts: <><path className="f t" d="M12 3l9 4.5-9 4.5-9-4.5z" /><path className="m" d="M3 12l9 4.5 9-4.5" /><path d="M3 16.5L12 21l9-4.5" /></>,
  // never fills (a filled infinity is a blob): the line thickens and a dot goes round it
  workflows: <><path className="ring" d={INF} /><circle className="dot" r="1.7" style={{ offsetPath: `path('${INF}')` }} /></>,
  meetings: <><rect className="f mic" x="9" y="2.5" width="6" height="12" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5v4" /><path className="arc" d="M2.5 8v4M21.5 8v4" /></>,
  tasks: <><circle className="f box" cx="12" cy="12" r="9" /><path className="k chk" d="M8 12.3l2.7 2.7L16 9.6" /></>,
  console: <><rect className="f" x="2.5" y="4" width="19" height="16" rx="3" /><path className="k" d="M12 4v16" /><path className="k" d="M5.5 10L8 12l-2.5 2" /><path className="k cur" d="M14.5 15h4" /></>,
  theme: <><path className="f" d="M12 2.5C6.8 2.5 2.5 6.8 2.5 12s4.3 9.5 9.5 9.5c1 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.6-.4-1.1 0-.9.7-1.6 1.6-1.6H16c3 0 5.5-2.5 5.5-5.5 0-4.4-4.3-8.1-9.5-8.1z" /><g className="k" strokeWidth="2.4"><path d="M7.5 12h.01M9 8h.01M13.5 6.5h.01M17 9.5h.01" /></g></>,
}
export type RailIconName = keyof typeof RAIL

export function RailIcon({ name }: { name: RailIconName }) {
  return <svg className={`g line ${name}`} viewBox="0 0 24 24" aria-hidden>{RAIL[name]}</svg>
}

// Settings' sections, drawn the same way
const SETTINGS = {
  keys: <><rect x="2" y="5" width="20" height="14" rx="3" /><path d="M6 9h.4m3.6 0h.4m3.6 0h.4M18 9h.4M6 12h.4m3.6 0h.4m3.6 0h.4M18 12h.4M8 15h8" /></>,
  bar: <><rect x="2.5" y="4" width="19" height="16" rx="3" /><path className="f" d="M2.5 15h19v2a3 3 0 0 1-3 3h-13a3 3 0 0 1-3-3z" /></>,
  notify: <><path className="f" d="M6 9.5a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15.5 6 9.5z" /><path d="M10 20.5a2.2 2.2 0 0 0 4 0" /></>,
  sidebar: <><rect x="2.5" y="4" width="19" height="16" rx="3" /><path className="f" d="M5.5 4h4v16h-4a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z" /></>,
  app: <><rect className="f" x="2.5" y="3.5" width="19" height="14" rx="3" /><path d="M8.5 21h7M12 17.5V21" /></>,
  calendar: <><rect className="f" x="3" y="5" width="18" height="16" rx="3" /><path className="k" d="M3 10h18" /><path d="M8 3v4M16 3v4" /></>,
  sync: <><circle className="f" cx="12" cy="12" r="3" /><path d="M20 12a8 8 0 0 1-14 5.3M4 12a8 8 0 0 1 14-5.3" /><path d="M18 3v3.7h-3.7M6 21v-3.7h3.7" /></>,
  webhooks: <><path d="M10 8a4 4 0 1 1 6 0M13 6 7 16m1-5a5 5 0 1 0 3 7m-4-2h11m-4-7 4 7m-4 3a5 5 0 1 0 5-8" /></>,
  phone: <><rect className="f" x="6.5" y="2.5" width="11" height="19" rx="2.5" /><path d="M10.5 18.5h3" /></>,
  storage: <><ellipse className="f" cx="12" cy="6.5" rx="8" ry="3" /><path d="M4 6.5v5.5c0 1.7 3.6 3 8 3s8-1.3 8-3V6.5" /><path d="M4 12v5.5c0 1.7 3.6 3 8 3s8-1.3 8-3V12" /></>,
  history: <><path className="f" d="M4 10h16v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" /><path d="M3 6.5h18V10H3z" /><path className="k" d="M12 13v5M9.5 15.5L12 18l2.5-2.5" /></>,
}
export type SettingIconName = keyof typeof SETTINGS | 'theme' | 'review' | 'code' | 'console' | 'meetings'

/** A Settings section's icon; Appearance, Review, Code, Command line and Meetings are the rail's own. */
export function SettingIcon({ name }: { name: SettingIconName }) {
  if (name === 'theme' || name === 'review' || name === 'code' || name === 'console' || name === 'meetings') return <RailIcon name={name} />
  return <svg className="g line" viewBox="0 0 24 24" aria-hidden>{SETTINGS[name]}</svg>
}
