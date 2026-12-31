<p align="center">
  <img src="resources/icon.png" width="96" alt="those guys">
</p>

<h1 align="center">those guys</h1>

<p align="center">
  <b>Your coding agents, your code, your reviews and your meetings in one window.</b>
</p>

<p align="center">
  <a href="https://github.com/Radhark-Tech/those-guys/releases/download/v1.0.14/Those.guys_1.0.14_aarch64.dmg"><img src="docs/media/download-macos.svg" height="44" alt="Download for macOS"></a>
  <a href="https://github.com/Radhark-Tech/those-guys/releases/download/v1.0.5/Those.guys_1.0.5_x64-setup.exe"><img src="docs/media/download-windows.svg" height="44" alt="Download for Windows"></a>
</p>

<p align="center">
  <a href="#what-it-fixes">What it fixes</a> ·
  <a href="#meetings">Meetings</a> ·
  <a href="#install">Install</a> ·
  <a href="docs/features.md">Docs</a>
</p>

<p align="center">
  <img src="docs/media/hero.webp" alt="those guys with two agents and a shell side by side, half in the dark theme and half in the light one, with a chat open on a phone">
</p>

those guys is a free, open source desktop app for people who build with coding agents. It runs the Claude Code, Codex, OpenCode and Antigravity you already have, on the accounts you already pay for.

Writing code got fast. Keeping up with it didn't: more agents to watch, more pull requests to read, and the decisions behind them stuck in a call nobody wrote down. That is the part this app is for.

## What it fixes

- **Too many terminals.** Agents and shells sit side by side, per project. The sidebar shows who is working, who is done and who needs you.
- **Hitting a limit mid-task.** Switch model, agent or account in the same chat and it carries on with the context. Or send the prompt when your limit resets.
- **Reviewing takes longer than writing.** Every pull request comes with a guided tour and the risky lines marked on the diff. Ask about it, comment and approve without leaving.
- **Babysitting pull requests.** `/ship` opens the pull request, reviews it, and wakes the agent when checks fail or someone comments. It never merges and never force-pushes.
- **Stuck at your desk while agents run.** Follow a chat, answer it or start a new one [from your phone](relay/README.md). It is end-to-end encrypted, through a small relay you host.
- **Doing the same chore every week.** Describe a loop in a sentence. It runs on a schedule, after a meeting or when an issue comes in.
- **Decisions lost in calls.** Meetings become notes and tasks your agents can read.

![A pull request's guided tour, with the lines to check marked on the diff](docs/media/review.png)

## Meetings

Your agent knows the code. It doesn't know what the team agreed on this morning, unless you paste it in. Here, it does.

![A meeting's summary, decisions and action items beside its transcript](docs/media/meeting.webp)

- **No bot in the call.** It records your Mac's audio and transcribes it on the device. Recordings stay on your Mac and are deleted after a week, or never kept.
- **Notes you can use.** A summary, the decisions, and action items with an owner and a date. The agent you pick writes them.
- **Ready before the call.** Google Calendar shows what's next, with what was left open last time.
- **Ask any meeting.** "What did we decide about the cache?" works across all of them, and from any coding chat.
- **In person too.** One microphone, and it works out who said what.

Meetings are plain Markdown files in a folder on your computer.

## Works with

| | |
| --- | --- |
| **Agents** | Claude Code, Codex, OpenCode, Antigravity |
| **Code** | GitHub pull requests and issues, git worktrees, your VS Code theme, MCP servers |
| **Work** | Google Calendar, Slack, Jira, Linear |

There are 32 color themes, half dark and half light, and it can follow macOS.

## Install

Download it with the buttons at the top, or pick a version from [Releases](https://github.com/Radhark-Tech/those-guys/releases). On macOS, open the `.dmg` and drag the app to Applications. It is signed and notarized by Apple.

| | |
| --- | --- |
| **macOS** | Apple Silicon. Meetings need macOS 26. |
| **Windows** | 64-bit (x64). The installer isn't signed yet, so SmartScreen asks first: **More info**, then **Run anyway**. It can be a version behind macOS. |
| **Linux** | [Build from source](docs/building.md). No meeting recording yet. |

You need at least one agent installed and signed in:

- **Claude Code:** install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`
- **Codex:** install [Codex](https://developers.openai.com/codex/cli) and run `codex login`
- **OpenCode:** install [OpenCode](https://opencode.ai) and run `opencode auth login`
- **Antigravity:** install its CLI and sign in with `agy`

## Wait, what are you selling me?

Nothing. There is no subscription and no account to create. Your agents' usage counts toward your own plans, and your chats and meetings live on your computer. What you ask an agent goes to that agent's provider, as it does in the terminal.

## Documentation

- [Features](docs/features.md)
- [Build from source](docs/building.md)
- [How it works, and known limits](docs/how-it-works.md)
- [Use it from your phone](relay/README.md)

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Report a vulnerability as [SECURITY.md](SECURITY.md) says.

## License

[Apache License 2.0](LICENSE). Third-party parts keep their own: see [NOTICE](NOTICE).

The license covers the code, not the "those guys" name, logo or app icon. If you publish a fork or your own build, give it your own name and icon, and make clear it isn't made or endorsed by Radhark.

those guys isn't affiliated with or endorsed by Anthropic, OpenAI or the makers of the other agents it runs. Their names and marks belong to them.
