# Features

Every part of the app in more detail. The short version is in the [README](../README.md).

## Sessions: chats and shells, tiled

![Two chats and a shell tiled side by side](media/sessions.png)

Terminal-native chats next to your own shells (`make dev`, `ngrok`, anything) in a free-form split layout, saved per project. A sidebar keeps every session, done ones included, to pick up later.

## One model picker, every account

Models grouped by the account they belong to: several Claude and Codex logins side by side. Pick one and keep talking. The new model resumes with only the turns it missed.

Without opening it: double-click the model for the ones you used last, swipe sideways on it to go through them, and scroll up or down on it to change the reasoning effort.

![Model picker](media/model-picker.png)

## Split screen

Two projects at once, or one project twice. Each side is the whole app: its own tabs, views and sessions. Middle-click a project tab to split it, drag tabs across.

## Code

A VS Code–grade editor (Monaco) per project: file tree, search, diffs, your VS Code theme.

![Code](media/code.png)

## Review

Every PR waiting on you, across all repos. An agent writes a guided tour of the change, flags spot-checks right on the diff lines, and answers questions about the PR (⌘J). Comment and submit to GitHub without leaving the app.

![Review](media/review.png)

## Teams

One orchestrator, many workers. The orchestrator plans and validates, workers implement and review, copies spin up as needed. You only talk to the orchestrator.

![Teams](media/teams.png)

## Loops

Automations that run on your Claude or Codex account: on demand, on a schedule, or after a meeting. Built by describing them in a sentence.

![A loop that turns bug reports into draft PRs](media/loops.png)

## Ship

`/ship` in a chat asks nothing: it commits what's uncommitted, pushes the branch and opens its pull request, then the chat reviews the change (a Code review card: each finding with its file and line, Apply fixes), fixes the real problems and pushes. From there the app watches the pull request and wakes the chat when its checks fail, it conflicts or someone comments, until it is merged or closed; the watch lists under Loops with Stop, and `/ship stop` ends it. It never merges and never force-pushes. Run on the default branch, it goes by what the repository does: one that has merged pull requests gets a branch of its own (`ship/<name>`) and its pull request; one that never has is asked, that or a push straight to the default branch.

`/ship <pull request URL>` looks after a pull request that's already open, pushing nothing: the chat reviews it and the app watches it the same way. Your checkout never changes branch: when it's on another one, the pull request's branch gets a worktree of its own, removed once the watch ends. A pull request from a fork or another repository is reviewed only.

`/ship [low|…|max] [<pr#>|<pr url>|stop|terms] [+bot ...]`: `+coderabbitai` (any GitHub bot) also wakes the chat for that bot's comments, which are ignored otherwise; `+codex` (one of your agent accounts) adds it as a reviewer. `/ship:steward` only watches, with no review first. `/ship terms` lists what it does and never does: it runs only from a message you type (never a loop, a schedule or an agent), never forces a push and stops when GitHub has commits your branch lacks, and refuses a branch that tracks another remote or name, an odd branch name, or an origin that is a fork.

**Review again** (on the /ship row over the composer, or `/ship review [level] [+agent ...]`) has other agents read the pull request: tick Codex next to this chat's Claude, say. They only read, in parallel; their findings come back as one review card, each marked with who found it, and this chat's own agent fixes what's real and pushes. From the second round on they read only what changed since the last one.

While it watches, a row over the composer shows the loop: a ring that fills until the app looks again (every two minutes), the pull request as a link, how it stands (checks running, failing, ready to merge) and Stop; a click opens its checks by name and why each pass woke. The review keeps one card: its findings turn to Fixing, then Fixed or Skipped, in place. Once the pull request is merged, the chat offers Start fresh (a new session, no handoff) or Hand off & start fresh: the new session starts from a brief of this one, written behind the scenes like the hand-off of a full chat, plus what merged and what the review left open.

## Reactions

An agent can answer a message that needs no reply (an ok, a thanks, good news) with one emoji from a fixed set of eight, shown as a chip under your message. Now and then it comes with a few words ("Claude loves you") that fade after a few seconds.

## Meetings

Granola-style notes for your calls, fully on device (macOS 26 speech, no tokens). The audio is kept on your Mac for a week so you can click any line of the transcript and hear it (per meeting, and off or longer in Settings › Meetings). Type along the live transcript, hit **Enhance notes**, get summary and action items. Shared screens are captured automatically. Calendar nudges with a brief from past meetings, search and Ask across every meeting, Send to Slack (the whole summary, a shorter one, or only the action items).

In person, one microphone hears everyone, so there is no Me and Them: switch New meeting to **In the room** (it does so itself for a calendar event with guests and no call link) and list who's there. The transcript is one plain conversation while it records; when you stop, an agent reads it with your notes and puts the names on, from what was said (who's asked by name, who answers, who takes what). A guess is marked with a ?, a line with no clue stays Someone, and Who said what lists only the guesses, a click each. The summary reads those names.

![Meetings home: what is coming up on the calendar, and Ask across every meeting](media/meetings-home.webp)

## Sync

Chats, workflows, meetings and settings follow you to your other computers through a private git repo you own.

## Events & Webhooks

[Send signed events and filtered status snapshots](events-webhooks.md) to your own receiver. Includes local Python and TypeScript examples.
