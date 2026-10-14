# Electron → Tauri: what it measured

Measured on one machine, one after the other: Apple M3 (8 cores), darwin 25.0.0. Electron: the app on `main` as it was when the migration started. Tauri: this branch. Raw numbers: `benchmarks.json`; reproduce with `bun scripts/bench/measure-electron.mjs`, `measure-tauri.mjs` and `report.mjs`.

![size](size.svg)
![runtime](runtime.svg)
![install](install.svg)
![build](build.svg)

> The runtime, install, build and artifact-size values were rerun after the Rust core changes. The clean package duration remains the previous successful measurement because the current clean run built the app but its `bundle_dmg.sh` wrapper exited before the timer could record a valid result.

| | Electron | Tauri | Change |
| --- | ---: | ---: | ---: |
| App on disk | 720 MB | 335 MB | −53% |
| Installer (.dmg) | 269 MB | 142 MB | −47% |
| Launch to first screen | 1,229 ms | 1,130 ms | −8% |
| Memory, idle (all processes) | 306 MB | 128 MB | −58% |
| Processes, idle | 6 | 4 | −33% |
| node_modules | 988 MB | 493 MB | −50% |
| Cold install | 18 s | 2.5 s | −86% |
| Installed packages | 510 | 307 | −40% |
| Direct dependencies | 64 | 61 | −5% |
| Build the app's code | 2.3 s | 3.0 s | +29% |
| Package (clean) | 45 s | 168 s | +269% |

## Reading it

- **Size.** The Electron app carries a whole Chromium (≈ 300 MB) next to the Claude Code binary (≈ 220 MB) it ships for the Agent SDK. Tauri uses the system's WebKit, so only the Claude binary, the bun sidecar (63 MB: bun's runtime plus the app's main process) and the small Rust shell (14 MB) are left.
- **Memory.** Idle, all processes counted (macOS `phys_footprint`, what Activity Monitor shows, including the WebView's helper processes that macOS runs on the app's behalf). Electron: meetingd (2 MB), meetingd (3 MB), Those guys Helper (Renderer) (139 MB), Those guys Helper (7 MB), Those guys Helper (68 MB), Those guys (86 MB). Tauri: meetingd (2 MB), meetingd (4 MB), those-guys-sidecar (64 MB), those-guys (56 MB).
- **Launch.** Time from starting the executable to the first screen of the app (the rail drawn). Electron is read through its DevTools port, Tauri through a one-line signal the page sends when it draws the rail (`TG_BENCH=1`).
- **What did not change.** The page (Monaco/VS Code services, xterm, React) is the same code and the same size on both: 40 MB built. The gain is in everything around it.
- **What got worse.** Building. A cold `cargo` build of the shell with LTO is the slowest step, and it needs a Rust toolchain on the machine; Electron's packaging is a copy. The first build after a Rust change is incremental and quick (seconds).

## How it was measured

- Cold installs use an empty package cache each (pnpm store and Electron's download cache; bun's cache), so both pay their downloads.
- The Electron app is packaged unsigned (`-c.mac.identity=null`); the Tauri one is ad-hoc signed by the bundler. Neither is notarized, so the sizes are comparable.
- Launches run with `GH_TOKEN` set to a bad token: the app checks GitHub for a newer release at start and, when it finds one, replaces itself with it. Without that, a first attempt measured a self-updated 0.27.0 build instead of the one in the folder.
- Memory is read 5 s after the first screen with nothing open, so it is the cost of having the app up, not of a workload.
