# Build from source

Needs [bun](https://bun.sh) 1.3 and a Rust toolchain (`rustup`); on macOS, also `cmake` or [uv](https://docs.astral.sh/uv/), macOS 26 and Xcode, to build the meeting recorder and whisper.cpp.

On Windows you also need the WebView2 runtime (Windows 11 has it) and the MSVC build tools; on Linux, WebKitGTK 4.1 and the system tray libraries.

```sh
bun install
bun run dev         # the app, with hot reload (Tauri dev: Vite for the page, the sidecar from source, the shell in debug)
bun run test        # unit tests (vitest, run on bun)
bun run typecheck
```

On first run the app offers your existing logins (`~/.claude`, `~/.codex`) as the "default" accounts. More accounts: open any chat's model picker → **Add an account**. The app creates a separate config folder and opens a shell pane where you log in once.

`TG_USER_DATA=/some/dir bun run dev` runs against a throwaway data folder.

Agents can drive the dev app: `bun run dev` always serves the app's MCP server, with `ui_*` tools (snapshot, click, type, key, file, eval) on top of the usual ones. Claude Code picks it up from `.mcp.json`; Codex needs `codex mcp add those-guys-dev -- nc -U "$HOME/Library/Application Support/those-guys-dev/mcp.sock"` once. See [AGENTS.md](../AGENTS.md).

## Installers

### macOS

Build it yourself: `bun run dist:mac` → `src-tauri/target/release/bundle/dmg/*.dmg` (`bun run dist` skips the meeting helper, which needs macOS 26 and Xcode).

Google Calendar in Meetings needs a Google OAuth client (type Desktop app, in the Google Cloud project with the Calendar API on): put its id and secret in `.env.local` as in `.env.example` before building. Without them, Meetings says Calendar isn't set up in that build.

### Windows

Running `.github/workflows/windows.yml` by hand builds the installer on Windows and attaches it to the release (`bun run dist` builds it on a Windows machine, into `src-tauri/target/release/bundle/nsis`). It isn't signed: SmartScreen asks first (**More info → Run anyway**).

### Linux

The Linux build is produced as an AppImage and `.deb` in CI. The desktop shell, sidecar, terminals, Git and editor run there; meeting recording is coming soon. Install WebKitGTK 4.1 and the tray libraries before building from source.
