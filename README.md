# those guys

A desktop app for developers: terminal-native chats across your Claude and Codex accounts, your own shells in a free-form pane layout, and a code editor, in one window. The design reference is `design/prototype.html`.

## Run

```sh
pnpm install        # also rebuilds node-pty for Electron
pnpm dev            # app with hot reload
pnpm test           # pane-tree and handoff tests
pnpm typecheck
```

Needs `claude` and/or `codex` on your PATH, logged in. On first run the app offers your existing logins (`~/.claude`, `~/.codex`) as the "default" accounts. More accounts: open any chat's model picker → **Add an account**. The app creates a separate config folder and opens a shell pane where you log in once.

`TG_USER_DATA=/some/dir pnpm dev` runs against a throwaway data folder.

## How it works

- **Main process** (`src/main`) owns the processes: shells (`pty.ts`, node-pty), agents (`agents/claude.ts` via the Claude Agent SDK, `agents/codex.ts` via `codex exec --json`), git status and project-scoped file access.
- **Chats** (`chats.ts`) keep one log per chat in `<userData>/chats/<id>.jsonl`. Each account keeps its own CLI session. When you switch models, the account you switch to resumes its session and gets only the turns it missed (`agents/handoff.ts`). An account with no session gets a handoff pack of the whole chat.
- **Renderer** (`src/renderer`): React + zustand. The pane layout is an n-ary split tree (`panes/tree.ts`), saved per project in `<userData>/ws/<project>.json`.

## Known limits (v0.1)

- Codex runs through `codex exec`, which has no interactive approvals: the sandbox (`workspace-write`, or `read-only` in plan mode) is the permission boundary. Inline approvals for Codex need its app-server protocol.
- Usage meters come from Claude's rate-limit events, so they appear after the first reply. Codex doesn't report limits to the CLI.
- Compact on Codex drops the thread, and the next turn starts from a condensed handoff pack.
- Workflows and Meetings are not built yet.

## Install (macOS, Apple Silicon)

Download the `.dmg` from [Releases](https://github.com/Radhark-Tech/those-guys/releases), drag the app to Applications. The build isn't notarized, so the first launch is blocked: open **System Settings → Privacy & Security → Open Anyway**, or run `xattr -dr com.apple.quarantine "/Applications/Those guys.app"`.

Build it yourself: `pnpm dist` → `dist/*.dmg`.
