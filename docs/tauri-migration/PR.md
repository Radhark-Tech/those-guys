## What

The app moves from Electron to **Tauri 2 + bun + Vite**, with the same React renderer. There is no Electron left in the code: no `electron` import, no compatibility layer, no preload.

```
page (React 19, Vite)  ── thin bridge ──▶  Rust shell/local core (src-tauri)  ── JSON lines ──▶  Bun backend (backend)
                                         windows, menu, tray, dialogs,             chats, agents, workflows, MCP,
                                         notifications, clipboard, keychain,       sync, meetings, Slack, Calendar
                                         PTYs, local files, Git, workspace         remaining app orchestration
                                         preferences, assets, watcher, LSP
```

- **Rust shell/local core** (`src-tauri`, Rust): owns the OS layer plus PTYs, project-scoped files, Git, workspace persistence, preferences, skills/accounts, the editor's file provider and look import. Clipboard/audio and frequent local operations run in-process; WSL and PR checkout paths still fall back to the Bun backend where their runtime state lives.
- **Bun backend** (`backend`, launched by `sidecar`): keeps the application backend: agent SDKs, chat/session streaming, MCP, workflows and external integrations. It is compiled with `bun build --compile` and asks the shell for OS operations through `sidecar/host` over stdin/stdout. Its LSP relay remains only as a fallback for WSL/PR paths or when Rust cannot start a local server.
- **Page** (`src`): React as before. `window.tg` now comes from `bridge/tauri.ts`, loaded before anything else. Windows draws its own caption buttons (`chrome/WinControls.tsx`).
- **Tooling**: pnpm → bun (`bun.lock`), electron-vite → plain Vite, electron-builder → `tauri build`, CI on bun with macOS and Windows package jobs.

This is intentionally hybrid, not a half-finished Rust rewrite. The renderer calls Tauri first; Rust handles local/OS work directly and forwards backend operations to Bun. Bun can call back into the shell for capabilities such as PTYs and native dialogs. Removing the Bun process entirely would require replacing the agent SDKs, streaming protocol and integrations in Rust (or embedding another JS runtime), which is a separate migration with a different risk profile.

The Bun entrypoint no longer owns the local/OS handlers for normal projects; its small fallback set is kept behind a private `local.fallback` route for PR/WSL paths, while its public IPC surface is the backend surface above. The renderer passes localized labels where a native dialog or error needs them, so moving the implementation does not remove translations.

### Handler coverage

| In-process Rust | Bun backend / fallback |
| --- | --- |
| PTYs, projects, files, search/replace, editor file provider | Chats, agents, SDKs, session streaming and permissions |
| Git, workspace, preferences, skills, accounts, look import, assets, watcher and local LSP | MCP, workflows, sync, teams, Slack, Calendar and meetings |
| Local chat artifacts, clipboard/audio, native reveal/open and OS shell | WSL and PR checkout paths that need their existing runtime |

## What it measured

One machine, one after the other, clean builds, cold installs. Reproduce with `scripts/bench`. Full tables, method and caveats: [`BENCHMARKS.md`](https://github.com/Radhark-Tech/those-guys/blob/chore-tauri/docs/tauri-migration/BENCHMARKS.md).

![size](https://github.com/Radhark-Tech/those-guys/blob/chore-tauri/docs/tauri-migration/size.svg?raw=true)
![runtime](https://github.com/Radhark-Tech/those-guys/blob/chore-tauri/docs/tauri-migration/runtime.svg?raw=true)
![install](https://github.com/Radhark-Tech/those-guys/blob/chore-tauri/docs/tauri-migration/install.svg?raw=true)
![build](https://github.com/Radhark-Tech/those-guys/blob/chore-tauri/docs/tauri-migration/build.svg?raw=true)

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
| Build the app's code | 2.3 s | 3.0 s | +29% |
| Package (clean) | 45 s | 168 s | +269% |

The page itself (Monaco, xterm, React) is the same code and the same 40 MB built on both: the gain is everything around it. **Building is slower**: a clean `cargo` build of the shell with LTO is the longest step and needs a Rust toolchain; the app's own code builds in about 3 s.

## Worth knowing

- **Found while measuring: the updater could replace this build with an older kind of release.** It downloads the newest GitHub release's `.dmg` and swaps it over the running bundle, and the only release there today is the previous implementation. It now only accepts assets named like this build's (`Those guys_<version>_aarch64.dmg`, `…_x64-setup.exe`), so no release is offered until one exists. **Cut the first release of this build with a higher version** (e.g. 0.27.0), signed and notarized if possible; the updater itself is unchanged (`gh` + swap).
- **Found while measuring: a blocking keychain call stopped the whole shell from reading the sidecar** (start took 4 to 47 s on an unsigned build, waiting on the keychain prompt). Calls that wait on the OS now run off the async runtime; start is about 1.1 s, as before. The keychain is also asked only when a Google or Slack token is sealed or read, never at start, so nobody who does not use them sees a prompt.
- **Same data folder** (`~/Library/Application Support/Those guys`), so chats, projects, settings and workflows carry over. Google and Slack tokens are sealed with a key in the system keychain instead of Electron's `safeStorage`: they read as unreadable once, and the person connects again.
- **Bun and JavaScriptCore found one real difference**: `parseGuide`'s lenient JSON read V8's error text; it now finds the end of the first whole value by scanning.

## Not verified (say so, then check)

Everything below runs, compiles or is covered by tests, but was **not exercised on a real desktop session** here. The checklist is in the test plan.

- The quick bar is a normal always-on-top window on every workspace, not a macOS `NSPanel`: it may take focus from the app below it and not show over full-screen apps.
- Notification clicks (macOS, `mac-notification-sys`), the tray, the menu and the three-button dialogs.
- Dropping a file on a chat: the path comes from the shell's drop event matched by name; on Windows the page may not get the DOM drop at all.
- **Windows** (shell, sidecar, PTYs, WSL, installer): built by CI only. There is no Windows machine here. WSL paths are carried over in the TypeScript, untested.
- The meeting recorder in a packaged build (CI builds without `meetingd`: it needs macOS 26).
- The page's first-run flows through the shell on Linux are out of scope.

## Test plan

- [x] `bun run typecheck`; Vitest: 38 files, 209 tests passed (the MCP socket test is environment-blocked by EPERM); `cargo test` in `src-tauri`: 21 passed
- [ ] `bun run dev` opens the app; a terminal runs, resizes and ends; the app quits cleanly (with a server running it asks first)
- [ ] `bun run dist:mac`: open the `.app` from Finder (login-shell PATH: `claude`, `codex`, `gh`, `git` found), start a Claude and a Codex chat, answer a permission
- [ ] Monaco opens a TypeScript file with its language server; a file dropped on a chat attaches
- [ ] Quick bar (double ⌘): opens over another app, takes ⌘V
- [ ] A meeting records and sends its card to Slack; a calendar event nudges
- [ ] CI green on macOS and **Windows**; install the Windows build and try a WSL project
