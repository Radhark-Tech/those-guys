# Spike: what runs on bun

Before migrating anything, each Node-only piece the main process depends on was run on **bun 1.3.2** (macOS arm64), alone, in a scratch project with the app's pinned versions. Everything the app's logic needs works, except one native addon.

| Piece | Result | Notes |
| --- | --- | --- |
| `@anthropic-ai/claude-agent-sdk` 0.3.289 `query()` | ✅ | `system:init` → `assistant` → `result` handshake; `canUseTool`, `PreToolUse` hooks, `setPermissionMode`, `supportedModels`, `interrupt` all present. Run with an empty `CLAUDE_CONFIG_DIR`, so no account or quota was touched. |
| `@modelcontextprotocol/sdk` 1.30.1 on a Unix socket | ✅ | `McpServer` + `StdioServerTransport(sock, sock)` per connection, a client over `nc -U`: `listTools` and `callTool` round trip (the app's `mcp.ts` shape). |
| `vscode-jsonrpc/node` + `tsc --lsp --stdio` (TypeScript 7 native) | ✅ | `initialize` answered with capabilities (the app's `lsp.ts` shape). |
| `bun build --compile` | ✅ | One 60 MB executable with the SDK, the MCP SDK and jsonrpc inside; it drove the SDK when given the path of the native `claude` binary (219 MB, shipped as a resource, as the app already does). |
| `vitest` under bun (`bun --bun x vitest run`) | ✅ after one fix | 203/204 at first: `parseGuide`'s `lenient()` read V8's error text (`after JSON at position N`), which JavaScriptCore does not print. It now finds the end of the first whole value by scanning, on any engine. 37/37 files, 204/204 tests. |
| `node-pty` 1.1.0 | ❌ | The addon loads and `fork` succeeds, but no `onData` and no `onExit` ever fire under bun (and `Bun.spawn({ terminal })` does not exist in 1.3.2). **PTYs move to Rust** (`portable-pty`, the crate HostApp's core already uses), behind the same `pty.ts` API. |

Decision: the app's logic (`src/main`) runs as a **bun sidecar** (compiled); the Rust shell owns the windows, the OS's APIs and the PTYs.
