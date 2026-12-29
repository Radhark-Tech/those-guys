# Security

## Report a vulnerability

Please don't open a public issue. Report it privately on GitHub: this repository's **Security** tab, then **Report a vulnerability**.

Include the app version, your OS, the steps to reproduce it and what an attacker gains. Leave out real tokens and private chats.

We aim to reply within 5 business days, and to agree with you on when the details go public.

## Supported versions

Only the [latest release](https://github.com/Radhark-Tech/those-guys/releases/latest) gets security fixes.

## What the app can do

those guys runs coding agents and shells on your computer, with your user's permissions. A command you typed or approved doing what it says is not a vulnerability. These are the boundaries we care about:

- **Permission modes and prompts**: an agent acting beyond the mode the chat is in, or without the approval it needs.
- **Untrusted content**: a pull request, repository, issue, web page or message that runs code or gets at data without the user agreeing to it.
- **Tokens**: integration tokens are encrypted on disk with a key kept in the system keychain. Anything that leaks them, to logs, chats or another program, counts.
- **Someone else's code**: in a pull request's checkout, agents don't load the hooks, MCP servers or settings that come with it, and git runs none of its hooks. The same goes for a project you open or clone until you say you trust it; its linters and the language servers that would run its code stay off too. Git still reads the `.git/config` of a folder you open, so don't open one that came with its `.git` from someone you don't trust.
- **Local sockets**: on macOS and Linux, the app's MCP sockets accept only the current user, and not from inside an agent's sandbox. Windows' pipe has no sandbox check yet.
- **Sync**: whoever can push to your sync repository can change your chats, notes and what your loops remember. Workflows that arrive from it stay off until you turn them on.
- **Phone access**: traffic between phone and computer is end-to-end encrypted, but whoever runs the relay serves the phone's page and has to be trusted. The iOS app brings its own page, so its relay carries only ciphertext. Its keys are in the iOS Keychain, HTML files open in a sandbox without them, and notifications carry the chat's title only encrypted for that phone. A paired phone also sees the computer's battery level, the names of your open sessions, the titles, times and guests' names of today's and the next week's meetings, how many tokens your agents wrote, how many of your pull requests were merged each day (asked from GitHub's CLI on your computer), and which account and model each chat runs on. It can open the web apps your open projects are running, and only those ports; while such a preview is open, other apps on that phone could reach it too. It can also send files of up to 20 MB to go with a message (saved where pasted files are), rename or fork a chat, make one a favorite, schedule or queue a message, list a chat's commands and what you wrote in the last month's chats, and turn Codex's fast mode on or off. See [relay/README.md](relay/README.md) and [push/README.md](push/README.md).
- **Updates**: anything that makes the app install a build we didn't publish.

Bugs in Claude Code, Codex or another agent's CLI belong to their own projects, unless the way the app uses them causes the problem.
