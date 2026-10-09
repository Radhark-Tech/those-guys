/* The left rail's three icon sets, picked in the profile. Classed parts animate in app.css. */

export type RailIconSet = 'pixel' | 'alive' | 'solid'
export type RailIconName = keyof typeof PIXEL

// Pixel art on a 12×12 grid, same family as Clawd and the Codex pet.
const PIXEL = {
  sessions: <><path d="M0 1h12v2H0zM0 3h1v8H0zM11 3h1v8h-1zM0 10h12v1H0zM2 4h1v1H2zM3 5h1v1H3zM2 6h1v1H2z" /><path className="cur" d="M5 7h3v1H5z" /></>,
  code: <><path d="M0 0h12v1H0zM0 1h1v1H0zM2 1h1v1H2zM4 1h1v1H4zM6 1h6v1H6zM0 2h12v1H0zM0 3h1v7H0zM11 3h1v7h-1zM0 10h12v1H0z" /><path className="dim" d="M1 4h1v1H1zM1 6h1v1H1zM1 8h1v1H1z" /><path className="ln" d="M3 4h4v1H3z" /><path className="ln" d="M5 6h5v1H5z" /><path className="ln" d="M3 8h2v1H3z" /></>,
  skills: <><path d="M1 0h10v1H1zM0 1h1v1H0zM11 1h1v1h-1zM1 2h10v1H1zM2 3h1v6H2zM9 3h1v6H9zM1 9h10v1H1zM0 10h1v1H0zM11 10h1v1h-1zM1 11h10v1H1z" /><path className="dim" d="M1 1h10v1H1zM1 10h10v1H1z" /><path className="ln" d="M4 4h4v1H4z" /><path className="ln" d="M4 6h3v1H4z" /><path className="ln" d="M4 8h4v1H4z" /></>,
  artifacts: <><path d="M1 2h10v1H1zM1 10h10v1H1zM1 3h1v7H1zM10 3h1v7h-1zM4 6h1v1H4zM3 7h3v1H3zM2 8h5v1H2zM7 8h2v1H7zM2 9h8v1H2z" /><path className="sun" d="M7 4h2v2H7z" /></>,
  workflows: <><path d="M1 1h4v4H1zM7 7h4v4H7zM3 5h1v3H3zM4 8h3v1H4z" /><path className="pkt" d="M3 5h1v1H3z" /></>,
  meetings: <><path d="M5 0h2v1H5zM4 1h4v6H4zM5 7h2v1H5zM2 4h1v2H2zM9 4h1v2H9zM3 6h1v1H3zM8 6h1v1H8zM4 7h1v1H4zM7 7h1v1H7zM5 8h2v2H5zM3 10h6v1H3z" /><path className="wv" d="M0 2h1v4H0zM11 2h1v4h-1z" /></>,
  console: <><path d="M0 1h12v1H0zM0 2h1v8H0zM11 2h1v8h-1zM0 10h12v1H0zM6 2h1v8H6zM2 4h1v1H2zM3 5h1v1H3zM2 6h1v1H2z" /><path className="cur" d="M8 7h2v1H8z" /></>,
  review: <path d="M1 0h3v3H1zM2 3h1v6H2zM1 9h3v3H1zM8 9h3v3H8zM9 2h1v7H9zM5 1h5v1H5zM6 0h1v1H6zM6 2h1v1H6z" />,
  theme: <><path d="M3 1h6v1H3zM1 2h10v1H1zM0 3h2v2H0zM4 3h2v2H4zM8 3h4v2H8zM0 5h12v1H0zM0 6h1v2H0zM3 6h5v2H3zM11 6h1v1h-1zM10 7h1v1h-1zM1 8h9v1H1zM3 9h6v1H3z" /><path fill="var(--claude)" d="M2 3h2v2H2z" /><path fill="var(--gemini)" d="M6 3h2v2H6z" /><path fill="var(--codex)" d="M1 6h2v2H1z" /></>,
}

