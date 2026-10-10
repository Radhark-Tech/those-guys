<p align="center">
  <img src="resources/icon.png" width="96" alt="those guys">
</p>

<h1 align="center">those guys</h1>

<p align="center">
  <b>Your whole dev crew in one window.</b><br>
  Claude and Codex chats, your shells, your code, PR reviews and meetings, side by side.
</p>

<p align="center">
  <a href="https://github.com/Radhark-Tech/those-guys/releases/latest"><b>Download for macOS</b></a> ·
  <a href="#features">Features</a> ·
  <a href="#build-from-source">Build from source</a>
</p>

<!-- TODO hero: 10-15s GIF, Sessions with a chat + shell tiled, switch model mid-chat, open Code beside. Save as docs/media/hero.gif -->
> **Hero GIF goes here:** tiled chat + shell, model switch mid-chat, Code opened beside.

---

## Why

Agent CLIs live in terminals. Terminals don't know about your other accounts, your PRs, your meetings or each other. **those guys** puts a calm desktop around the CLIs you already use: they stay the engine, the app adds the cockpit.

- **Uses what you have.** Runs your logged-in `claude` and `codex`. No API keys, no extra bill.
- **Many accounts, one chat.** Switch model or account mid-conversation; context just continues.
- **Local first.** Meetings transcribe on device; audio is never saved.

## Features

### Sessions: chats and shells, tiled

Terminal-native chats next to your own shells (`make dev`, `ngrok`, anything) in a free-form split layout, saved per project. A sidebar keeps every session, done ones included, to pick up later.

> **Screenshot:** Sessions view, 3 panes (Claude chat, Codex chat, shell), sidebar with status dots.

### One model picker, every account

Models grouped by the account they belong to: several Claude and Codex logins side by side. Pick one and keep talking. The new model resumes with only the turns it missed.

> **Screenshot:** model picker open, two Claude accounts + one Codex, effort levels.

### Split screen

Two projects at once, or one project twice. Each side is the whole app: its own tabs, views and sessions. Middle-click a project tab to split it, drag tabs across.

![Split screen and meetings](src/renderer/src/assets/news/split-meetings.gif)

### Quick bar

Double-tap left ⌘ anywhere on your Mac. Ask a quick question, drop a screenshot, send it to a running session, or start recording a meeting.

![Quick bar](src/renderer/src/assets/news/quick-bar.gif)

### Code

A VS Code–grade editor (Monaco) per project: file tree, search, diffs, your VS Code theme.

> **Screenshot:** Code view, explorer + diff open.

### Review

Every PR waiting on you, across all repos. An agent writes a guided tour of the change, flags spot-checks right on the diff lines, and answers questions about the PR (⌘J). Comment and submit to GitHub without leaving the app.

> **Screenshot:** Review Guide tab with amber spot-check callouts + Ask card open.

### Teams

One orchestrator, many workers. The orchestrator plans and validates, workers implement and review, copies spin up as needed. You only talk to the orchestrator.

> **Screenshot:** orchestrator chat with team tree on the right, live worker card.

### Workflows

Automations that run on your Claude or Codex account: on demand, on a schedule, or after a meeting. Built by describing them in a sentence.

> **Screenshot:** Workflows editor + a run.

### Ship

The pink sailboat beside Done. The chat's model drafts the PR name, commit message and description from the diff; you confirm, the app commits, pushes and opens the PR.

<!-- TODO: short GIF, hover sailboat → SHIP! → drafted questions → PR link. docs/media/ship.gif -->
> **GIF:** Ship flow, sailboat hover to opened PR.

### Meetings

Granola-style notes for your calls, fully on device (macOS 26 speech, no tokens, audio never written). Type along the live transcript, hit **Enhance notes**, get summary and action items. Shared screens are captured automatically. Calendar nudges with a brief from past meetings, search and Ask across every meeting, Send to Slack.

> **Screenshot:** a meeting with notes + transcript drawer + snapshots.

### Sync

Chats, workflows, meetings and settings follow you to your other computers through a private git repo you own.

## Install

**macOS (Apple Silicon):** download the `.dmg` from [Releases](https://github.com/Radhark-Tech/those-guys/releases) and drag the app to Applications. The build isn't notarized yet, so the first launch is blocked: **System Settings → Privacy & Security → Open Anyway**, or

```sh
xattr -dr com.apple.quarantine "/Applications/Those guys.app"
```

You need `claude` and/or `codex` on your PATH, logged in. On first run the app offers your existing logins as the default accounts. More accounts: any chat's model picker → **Add an account**.

Meetings need macOS 26.

## Build from source

Needs Node 24 and pnpm 10 (Meetings also need Xcode, to build the Swift recorder).

```sh
pnpm install        # also rebuilds node-pty for Electron
pnpm dev            # app with hot reload
pnpm test           # unit tests (vitest)
pnpm typecheck
pnpm dist           # dist/*.dmg
```

`TG_USER_DATA=/some/dir pnpm dev` runs against a throwaway data folder.

Google Calendar in Meetings needs a Google OAuth client (Desktop app, Calendar API on): put its id and secret in `.env.local` as in `.env.example` before building.

<details>
<summary><b>How it works</b></summary>

- **Main process** (`src/main`) owns the processes: shells (`pty.ts`, node-pty), agents (`agents/claude.ts` via the Claude Agent SDK, `agents/codex.ts` via `codex exec --json`), git status and project-scoped file access.
- **Chats** (`chats.ts`) keep one log per chat in `<userData>/chats/<id>.jsonl`. Each account keeps its own CLI session. When you switch models, the account you switch to resumes its session and gets only the turns it missed (`agents/handoff.ts`). An account with no session gets a handoff pack of the whole chat.
- **Meetings** (`meetings.ts`) record system audio and the mic through `resources/meetingd/main.swift` (Core Audio process tap + macOS 26 `SpeechAnalyzer`). Each meeting is a folder in `~/those-guys/meetings` with `transcript.md`, `notes.md`, `summary.md` and `snapshots/`. `meetingd screens` (ScreenCaptureKit + Vision) saves each screen someone shares. A workflow with `on: meeting-transcript` or `on: meeting-summary` runs after each one. **Send to Slack** (`slack.ts`) posts through your own Slack app.
- **Teams** (`teams.ts`, `crew.ts`): the orchestrator gets its own MCP server on a socket (`worker_send`, `worker_wait`, `worker_read`, `worker_stop`, `team`) and never edits; workers are ordinary chats in the project folder, in the orchestrator's permission mode or read only.
- **Sync** (`sync.ts`): `~/those-guys` is the synced folder; chats are mirrored into `chats/<remote>/` keyed by the project's git remote, so another computer continues them with a handoff pack.
- **Renderer** (`src/renderer`): React + zustand. The pane layout is an n-ary split tree (`panes/tree.ts`), saved per project.

</details>

<details>
<summary><b>Known limits</b></summary>

- Codex runs through `codex exec`, which has no interactive approvals: the sandbox (`workspace-write`, or `read-only` in plan mode) is the permission boundary.
- Usage meters come from Claude's rate-limit events, so they appear after the first reply. Codex doesn't report limits to the CLI.
- Compact on Codex drops the thread; the next turn starts from a condensed handoff pack.
- Meetings transcribe in one language per meeting (Português or English). Speakers are only Me and Them.

</details>
