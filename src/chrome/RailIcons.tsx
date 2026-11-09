/* The left rail's icon sets, picked in the profile. Classed parts animate in app.css. */

export type RailIconSet = 'critters' | 'alive' | 'solid'
export type RailIconName = keyof typeof ALIVE

// Lucide-style strokes (24 grid, 1.75 stroke) with a soft duotone fill and one move each.
const ALIVE = {
  sessions: <><rect className="f" x="2" y="4" width="20" height="16" rx="3" /><path d="M7 10l3 2-3 2" /><path className="cur" d="M13 15h4" /></>,
  code: <><circle className="f" cx="12" cy="12" r="3" stroke="none" /><path className="l" d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1" /><path className="r" d="M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" /></>,
  skills: <><path className="star f" d="M11 4l1.9 5.1L18 11l-5.1 1.9L11 18l-1.9-5.1L4 11l5.1-1.9z" /><path className="tw" d="M19 2v4M17 4h4" /></>,
  artifacts: <><rect className="f" x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18" /><path className="draw" d="M7 13h6M7 16h4" /></>,
  workflows: <><circle className="f" cx="12" cy="12" r="8" stroke="none" /><path className="wire" d="M4.5 10.5a8 8 0 0 1 13.4-4.4" /><path d="M18.5 2.5v4h-4" /><path className="wire" d="M19.5 13.5a8 8 0 0 1-13.4 4.4" /><path d="M5.5 21.5v-4h4" /></>,
  meetings: <><rect className="mic f" x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8" /><path className="arc" d="M2 7v4M22 7v4" /></>,
  tasks: <><rect className="f" x="3" y="3" width="18" height="18" rx="4" /><path className="draw" d="M8 12.5l2.5 2.5L16 9.5" /></>,
  console: <><rect className="f" x="2" y="4" width="20" height="16" rx="3" /><path d="M12 4v16" /><path d="M5 10l2.5 2L5 14" /><path className="cur" d="M15 15h4" /></>,
  review: <><circle className="f" cx="6" cy="6" r="3" /><circle className="f" cx="18" cy="18" r="3" /><path d="M6 9v12" /><path className="wire" d="M12 6h4a2 2 0 0 1 2 2v7" /><path d="M15 3l-3 3 3 3" /></>,
  theme: <><circle cx="13.5" cy="6.5" r=".5" /><circle cx="17.5" cy="10.5" r=".5" /><circle cx="8.5" cy="7.5" r=".5" /><circle cx="6.5" cy="12.5" r=".5" /><path className="f" d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z" /></>,
}