// Lucide-style strokes (24 grid, 1.75 stroke) with a soft duotone fill and one move each.
const ALIVE: typeof PIXEL = {
  sessions: <><rect className="f" x="2" y="4" width="20" height="16" rx="3" /><path d="M7 10l3 2-3 2" /><path className="cur" d="M13 15h4" /></>,
  code: <><circle className="f" cx="12" cy="12" r="3" stroke="none" /><path className="l" d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1" /><path className="r" d="M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" /></>,
  skills: <><path className="star f" d="M11 4l1.9 5.1L18 11l-5.1 1.9L11 18l-1.9-5.1L4 11l5.1-1.9z" /><path className="tw" d="M19 2v4M17 4h4" /></>,
  artifacts: <><rect className="f" x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18" /><path className="draw" d="M7 13h6M7 16h4" /></>,
  workflows: <><rect className="f" x="3" y="3" width="8" height="8" rx="2" /><path className="wire" d="M7 11v4a2 2 0 0 0 2 2h4" /><rect className="f" x="13" y="13" width="8" height="8" rx="2" /></>,
  meetings: <><rect className="mic f" x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8" /><path className="arc" d="M2 7v4M22 7v4" /></>,
  console: <><rect className="f" x="2" y="4" width="20" height="16" rx="3" /><path d="M12 4v16" /><path d="M5 10l2.5 2L5 14" /><path className="cur" d="M15 15h4" /></>,
  review: <><circle className="f" cx="6" cy="6" r="3" /><circle className="f" cx="18" cy="18" r="3" /><path d="M6 9v12" /><path className="wire" d="M12 6h4a2 2 0 0 1 2 2v7" /><path d="M15 3l-3 3 3 3" /></>,
  theme: <><circle cx="13.5" cy="6.5" r=".5" /><circle cx="17.5" cy="10.5" r=".5" /><circle cx="8.5" cy="7.5" r=".5" /><circle cx="6.5" cy="12.5" r=".5" /><path className="f" d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z" /></>,
}

// Filled shapes in the theme's own text colours (no per-view colour); details are knocked out in the button's background.
const SOLID: typeof PIXEL = {
  sessions: <><path className="f" d="M4 4h16a1.5 1.5 0 0 1 1.5 1.5v10A1.5 1.5 0 0 1 20 17h-9l-4.5 3.5V17H4a1.5 1.5 0 0 1-1.5-1.5v-10A1.5 1.5 0 0 1 4 4z" /><path className="k" d="M7.5 8.5l2.5 2-2.5 2" /><path className="k cur" d="M12.5 12.5h4" /></>,
  code: <><rect className="f" x="2.5" y="3.5" width="19" height="17" rx="3.5" /><path className="k l" d="M9 9l-3 3 3 3" /><path className="k r" d="M15 9l3 3-3 3" /><path className="k" d="M13 8l-2 8" /></>,
  skills: <><path className="f" d="M6 2.5h11a2.5 2.5 0 0 1 2.5 2.5v14.5H8a2.5 2.5 0 0 1-2.5-2.5V3z" /><path className="f" d="M3 3.5a2 2 0 0 1 4 0V7H3z" /><path className="k ln" d="M9.5 8h6" /><path className="k ln" d="M9.5 12h4" /><path className="f" d="M10 18.5h11.5v.5a2.5 2.5 0 0 1-2.5 2.5H9.5a2.5 2.5 0 0 0 .5-3z" /></>,
  artifacts: <><path className="f lift" d="M12.8 2.2a2 2 0 0 0-1.6 0L2.6 6.1a1 1 0 0 0 0 1.8l8.6 3.9a2 2 0 0 0 1.6 0l8.6-3.9a1 1 0 0 0 0-1.8z" /><path d="M2 12a1 1 0 0 0 .6.9l8.6 3.9a2 2 0 0 0 1.6 0l8.6-3.9A1 1 0 0 0 22 12" /><path d="M2 17a1 1 0 0 0 .6.9l8.6 3.9a2 2 0 0 0 1.6 0l8.6-3.9A1 1 0 0 0 22 17" /></>,
  workflows: <><circle className="f" cx="5" cy="12" r="3" /><circle className="f" cx="19" cy="5.5" r="3" /><circle className="f" cx="19" cy="18.5" r="3" /><path className="wire" d="M7.5 12h2a3 3 0 0 0 3-3V8.5a3 3 0 0 1 3-3h1M9.5 12a3 3 0 0 1 3 3v.5a3 3 0 0 0 3 3h1" /></>,
  meetings: <g className="bars"><path d="M4 10v4" /><path d="M8 6.5v11" /><path d="M12 3.5v17" /><path d="M16 7.5v9" /><path d="M20 10.5v3" /></g>,
  console: <><rect className="f" x="2.5" y="3.5" width="19" height="17" rx="3.5" /><path className="k" d="M12 3.5v17" /><path className="k" d="M5.5 9l2.5 2-2.5 2" /><path className="k cur" d="M14.5 14.5h4" /></>,
  review: <><circle className="f" cx="6" cy="6" r="3.2" /><circle className="f" cx="18" cy="18" r="3.2" /><path d="M6 9v12" /><path className="wire" d="M12 6h4a2 2 0 0 1 2 2v7" /><path d="M15 3l-3 3 3 3" /></>,
  theme: <g className="spin"><circle cx="12" cy="12" r="9" /><path className="f" d="M12 3a9 9 0 0 1 0 18z" /></g>,
}

export function RailIcon({ name, set = 'pixel' }: { name: RailIconName; set?: RailIconSet }) {
  if (set === 'pixel') return <svg className="g px" viewBox="0 0 12 12" aria-hidden>{PIXEL[name]}</svg>
  return <svg className={`g ${set}`} viewBox="0 0 24 24" aria-hidden>{(set === 'solid' ? SOLID : ALIVE)[name]}</svg>
}
