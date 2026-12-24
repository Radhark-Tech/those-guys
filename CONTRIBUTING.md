# Contributing

Bug reports, ideas and pull requests are welcome. For a large change, open an issue first so we can agree on the approach before you build it. Report security problems as [SECURITY.md](SECURITY.md) says, not in an issue.

## Set up

The README has what you need [to build from source](README.md#build-from-source). Then:

```sh
bun install
bun run dev         # the app, with hot reload
bun run typecheck
bun run test
```

`TG_USER_DATA=/some/dir bun run dev` uses a throwaway data folder instead of your dev one. Google Calendar and Jira need your own OAuth clients (`.env.example`); the rest works without them.

## Pull requests

- Keep each one to a single change, and say why it's needed.
- `bun run typecheck` and `bun run test` pass. Add a test when you fix a bug or add logic.
- A change to the UI shows it: see [Pull requests](README.md#pull-requests) in the README.
- No real names, tokens or customer data in code, tests or screenshots.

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
