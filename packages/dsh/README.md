# @wayblink/kanbanplus-dsh

DeepSeek Harness bundle for `using-kanban`: one `ukb` tool, the `/ukb` command,
the board guidance in the system prompt, and a Full board button that starts
`ukb web` and opens it.

It holds no board logic. Every call runs the `ukb` CLI, so validation,
transitions, attribution and error codes are the CLI's.

## Install

From this checkout:

```bash
scripts/install.sh dsh     # expose the skill and print the bundle directory
```

Then install the bundle directory in DSH: **Plugins** → **Add plugin** →
`<checkout>/packages/dsh`. The directory is linked into the profile, so a
`git pull` is live after DSH reloads.

## Surfaces

- `ukb` tool — 21 verbs, typed parameters, ids positional exactly as on the CLI.
- `tool:ukb` prompt section — claim-before-work, one card in `doing`, bodies
  before action, umbrella/child rules.
- `/ukb` command — no args lists your cards; `web` starts (or reuses) the full
  board UI and answers with its URL; everything else passes through.

## Visualization

`client.js` ships three surfaces: a Tool view for `ukb` calls (board JSON as the
same tree-row list, other verbs as a card), a right-Sidebar `Kanban` panel tab
with one dense row per card and parts nested under their umbrella, and a
composer chip with doing/todo/review counts that opens it. A long column pages
25 rows at a time — `‹ 1–25 / 120 ›` — and `Show all` expands the whole column,
with `Show less` to return to the first page; the read-only Tool view keeps the
`+N more` hint instead. The panel and chip read
the bundle's own `GET /api/ukb/board` route. Both start on the Session
workspace's project (the deepest `cwd` segment that names a board project), so
they show the work in front of you; a workspace naming no project falls back to
the whole board. Plain JS, no build step.

The panel header's **Theme** button cycles **Follow DSH → Light → Dark**. Follow
mode is the default and reacts to DSH theme changes; explicit Light/Dark choices
override the Host only inside the KanbanPlus panel and persist across reloads.
The Tool view and composer chip always keep the Host theme.

The panel header's **Full board ↗** button is the way out of the narrow panel:
it asks `GET /api/ukb/web`, the Host starts `ukb web` detached (or reuses the
server it already started), and the page opens the URL the CLI printed — port
and token included — in a new tab. On DSH Desktop, where Electron denies popup
tabs, the header button hands the resolved http(s) URL to the system browser
directly instead of requiring a second click on the fallback link. That link
appears only when both opening attempts are blocked. With a remote board
configured (`server` in the ukb config, or `$UKB_SERVER`), the button opens that
server instead: `ukb web` is a local-mode verb. A server this bundle started is
stopped when the bundle unloads; one started by hand is left alone.

## Tests

```bash
node --test packages/dsh/test/*.test.js
```

The suite covers the pure argument mapping and the call summary.
