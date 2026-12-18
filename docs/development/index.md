# Contributing

How to report a problem, pick up work and get a pull request merged.

## Issues

All work starts from a [GitHub issue](https://github.com/niradler/orc/issues).

| You want to | Do this |
| --- | --- |
| Report a bug | Open an issue with the `bug` label: what you ran, what you expected, what happened, and the ORC version (`orc --version`). |
| Ask for a feature | Open an issue with the `enhancement` label and the problem it solves. Add an `area:` label (`area: sessions`, `area: mcp`, `area: flows`, ...). |
| Pick something up | Comment on the issue before you start. `good first issue` and `help wanted` are open to anyone. |
| Report a security problem | Do not open an issue. Follow [SECURITY.md](https://github.com/niradler/orc/blob/master/SECURITY.md). |

```bash
gh issue list -R niradler/orc --label "good first issue"
gh issue create -R niradler/orc --label bug --title "..." --body "..."
```

## Pull requests

1. Fork the repo, or branch from `master` if you have write access. Never commit to `master`.
2. Keep one PR per issue. Reference it in the body (`Fixes #123`).
3. Run the [pull-request checks](./build-and-test.md#before-you-open-a-pr). The pre-commit hook checks lint and formatting; the pre-push hook tests changed packages plus browser sanity, and those checks are the merge gate. `bun run ci:full` runs only before a release.
4. Update the docs page your change affects, in the same PR (see [Docs](#docs)).
5. Open the PR:

```bash
git switch -c fix/session-resume
git commit -m "Resume archived sessions from the Sessions page"
git push -u origin fix/session-resume
gh pr create --fill
```

PRs are squash-merged, so the PR title becomes the commit message. Write it as what changes for the user.

## Conventions

- Bun workspaces, TypeScript strict, ESM only, [Biome](https://biomejs.dev) for lint and format.
- Zod schemas are the contract for API routes, config and CLI arguments. Shared types live in `@orcai/core/types`; IDs come from `ulid()` in `@orcai/core/ids`.
- Import from the specific module; no barrel re-exports.
- Comments only for intent the code cannot show.
- UI work follows [DESIGN.md](https://github.com/niradler/orc/blob/master/DESIGN.md); e2e selectors use `data-testid`.
- Every package shares one version. Releases bump them together; PRs don't.

[AGENTS.md](https://github.com/niradler/orc/blob/master/AGENTS.md) has the full rule set coding agents follow in this repo.

## Docs

This site is built from `docs/` with [VitePress](https://vitepress.dev).

```bash
bun run docs:dev      # http://127.0.0.1:5173/orc/ with live reload
bun run docs:build    # fails on dead links
```

- A change to user-visible behavior, a CLI command, an MCP tool, a REST route, a config key or install steps updates the matching page in `docs/docs/`.
- A new page goes into the sidebar in `docs/.vitepress/config.ts`.
- Ask “What will the reader do differently or understand better?” Document changes to steps, choices or expectations. Keep fixes that restore expected behavior in the PR and regression tests. Put API contracts in the reference and implementation details in internal notes.
- Keep the README text-only. Add a new guide to the [feature guide](../docs/what-is-orc.md) and agent index in `docs/public/llms.txt` where relevant.

### Refresh the product tour

Run `bun docs/refresh-tour.ts` from the repository root after changing a featured screen. Install ImageMagick 7 and Playwright Chromium first. The command uses the isolated browser runner and synthetic checkout data to regenerate all five assets. Never use a real workspace.

Check the chart, Inspector timeline and diff in every frame. Check all four stills and preview the homepage on desktop and phone. Fix clipped controls, placeholder errors and private data before committing. Keep the same filenames when replacing a capture.

After a docs change merges, a maintainer publishes it from an up-to-date `master` with `bun run docs:deploy`. It builds the site locally and pushes it to the `gh-pages` branch, which GitHub Pages serves.
