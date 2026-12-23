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

`client.js` ships four surfaces: a Tool view for `ukb` calls (board JSON as the
same tree-row list, other verbs as a card), a right-Sidebar `Kanban` panel tab
with one dense row per card and parts nested under their umbrella, a composer
chip with doing/todo/review counts that opens it, and a session-header shortcut
in the top-right utility row that opens (or focuses) the panel at any time. The
shortcut does not read the board, so it stays available while the board is
loading, failing, or empty. A long column pages 25 rows at a time — `‹ 1–25 /
120 ›` — and `Show all` expands the whole column, with `Show less` to return to
the first page; the read-only Tool view keeps the `+N more` hint instead. The
panel and chip read the bundle's own `GET /api/ukb/board` route. Both start on
the Session workspace's project (the deepest `cwd` segment that names a board
project), so they show the work in front of you; a workspace naming no project
falls back to the whole board. Plain JS, no build step.

The panel header's **Theme** button cycles **Follow DSH → Light → Dark**. Follow
mode is the default and reacts to DSH theme changes; explicit Light/Dark choices
override the Host only inside the KanbanPlus panel and persist across reloads.
The Tool view and composer chip always keep the Host theme.

The panel header's **Full board ↗** button is the way out of the narrow panel:
it opens an `about:blank` tab synchronously in the click handler (popup
blockers only allow that inside the gesture), asks `GET /api/ukb/web`, and the
Host starts `ukb web` detached (or reuses the server it already started). The
answer's URL — port and token included, or a configured remote board — must
start with an explicit `http://` or `https://` and parse with `new URL()` as an
absolute http(s) URL before any tab is navigated or any link is rendered; the
Host applies the same rule to `$UKB_SERVER` and `server`. Both ends pass on the
parsed `href`, so the browser opens exactly the value that was validated. A
scheme-only spelling such as `http:board.example.test/board`, as well as
`mailto:board@example.test` or `javascript:alert(1)`, therefore closes the
blank tab and shows an error, never reaches `location.href`, and never becomes
a clickable fallback link.

If the pre-opened tab is missing, was closed while the request was in flight,
or refuses navigation, the panel tries the resolved URL once via `window.open`
before offering the fallback link; the link appears only when that direct
attempt is blocked too. On DSH Desktop, where Electron denies popup tabs, the
header button hands the resolved http(s) URL to the system browser directly
instead of requiring a second click on the fallback link. That direct attempt
passes `noopener,noreferrer`: Desktop returns null even on a successful
handoff, and its preload marker (`dshDesktop.protocolVersion === 1`) is the
only reason a null result is read as dispatched. An ordinary browser returns a
WindowProxy on success and null only when the popup is blocked, so its direct
attempt opens without `noopener`/`noreferrer` and clears `tab.opener`
immediately afterwards instead; `noreferrer` cannot be added later because it
implies `noopener` and would hide a successful open from the block check. Only
one launch is in flight at a time: extra clicks in the same render frame are
ignored, and unmounting closes the pending blank tab and discards a late
response.

With a remote board configured (`server` in the ukb config, or `$UKB_SERVER`),
the button opens that server instead: `ukb web` is a local-mode verb. A server
this bundle started is stopped when the bundle unloads; one started by hand is
left alone.

## Runtime telemetry

While the bundle is loaded, its Host reporter polls `ctx.agents.list()` every
2s and atomically replaces only its own writer under
`<board>/.ukb/runtime-agents/` (source `dsh`, writer id
`dsh:<pid>:<uuid>`). Every live DSH agent is reported — main sessions and
subagents, running and idle — through the zero-dependency mirror in
`src/runtime-snapshot.js`. Agents without an id are skipped; a Host without
`agents.list()` reports nothing rather than claiming an empty runtime. On
unload, after publishing at least once, the reporter writes an empty snapshot
for its own writer only.

The shared reader merges fresh writers and exposes `sources` (sorted unique
harness ids of every fresh valid writer, including a cleared empty writer),
`updatedAt` (newest writer), `expiresAt` (earliest writer expiry; freshness
uses this), and `ttlMs` (60000). The sidebar shows **Updated HH:mm:ss** from
the snapshot time and falls back to **Fetched HH:mm:ss** when an older server
omits `updatedAt`. Clearing a writer removes its agents from the counts on the
next successful read but leaves its name in `sources` only while that snapshot
is fresh (at most the 60s TTL). Once the writer is older than the TTL it is
excluded from `sources` even if the expired file has not been removed: the
reader reaps expired files on a best-effort basis, and exclusion does not
depend on that removal succeeding. `missing` still means no fresh snapshot at
all;
`empty` is runtime telemetry with zero agents and never falls back to board
estimates. See [docs/insights.md](../../docs/insights.md) for the full matrix
and `scripts/smoke-multi-harness.mjs` for the end-to-end check.

## Tests

```bash
node --test packages/dsh/test/*.test.js
```

The suite covers the pure argument mapping and the call summary.
