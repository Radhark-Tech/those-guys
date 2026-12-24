<p align="center">
  <img src="resources/icon.png" width="96" alt="those guys">
</p>

<h1 align="center">those guys</h1>

<p align="center">
  <b>Your whole dev crew in one window.</b><br>
  Claude and Codex chats, your shells, your code, PR reviews and meetings, side by side.
</p>

- macOS on Apple Silicon, Windows x64, or Linux x64. Building from source needs [bun](https://bun.sh) 1.3 and a Rust toolchain (`rustup`); Windows also needs the WebView2 runtime (Windows 11 has it) and the MSVC build tools, while Linux needs WebKitGTK 4.1 and the system tray libraries.
- `claude` and/or `codex` on your PATH, logged in.
- Meetings: recording is macOS-only for now (macOS 26 and Xcode build the Swift recorder); Windows and Linux show this feature as coming soon.
<p align="center">
  <a href="https://github.com/Radhark-Tech/those-guys/releases/latest"><b>Download for macOS</b></a> ·
  <a href="#features">Features</a> ·
  <a href="#build-from-source">Build from source</a> ·
  <a href="#pull-requests">Pull requests</a>
</p>

![Two chats and a shell tiled side by side](docs/media/sessions.png)

---

## Why

Agent CLIs live in terminals. Terminals don't know about your other accounts, your PRs, your meetings or each other. **those guys** puts a calm desktop around the CLIs you already use: they stay the engine, the app adds the cockpit.

- **Uses what you have.** Runs your logged-in `claude` and `codex`. No API keys: usage counts toward the plan or account you're logged in with.
- **Many accounts, one chat.** Switch model or account mid-conversation; context just continues.
- **Local first.** Meetings transcribe on device; their audio stays on your Mac, deleted after a week (or never kept: your choice).

## Features

### Sessions: chats and shells, tiled

Terminal-native chats next to your own shells (`make dev`, `ngrok`, anything) in a free-form split layout, saved per project. A sidebar keeps every session, done ones included, to pick up later.

### One model picker, every account

Models grouped by the account they belong to: several Claude and Codex logins side by side. Pick one and keep talking. The new model resumes with only the turns it missed.

![Model picker](docs/media/model-picker.png)

### Split screen

Two projects at once, or one project twice. Each side is the whole app: its own tabs, views and sessions. Middle-click a project tab to split it, drag tabs across.

### Code

A VS Code–grade editor (Monaco) per project: file tree, search, diffs, your VS Code theme.

![Code](docs/media/code.png)

### Review

Every PR waiting on you, across all repos. An agent writes a guided tour of the change, flags spot-checks right on the diff lines, and answers questions about the PR (⌘J). Comment and submit to GitHub without leaving the app.

![Review](docs/media/review.png)

### Teams

One orchestrator, many workers. The orchestrator plans and validates, workers implement and review, copies spin up as needed. You only talk to the orchestrator.

![Teams](docs/media/teams.png)

### Loops

Automations that run on your Claude or Codex account: on demand, on a schedule, or after a meeting. Built by describing them in a sentence.

![A loop that turns bug reports into draft PRs](docs/media/loops.png)

### Ship

`/ship` in a chat asks nothing: it commits what's uncommitted, pushes the branch and opens its pull request, then the chat reviews the change (a Code review card: each finding with its file and line, Apply fixes), fixes the real problems and pushes. From there the app watches the pull request and wakes the chat when its checks fail, it conflicts or someone comments, until it is merged or closed; the watch lists under Loops with Stop, and `/ship stop` ends it. It never merges and never force-pushes. Run on the default branch, it goes by what the repository does: one that has merged pull requests gets a branch of its own (`ship/<name>`) and its pull request; one that never has is asked, that or a push straight to the default branch.

`/ship <pull request URL>` looks after a pull request that's already open, pushing nothing: the chat reviews it and the app watches it the same way. Your checkout never changes branch: when it's on another one, the pull request's branch gets a worktree of its own, removed once the watch ends. A pull request from a fork or another repository is reviewed only.

`/ship [low|…|max] [<pr#>|<pr url>|stop|terms] [+bot ...]`: `+coderabbitai` (any GitHub bot) also wakes the chat for that bot's comments, which are ignored otherwise; `+codex` (one of your agent accounts) adds it as a reviewer. `/ship:steward` only watches, with no review first. `/ship terms` lists what it does and never does: it runs only from a message you type (never a loop, a schedule or an agent), never forces a push and stops when GitHub has commits your branch lacks, and refuses a branch that tracks another remote or name, an odd branch name, or an origin that is a fork.

**Review again** (on the /ship row over the composer, or `/ship review [level] [+agent ...]`) has other agents read the pull request: tick Codex next to this chat's Claude, say. They only read, in parallel; their findings come back as one review card, each marked with who found it, and this chat's own agent fixes what's real and pushes. From the second round on they read only what changed since the last one.

While it watches, a row over the composer shows the loop: a ring that fills until the app looks again (every two minutes), the pull request as a link, how it stands (checks running, failing, ready to merge) and Stop; a click opens its checks by name and why each pass woke. The review keeps one card: its findings turn to Fixing, then Fixed or Skipped, in place. Once the pull request is merged, the chat offers Start fresh (a new session, no handoff) or Hand off & start fresh: the new session starts from a brief of this one, written behind the scenes like the hand-off of a full chat, plus what merged and what the review left open.

### Reactions

An agent can answer a message that needs no reply (an ok, a thanks, good news) with one emoji from a fixed set of eight, shown as a chip under your message. Now and then it comes with a few words ("Claude loves you") that fade after a few seconds.

### Meetings

Granola-style notes for your calls, fully on device (macOS 26 speech, no tokens). The audio is kept on your Mac for a week so you can click any line of the transcript and hear it (per meeting, and off or longer in Settings › Meetings). Type along the live transcript, hit **Enhance notes**, get summary and action items. Shared screens are captured automatically. Calendar nudges with a brief from past meetings, search and Ask across every meeting, Send to Slack (the whole summary, a shorter one, or only the action items).

In person, one microphone hears everyone, so there is no Me and Them: switch New meeting to **In the room** (it does so itself for a calendar event with guests and no call link) and list who's there. The transcript is one plain conversation while it records; when you stop, an agent reads it with your notes and puts the names on, from what was said (who's asked by name, who answers, who takes what). A guess is marked with a ?, a line with no clue stays Someone, and Who said what lists only the guesses, a click each. The summary reads those names.