// Filled shapes in the theme's own text colours (no per-view colour); details are knocked out in the button's background.
const SOLID: typeof ALIVE = {
  sessions: <><path className="f" d="M4 4h16a1.5 1.5 0 0 1 1.5 1.5v10A1.5 1.5 0 0 1 20 17h-9l-4.5 3.5V17H4a1.5 1.5 0 0 1-1.5-1.5v-10A1.5 1.5 0 0 1 4 4z" /><path className="k" d="M7.5 8.5l2.5 2-2.5 2" /><path className="k cur" d="M12.5 12.5h4" /></>,
  code: <><rect className="f" x="2.5" y="3.5" width="19" height="17" rx="3.5" /><path className="k l" d="M9 9l-3 3 3 3" /><path className="k r" d="M15 9l3 3-3 3" /><path className="k" d="M13 8l-2 8" /></>,
  skills: <><path className="f" d="M6 2.5h11a2.5 2.5 0 0 1 2.5 2.5v14.5H8a2.5 2.5 0 0 1-2.5-2.5V3z" /><path className="f" d="M3 3.5a2 2 0 0 1 4 0V7H3z" /><path className="k ln" d="M9.5 8h6" /><path className="k ln" d="M9.5 12h4" /><path className="f" d="M10 18.5h11.5v.5a2.5 2.5 0 0 1-2.5 2.5H9.5a2.5 2.5 0 0 0 .5-3z" /></>,
  artifacts: <><path className="f lift" d="M12.8 2.2a2 2 0 0 0-1.6 0L2.6 6.1a1 1 0 0 0 0 1.8l8.6 3.9a2 2 0 0 0 1.6 0l8.6-3.9a1 1 0 0 0 0-1.8z" /><path d="M2 12a1 1 0 0 0 .6.9l8.6 3.9a2 2 0 0 0 1.6 0l8.6-3.9A1 1 0 0 0 22 12" /><path d="M2 17a1 1 0 0 0 .6.9l8.6 3.9a2 2 0 0 0 1.6 0l8.6-3.9A1 1 0 0 0 22 17" /></>,
  workflows: <><circle className="f" cx="12" cy="12" r="9" /><path className="k wire" d="M7.5 11a4.5 4.5 0 0 1 8.2-2.4" /><path className="k" d="M16.3 5.8v3h-3" /><path className="k wire" d="M16.5 13a4.5 4.5 0 0 1-8.2 2.4" /><path className="k" d="M7.7 18.2v-3h3" /></>,
  meetings: <g className="bars"><path d="M4 10v4" /><path d="M8 6.5v11" /><path d="M12 3.5v17" /><path d="M16 7.5v9" /><path d="M20 10.5v3" /></g>,
  tasks: <><rect className="f" x="2.5" y="2.5" width="19" height="19" rx="4.5" /><path className="k" d="M7.5 12.5l3 3 6-6.5" /></>,
  console: <><rect className="f" x="2.5" y="3.5" width="19" height="17" rx="3.5" /><path className="k" d="M12 3.5v17" /><path className="k" d="M5.5 9l2.5 2-2.5 2" /><path className="k cur" d="M14.5 14.5h4" /></>,
  review: <><circle className="f" cx="6" cy="6" r="3.2" /><circle className="f" cx="18" cy="18" r="3.2" /><path d="M6 9v12" /><path className="wire" d="M12 6h4a2 2 0 0 1 2 2v7" /><path d="M15 3l-3 3 3 3" /></>,
  theme: <g className="spin"><circle cx="12" cy="12" r="9" /><path className="f" d="M12 3a9 9 0 0 1 0 18z" /></g>,
}

// One colour per theme (--icon). The bubble, branch, star and palette are little guys with eyes that blink and look
// around; the rest have no face and move on hover instead (a caret, a lid, a packet on the wire, sound waves).
const CRITTERS: typeof ALIVE = {
  sessions: <><path className="f" d="M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-7l-4 3.5V17H6a3 3 0 0 1-3-3z" /><g className="eyes"><circle cx="9" cy="10.5" r="1.5" /><circle cx="15" cy="10.5" r="1.5" /></g></>,
  code: <><path d="M7.5 4H7a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h.5M16.5 4h.5a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-.5" /><path className="cur" d="M12 9v6" /></>,
  skills: <><path className="f" d="M12 2.5l2.4 5.6 6.1.6-4.6 4 1.4 6-5.3-3.2-5.3 3.2 1.4-6-4.6-4 6.1-.6z" /><g className="eyes"><circle cx="10.2" cy="11" r="1.2" /><circle cx="13.8" cy="11" r="1.2" /></g></>,
  artifacts: <><path className="f" d="M4 10h16v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" /><path className="lid" d="M3 6.5h18V10H3z" /><path d="M10 13.5h4" /></>,
  workflows: <><circle className="f" cx="12" cy="12" r="8.5" /><path d="M7 10.5a5.2 5.2 0 0 1 9.4-2" /><path d="M16.8 5.5v3.4h-3.4" /><path d="M17 13.5a5.2 5.2 0 0 1-9.4 2" /><path d="M7.2 18.5v-3.4h3.4" /></>,
  meetings: <><rect className="f" x="8" y="2.5" width="8" height="12" rx="4" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3.5" /><path className="wave" d="M2.5 7v4M21.5 7v4" /></>,
  tasks: <><rect className="f" x="4" y="4.5" width="16" height="17" rx="3" /><path d="M9 2.5h6v3.5H9z" /><g className="eyes"><circle cx="9.5" cy="12.5" r="1.3" /><circle cx="14.5" cy="12.5" r="1.3" /></g><path d="M10 16.5a2.5 2 0 0 0 4 0" /></>,
  console: <><rect className="f" x="2.5" y="4" width="19" height="16" rx="3" /><path d="M7 10l2.5 2L7 14" /><path className="cur" d="M12 15h4.5" /></>,
  review: <><circle className="f" cx="7" cy="7" r="4" /><circle className="f" cx="18" cy="18" r="3" /><path d="M7 11v10M11 7h4a3 3 0 0 1 3 3v5" /><g className="eyes"><circle cx="5.6" cy="7" r="1.1" /><circle cx="8.4" cy="7" r="1.1" /></g></>,
  theme: <><path className="f" d="M12 2.5C6.8 2.5 2.5 6.8 2.5 12s4.3 9.5 9.5 9.5c1 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.6-.4-1.1 0-.9.7-1.6 1.6-1.6H16c3 0 5.5-2.5 5.5-5.5 0-4.4-4.3-8.1-9.5-8.1z" /><g className="eyes"><circle cx="9" cy="10" r="1.3" /><circle cx="14" cy="10" r="1.3" /></g></>,
}
const SETS = { critters: CRITTERS, alive: ALIVE, solid: SOLID }

