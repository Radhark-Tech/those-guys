# Agent notes

## Checking a change in the running app

`bun run dev` starts the app from source with its MCP server always on. In dev builds it adds `ui_*` tools that read and drive the window the way a user would, so nothing takes over the screen.

Connect once:

- Claude Code: `.mcp.json` in the repo adds `those-guys-dev`; approve it when asked.
- Codex: `codex mcp add those-guys-dev -- nc -U "$HOME/Library/Application Support/those-guys-dev/mcp.sock"`

The socket is `<data folder>/mcp.sock`; `TG_USER_DATA=/dir bun run dev` moves it to `/dir/mcp.sock`.

Then:

1. Run `bun run dev` in the background and wait for the window (the socket exists once the app is up).
2. `ui_snapshot` lists what's on screen, each element with a ref (`r12`), label and state, plus the open dialog and the toast.
3. Act with `ui_click`, `ui_type` (optionally pressing Enter) or `ui_key` (`Escape`, `s` + `meta` for ⌘S). Each returns a fresh snapshot; refs change every time.
4. File pickers can't be reached: `ui_file` hands a file from disk to an `<input type="file">` instead.
5. `ui_eval` runs a JavaScript expression in the page for anything else.

Permission, plan and question prompts from other agents are the user's to answer: the ui tools refuse those clicks, and `ui_eval` must not be used to get around that.