![Meetings](docs/media/meetings.png)

### Sync

Chats, workflows, meetings and settings follow you to your other computers through a private git repo you own.

## Install

**macOS (Apple Silicon):** download the `.dmg` from [Releases](https://github.com/Radhark-Tech/those-guys/releases) and drag the app to Applications. The app is signed and notarized by Apple.

You need `claude` and/or `codex` on your PATH, logged in. On first run the app offers your existing logins as the default accounts. More accounts: any chat's model picker → **Add an account**.

Meetings need macOS 26.

## Build from source

Needs [bun](https://bun.sh) 1.3 and a Rust toolchain (`rustup`); on macOS, also `cmake` or [uv](https://docs.astral.sh/uv/), macOS 26 and Xcode, to build the meeting recorder and whisper.cpp.

```sh
bun install
bun run dev         # the app, with hot reload (Tauri dev: Vite for the page, the sidecar from source, the shell in debug)
bun run test        # unit tests (vitest, run on bun)
bun run typecheck
```

On first run the app offers your existing logins (`~/.claude`, `~/.codex`) as the "default" accounts. More accounts: open any chat's model picker → **Add an account**. The app creates a separate config folder and opens a shell pane where you log in once.

`TG_USER_DATA=/some/dir bun run dev` runs against a throwaway data folder.

Agents can drive the dev app: `bun run dev` always serves the app's MCP server, with `ui_*` tools (snapshot, click, type, key, file, eval) on top of the usual ones. Claude Code picks it up from `.mcp.json`; Codex needs `codex mcp add those-guys-dev -- nc -U "$HOME/Library/Application Support/those-guys-dev/mcp.sock"` once. See `AGENTS.md`.

Google Calendar in Meetings needs a Google OAuth client (Desktop app, Calendar API on): put its id and secret in `.env.local` as in `.env.example` before building.

## Pull requests

**A pull request that changes the design or the UI shows it.** Attach images or GIFs of the new look to the pull request's description, so a reviewer sees what changed without checking out the branch:

- A screenshot of each screen, dialog or menu that looks different; a before and an after when something that already existed changed.
- A GIF or short video for anything that moves or takes steps: an animation, a drag, a flow through several screens.
- Both themes (light and dark) when colors, borders or shadows changed.

Drag the files into the description on GitHub; they don't go in the repo. Take them from `bun run dev`, with `TG_USER_DATA` on a throwaway folder so nothing private is in the picture. A pull request with no visible change needs none.

Before opening one: `bun run typecheck` and `bun run test` pass.

<details>
<summary><b>How it works</b></summary>

- **Shell and sidecar.** The app is a [Tauri](https://tauri.app) shell (`src-tauri`, Rust) and a Bun sidecar (`sidecar`). The shell owns the OS and local data plane: windows, menu, tray, dialogs, notifications, clipboard, keychain, PTYs (`pty.rs`), project files, Git, workspace state, the editor provider, local LSP and the `tg-asset://` protocol. The sidecar runs the backend (`backend`), compiled with `bun build --compile`: agents, chats, streaming, workflows, MCP and external integrations. It asks the shell for OS capabilities through `sidecar/host`, over JSON lines on stdin/stdout (`sidecar/rpc.ts`, `src-tauri/src/rpc.rs`). The page (React, Vite) reaches the shell through the thin bridge at `src/bridge/tauri.ts`. PTYs are in Rust because node-pty's addon delivers no data on bun.
- **Bun backend** (`backend`, in the sidecar) owns agents (`agents/claude.ts` via the Claude Agent SDK, `agents/codex.ts` via `codex exec --json`), chats and integrations. Its Git/files/PTy/LSP handlers remain only as an internal fallback for PR checkouts and WSL paths, where the Bun-side runtime already resolves the project.
- **Chats** (`chats.ts`) keep one log per chat in `<userData>/chats/<id>.jsonl`. Each account keeps its own CLI session. When you switch models, the account you switch to resumes its session and gets only the turns it missed (`agents/handoff.ts`). An account with no session gets a handoff pack of the whole chat.
- **Meetings** (`meetings.ts`) record system audio and the mic through `resources/meetingd/main.swift`, a small Swift helper (Core Audio process tap + macOS 26 on-device `SpeechAnalyzer`, no tokens; with `--audio` both sides are mixed into the meeting's `audio.m4a`). `bun run meetingd` builds it into `out/meetingd`; `bun run dev` and `bun run dist:mac` run that for you (needs macOS 26 and Xcode). Each meeting is a folder in `~/those-guys/meetings` with `transcript.md` (appended live) and `summary.md`. Ask/summary chats are ordinary chats working in that folder, every chat is told where meetings live, and a workflow with `on: meeting-transcript` or `on: meeting-summary` runs after each one. `meetingd file <pt-BR|en-US> <audio>` checks the speech pipeline on its own. `meetingd mics` lists the microphones the Meetings view offers. On Apple Silicon the build bundles a signed, CPU-only whisper.cpp helper (CMake or uv required at build time). Meetings switch to it automatically if Apple Speech fails to create a shared event or runs out of retries. The first switch downloads the multilingual Whisper model (190 MB) into the app’s `whisper` folder. Audio stays local. Select the meeting language manually in this mode. Lines appear after pauses or about 15 seconds of continuous speech. While recording, `meetingd screens` (ScreenCaptureKit + Vision, on-device) watches the call's window (Gather, Meet, Teams, Zoom) and saves each new screen someone else shares, once it settles, as `snapshots/<hh-mm-ss>.jpg`. It knows a share by a wide block of text in the window (Vision OCR on a 10×10 grid; chat panels, name tags and captions are too narrow or too flat), or Meet's and Zoom's share labels, and keeps just the shared screen: the window is cut along the solid gutters of the app's stage, leaving out camera tiles and side panels. `meetingd screens <dir> <started-ms> --debug` prints what it sees, to tune its thresholds. Windows named in Settings › Meetings (part of their title or their app's name: a class, a webinar) are watched too, passed as extra arguments; they have no call around what they show, so the whole window is saved each time it settles on something new. `meetingd windows` lists the windows on screen for that setting to offer. While a meeting records and the app isn't in front, a floating pill (`pill.ts`) shows the levels; its mic opens the meeting. **Send to Slack** (`slack.ts`) posts a finished meeting's card image with its summary in the thread, through your own Slack app: the button walks you through creating it from a manifest and pasting its bot token (kept encrypted with a key in the system keychain). `TG_SLACK_API` points it at a fake Slack for testing.
- **Teams** (`teams.ts`, `crew.ts`; Workflows & teams → Teams): an orchestrator and its workers, one file each in `~/those-guys/teams` (global, synced, never mixed into workflows). New terminal → Orchestrate…, or option 3 on an approved plan, opens the orchestrator's chat with the team beside it. The orchestrator gets its own MCP server on a socket (`worker_send`, `worker_wait`, `worker_read`, `worker_stop`, `team`; Codex gets it through `-c mcp_servers.crew…`) and never edits; workers are ordinary chats in the project folder, read only in the app, running in the orchestrator's permission mode or read only. A worker set to "As many as it sees fit" runs in copies (`implementer 2`, `implementer 3`…, each its own chat); copies that edit share the folder, so the orchestrator gives each one its own files. What that mode doesn't cover is asked in the orchestrator's chat: you only talk to the orchestrator. Stop now, pick this up later stops the whole team; Resume carries on.
- **Sync** (`sync.ts`, Profile → Sync, or onboarding's first step, which on a second computer brings your name and settings and skips the rest): a repo's chats follow you to your other computers, with workflows, meetings and settings (`settings.json`: name, theme, notifications, language; each side's changes kept), through a private git repo you own. `gh` installed while the app runs is found without a restart. `~/those-guys` is the synced folder (its `.git` lives in userData); chats are mirrored into `chats/<remote>/` keyed by the project's git remote (`github.com/org/repo`), without CLI sessions or local paths, so the other computer continues them with a handoff pack. Both computers wrote the same chat: the first one pushed keeps it, the other's turns become a chat of their own. Each computer also lists its agents in `machines/`, so another one can offer to install what it lacks.
- **Windows/Linux** (`platform.ts`): native Tauri windows, shell panes, Git, LSP and the Bun sidecar run on both platforms. Windows also supports PowerShell, npm `.cmd` shims, a named pipe for agent control and WSL projects. Meeting recording and shared-screen snapshots are coming soon outside macOS.
- **Web app** (`src`): React + zustand. The pane layout is an n-ary split tree (`panes/tree.ts`), saved per project in `<userData>/ws/<project>.json`.

</details>

<details>
<summary><b>Known limits</b></summary>

- Codex runs through `codex exec`, which has no interactive approvals: the sandbox (`workspace-write`, or `read-only` in plan mode) is the permission boundary.
- Usage meters come from Claude's rate-limit events, so they appear after the first reply. Codex doesn't report limits to the CLI.
- Compact on Codex drops the thread; the next turn starts from a condensed handoff pack.
- Meetings transcribe in Português or English: the one picked, unless the first ~10 seconds of speech sound like the other (both listen until then, so nothing is lost). Speakers are only Me and Them on a call; in person, names come afterwards from what was said, never from voices.

## Install (macOS, Apple Silicon)

Download the `.dmg` from [Releases](https://github.com/Radhark-Tech/those-guys/releases), drag the app to Applications.

Build it yourself: `bun run dist:mac` → `src-tauri/target/release/bundle/dmg/*.dmg` (`bun run dist` skips the meeting helper, which needs macOS 26 and Xcode).

Google Calendar in Meetings needs a Google OAuth client (type Desktop app, in the Google Cloud project with the Calendar API on): put its id and secret in `.env.local` as in `.env.example` before building. Without them, Meetings says Calendar isn't set up in that build.

## Install (Windows)

Publishing a release runs `.github/workflows/windows.yml`, which builds the installer on Windows and attaches it to the release (`bun run dist` builds it on a Windows machine, into `src-tauri/target/release/bundle/nsis`). It isn't signed: SmartScreen asks first (**More info → Run anyway**).

## Install (Linux)

The Linux build is produced as an AppImage and `.deb` in CI. The desktop shell, sidecar, terminals, Git and editor run there; meeting recording is coming soon. Install WebKitGTK 4.1 and the tray libraries before building from source.
</details>

## License

[Apache License 2.0](LICENSE). Third-party parts keep their own: see [NOTICE](NOTICE). To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md); to report a vulnerability, [SECURITY.md](SECURITY.md).

### Trademarks and forks

The license covers the code, not the "those guys" name, logo or app icon. If you publish a fork or your own build, give it your own name and icon, and make clear it isn't made or endorsed by Radhark.

those guys isn't affiliated with or endorsed by Anthropic, OpenAI or the makers of the other agents it runs. Their names and marks belong to them.