export function RailIcon({ name, set = 'critters' }: { name: RailIconName; set?: RailIconSet }) {
  return <svg className={`g ${set}`} viewBox="0 0 24 24" aria-hidden>{SETS[set][name]}</svg>
}

// Settings' sections, one drawing for all three sets: Critters show the eyes, Alive leaves them out, Solid knocks them out
const SETTINGS = {
  bar: <><rect className="f" x="2.5" y="15" width="19" height="5" rx="2" /><rect x="2.5" y="4" width="19" height="16" rx="3" /><path d="M5.5 17.5h3M11 17.5h2M16 17.5h2.5" /></>,
  notify: <><path className="f" d="M6 9.5a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15.5 6 9.5z" /><path d="M10 20.5a2.2 2.2 0 0 0 4 0" /><g className="eyes"><circle cx="10" cy="11" r="1.2" /><circle cx="14" cy="11" r="1.2" /></g></>,
  sidebar: <><rect className="f" x="2.5" y="4" width="7" height="16" rx="2.5" /><rect x="2.5" y="4" width="19" height="16" rx="3" /><path d="M5 8.5h2M5 12h2M5 15.5h2" /></>,
  app: <><rect className="f" x="2.5" y="3.5" width="19" height="14" rx="3" /><path d="M8.5 21h7M12 17.5V21" /><g className="eyes"><circle cx="9.5" cy="10.5" r="1.3" /><circle cx="14.5" cy="10.5" r="1.3" /></g></>,
  calendar: <><rect className="f" x="3" y="5" width="18" height="16" rx="3" /><path d="M3 10h18M8 3v4M16 3v4" /><g className="eyes"><circle cx="9.5" cy="15" r="1.2" /><circle cx="14.5" cy="15" r="1.2" /></g></>,
  sync: <><circle className="f" cx="12" cy="12" r="5" /><path d="M20 12a8 8 0 0 1-14 5.3M4 12a8 8 0 0 1 14-5.3" /><path d="M18 3v3.7h-3.7M6 21v-3.7h3.7" /></>,
  history: <><path className="f" d="M4 10h16v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" /><path d="M3 6.5h18V10H3z" /><path d="M12 13v5M9.5 15.5L12 18l2.5-2.5" /></>,
}
export type SettingIconName = keyof typeof SETTINGS | 'theme' | 'review' | 'code' | 'console' | 'meetings'

/** A Settings section's icon in the picked set; Appearance and Review are the rail's own. */
export function SettingIcon({ name, set = 'critters' }: { name: SettingIconName; set?: RailIconSet }) {
  if (name === 'theme' || name === 'review' || name === 'code' || name === 'console' || name === 'meetings') return <RailIcon name={name} set={set} />
  return <svg className={`g ${set}`} viewBox="0 0 24 24" aria-hidden>{SETTINGS[name]}</svg>
}
