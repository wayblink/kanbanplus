# Local CI: `pnpm verify` and the pre-push hook

`pnpm verify` runs the same checks as
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml), sequentially on your
machine and stopping at the first failure so you know exactly which gate
blocked you. CI spreads those checks across three parallel jobs (`static`,
`unit`, `browser`) so they report independently; locally they run in the fixed
order below. Use it before pushing or merging into `main`, so a red build is
caught on your machine instead of on GitHub. `pnpm verify:fast` runs the same
sequence minus the three browser checks for quick iteration; it is not a
replacement for the full run before `main`.

## First-time setup

You need Node 26 (pinned in `.nvmrc`) and pnpm 10.32.1 (pinned by
`packageManager` in `package.json`). The verify script's preflight compares the
running Node major with `.nvmrc` and exits with a switch hint when they differ.

```bash
# Node 26 first, e.g. `nvm use`, `fnm use`, or a Node 26 binary on PATH.
corepack enable                 # optional: gets the pnpm version from packageManager
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
```

The last command downloads Playwright's Chromium once into the user-level
Playwright cache. On Linux CI the workflow runs
`pnpm exec playwright install --with-deps chromium` so system libraries are
included too; on a developer machine plain `install chromium` is normally
enough. You only need to redo it after a Playwright upgrade changes the browser
revision.

## Commands

| Command              | What it does                                                                            |
| :------------------- | :-------------------------------------------------------------------------------------- |
| `pnpm verify`        | Full local CI: all nine steps below, in the order listed                                |
| `pnpm verify:fast`   | Same sequence, but skips only steps 8–10 (the three browser checks)                     |
| `pnpm hooks:install` | Sets `core.hooksPath` to `.githooks` for this clone; run once per clone, safe to repeat |
| `git push`           | After `hooks:install`, runs `pnpm verify` before pushing; a failure aborts the push     |

`pnpm verify` runs `pnpm install --frozen-lockfile` itself as step 1, so it does
not modify `pnpm-lock.yaml`; a stale lockfile fails the run. Every step prints
its title and exact command. The first failing step ends the run with that
step's exit code and names the step and command in the error line.

## What runs, in order

| #   | CI job                                  | Local step (`pnpm verify`)                             | CI step                         |
| :-- | :-------------------------------------- | :----------------------------------------------------- | :------------------------------ |
| 1   | all three                               | `pnpm install --frozen-lockfile`                       | Install                         |
| 2   | static, browser (unit builds in step 6) | `pnpm -r build`                                        | Build                           |
| 3   | static                                  | `pnpm -r typecheck`                                    | Typecheck                       |
| 4   | static                                  | `pnpm lint`                                            | Lint                            |
| 5   | static                                  | `pnpm format:check`                                    | Format check                    |
| 6   | unit                                    | `pnpm test`                                            | Unit tests (first command)      |
| 7   | unit                                    | `node --test packages/dsh/test/*.test.js`              | Unit tests (second command)     |
| 8   | browser                                 | `pnpm --filter @wayblink/kanbanplus-web browser-check` | Browser checks (first command)  |
| 9   | browser                                 | `pnpm --filter @wayblink/kanbanplus-web drag-check`    | Browser checks (second command) |
| 10  | browser                                 | `pnpm --filter @wayblink/kanbanplus-web bulk-check`    | Browser checks (third command)  |

Node 26 is pinned in `.nvmrc` and enforced by verify's preflight; every CI job's
`actions/setup-node` pins the same major. The Pi host types cache in the
`static` job is a speed-up for step 3, not a separate check:
`pnpm -r typecheck` materialises `packages/pi/.host-types` itself when needed.
The browser job's browser-install step corresponds to the one-time
`pnpm exec playwright install chromium` above; verify checks that the browser
exists instead of installing it.

## Browser checks use Playwright's Chromium only

For steps 8–10, verify resolves Playwright's bundled Chromium (the same lookup
as CI) and sets `CHROME_PATH` to that executable for all three commands,
overriding any inherited value. It never falls back to a system Chrome
installation. If the browser binary is missing, verify stops before the browser
steps, prints the expected path, and tells you to run:

```bash
pnpm exec playwright install chromium
```

`drag-check` and `bulk-check` launch Chromium through Playwright's API, which
uses that same Playwright Chromium by default.

## The pre-push hook

```bash
pnpm hooks:install
git config --get core.hooksPath   # → .githooks
```

`pnpm hooks:install` writes `core.hooksPath = .githooks` into the clone's git
config and prints the resulting value. It is idempotent and only changes local
git config — it does not touch other clones, `~/.gitconfig`, or the remote.
The setting belongs to the clone, so every linked worktree of that clone shares
it and its pushes trigger the hook too. A fresh clone starts without hooks
enabled and needs `pnpm hooks:install` again.

The tracked [`.githooks/pre-push`](../.githooks/pre-push) script runs
`pnpm verify`. A non-zero exit from any verify step makes git refuse the push.
It does not push, merge, or install anything else.

### `--no-verify` is an exception, not a shortcut

```bash
git push --no-verify
```

`--no-verify` skips the local hook for that one push. Use it only when the user
has explicitly agreed to bypass the gate — never to get past a failing check on
your own. It is not an escape from CI either: the pushed commits still hit the
same checks in GitHub Actions, so bypassing the hook only moves the discovery
of the failure later and can leave `main` with a red build in the meantime.
