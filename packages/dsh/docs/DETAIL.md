# KanbanPlus (`/kb`) for DeepSeek Harness

This bundle brings **KanbanPlus** (formerly `using-kanban` / `ukb`) into DeepSeek Harness — the shared board tool over the CLI, the `/kb` command (with legacy `/ukb` alias), the right-sidebar panel, and the guidance that makes the board the agent's todo list instead of a private in-memory list.

## What it registers

| Surface        | DSH mechanism              | What it does                                                                                                                                                                                                                                     |
| -------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ukb` tool     | `ctx.tools.register`       | 22 verbs through one typed schema: `mine`, `board`, `show`, `add`, `claim`, `review`, `done`, `reopen`, `move`, `edit`, `delete`, `block`/`unblock`, `parent`/`unparent`, `relate`/`unrelate`, `merge`, `note`/`note-edit`/`note-remove`, `list` |
| board guidance | `ctx.systemPrompt.section` | Claim before working, one card in `doing`, read the body first, umbrella/child rules                                                                                                                                                             |
| `/kb` (`/ukb`) | `ctx.commands.register`    | No args lists your cards; `web` starts/reuses the full board UI and answers with its URL; `web stop` stops the one this Host started; anything else passes through to the `kb` CLI unchanged                                                     |

Every call runs the real `kb` / `ukb` CLI with `--agent dsh --agent-type agent`, so
attribution, validation, transitions and error codes are the CLI's, not a second
implementation.

## Resolution

The CLI is resolved in this order, and the chosen source is logged at load:

1. `ukb_path` in the bundle config, `$KB_BIN`, or `$UKB_BIN`.
2. This checkout's `packages/cli/dist/bin.js`, run through a system `node`.
3. `kb`, `kanbanplus`, or `ukb` on `PATH`.
4. `/opt/homebrew/bin/{kb,kanbanplus,ukb}`, `/usr/local/bin/…`, `~/.local/bin/…`.

## Visualization

The bundle also ships a browser half (`client.js`, declared through `dsh.client`):

- **Tool view** — a `board --json` result renders as the five board columns with
  counts and card rows; every other verb renders as a compact command card with
  the CLI's own output. Data comes from the call's own arguments and result, so
  there is no Host round trip.
- **Right-Sidebar panel** — a `Kanban` page tab (`ukb-board`) laid out as stacked
  sections, one per state in flow order (**Todo, Doing, Review, Done, Someday**),
  so all five fit a narrow panel without a horizontal scroll. Each section has a
  colored header (dot, name, count, collapse chevron), a tinted background and a
  left accent bar; its cards are one dense row each — scope, `#id`, title, then
  the right-hand marks (`⛔n` blockers, `✎n` notes, `▸done/total` for an umbrella,
  `@assignee` / `→ reviewer`) — never a grid and never a wrapped title. Parts
  nest under their umbrella at any depth, across states too, so a card is drawn
  once and never escapes the card that explains it; a nested row keeps its own
  state as a colored dot, and a card whose umbrella is filtered out keeps `⤷#parent`.
  Clicking a row expands it in place with the `ukb show` body and history, fetched
  from `GET /api/ukb/card?id=`.
  The header carries a filtered/total counter, "updated Ns ago", Refresh, a
  persisted Comfortable/Compact switch and a **Full board ↗** button that asks
  `GET /api/ukb/web` for the `ukb web` URL and opens it in a new tab (the Host
  starts the CLI detached on first use, reuses it afterwards, opens the
  configured remote board instead when `server`/`$UKB_SERVER` is set, and stops
  only the server it started when the bundle unloads); the filter bar carries free-text search
  (id/title/project/assignee), a project selector and All / Mine / Agent / Review
  scope. The project selector starts on the Session workspace's project — the
  deepest segment of the session's `cwd` that names a board project — so a
  session opened in this checkout opens on `using-kanban`; a manual pick,
  All projects included, holds through the 20-second refresh, Clear returns to
  following the workspace, and a workspace that names no project keeps the whole
  board. Surfaces use the host tokens (`--dsw-alias-*`) with neutral fallbacks;
  the five state hues match the `ukb web` board (`#64748b`, `#2563eb`, `#d97706`,
  `#16a34a`, `#8b8fa3`). It is listed in the Sidebar guide too.
- **Composer chip** — `kanban <project> · doing N · todo N · review N`, hidden when
  all three are zero; clicking it opens the panel. Its counts follow the Session
  workspace's project through the same rule the panel uses, and name that project
  on the chip; a workspace naming no project falls back to the whole board.
- **Session-header shortcut** — a 28px Kanban icon in the top-right utility row
  (`conversation.session.header.utilities`, after the shipped and installed
  utility controls) opens or focuses the right-sidebar panel with
  `ctx.sidebarRight.openTab('ukb-board')`. It never reads board data, so it is
  present while the board loads, when the request fails, and when there are no
  cards. Its accessible name and native tooltip are `Open KanbanPlus board`.

The panel and chip read one Host route, `GET /api/ukb/board` (optional
`?project=`), which runs `ukb board --json --brief` and caches the result for four
seconds so a polling chip does not fork a process per second. A second route,
`GET /api/ukb/web`, starts or reuses `ukb web` and answers its URL — the process
owns the port and the per-launch token, so the page cannot build the URL itself.
The launcher (`src/web.js`) is the Pi extension's `/ukb web` logic in plain JS:
detached spawn, the URL read from the CLI banner, SIGTERM then SIGKILL on stop.

It is plain JS on purpose: the browser module table supplies React, so a DSH
bundle needs no build step. A page refresh after installation is enough; while
`dev:web` rebuilds client bundles, the change can arrive without one.

## What differs from the Pi port

- **No overlay panel.** DSH plugins render through slots, not a TUI pane; the
  Kanban panel's Full board button (or `/ukb web`) starts the CLI's own full Web
  UI and opens it in a new tab.
- **No per-turn board digest yet.** Pi injects it from `before_agent_start`; DSH
  has no pre-turn message hook guaranteed to land before the turn's first step,
  so a digest would arrive one step late. The guidance section covers the same
  ground in the meantime.
- **Output is bounded** at 24,000 characters, because a DSH tool result enters
  the context verbatim (Pi truncates only the rendering).

## Limitations

- The tool cannot see the overlay's terminal-specific scope/group settings; those
  remain `/ukb web` and `gui` concerns.
- The bundle manages only the `ukb web` process it started: that one is stopped
  when the bundle unloads. A server started by hand (`ukb web` in a terminal) is
  left running, and a new Full board click after a DSH restart starts its own
  server on a fresh port.
- Cards are attributed to the literal agent name `dsh`; set `$UKB_AGENT` if you
  want a different actor for a machine.
