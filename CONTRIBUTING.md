# Contributing

Bug reports, ideas and pull requests are welcome. For a large change, open an issue first so we can agree on the approach before you build it. Report security problems as [SECURITY.md](SECURITY.md) says, not in an issue.

## Set up

[Build from source](docs/building.md). Then:

```sh
bun install
bun run dev         # the app, with hot reload
bun run typecheck
bun run test
```

`TG_USER_DATA=/some/dir bun run dev` uses a throwaway data folder instead of your dev one. Google Calendar and Jira need your own OAuth clients (`.env.example`); the rest works without them.

## Pull requests

- Keep each one to a single change, and say why it's needed.
- Title it like a [conventional commit](https://www.conventionalcommits.org): `type(scope): what changes`, as in `fix(meetings): keep the transcript when recording stops early`. The type is `feat`, `fix`, `docs`, `refactor`, `test`, `ci` or `chore`; the scope is the part of the app it touches. Pull requests are squashed, so the title becomes the commit on `main`; your own commits can be named as you like.
- `bun run typecheck` and `bun run test` pass. Add a test when you fix a bug or add logic.
- A change to the UI shows it: see [Show UI changes](#show-ui-changes).
- No real names, tokens or customer data in code, tests or screenshots.

## Show UI changes

**A pull request that changes the design or the UI shows it.** Attach images or GIFs of the new look to the pull request's description, so a reviewer sees what changed without checking out the branch:

- A screenshot of each screen, dialog or menu that looks different; a before and an after when something that already existed changed.
- A GIF or short video for anything that moves or takes steps: an animation, a drag, a flow through several screens.
- Both themes (light and dark) when colors, borders or shadows changed.

Drag the files into the description on GitHub; they don't go in the repo. Take them from `bun run dev`, with `TG_USER_DATA` on a throwaway folder so nothing private is in the picture. A pull request with no visible change needs none.

The `ui-screenshots` check fails when a pull request touches `.tsx`, `.css`, image or font files in `src/` or `resources/` and its description has no image or video. Add one to the description and it runs again by itself. If nothing looks different (a refactor, say), mention it and a maintainer will add the `no-visual-change` label.

## Sign off your commits

We use the [Developer Certificate of Origin](https://developercertificate.org) (DCO) instead of a contributor agreement. By signing off, you certify that you wrote the change or otherwise have the right to submit it under this project's license. Add the sign-off with `-s`:

```sh
git commit -s -m "Fix the thing"
```

It adds a line with the name and email from your Git config:

```
Signed-off-by: Your Name <you@example.com>
```

Forgot it? `git commit --amend -s` fixes the last commit, `git rebase --signoff main` a whole branch.

## License

Contributions are licensed under the [Apache License 2.0](LICENSE), like the rest of the project.
