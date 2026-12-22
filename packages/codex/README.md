# Using Kanban for Codex

The local MCP server exposes a Kanban conversation panel. It groups cards by
status, nests children beneath an umbrella in the same state, and lets you filter by project,
assignee and text. Select a card to open its details and history. Use **Refresh**
to pick up changes from Codex, the CLI or the Web UI.

A child in a different state appears in its own state section with a parent reference.
Each section counts exactly the cards displayed there after filtering.

## Install from this checkout

If you already use `ukb init --for codex`, build the updated MCP package and
restart the configured server. In a new conversation, ask Codex to show the
using-kanban board for the current project. For a source checkout, use
`ukb init --for codex --local` if you need to point the existing entry to it.

For installation through the Codex plugin directory, build and stage the same
server from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @wayblink/kanbanplus-mcp deploy --legacy --prod packages/codex/dist/server
```

Run these steps with the same Node version that Codex will use for the MCP
server because the server contains the native `better-sqlite3` dependency.
`node` must be on the desktop app's PATH. Open the checkout as a Codex project
and install **Using Kanban** from the `using-kanban` marketplace in **Plugins**.
Use either the existing standalone MCP entry or the bundled plugin as your
connection to the board.

## Sidebar features

- Automatic refresh every 20 seconds while visible, plus manual Refresh.
- Project matching from the MCP workspace, with manual selection preserved during refresh.
- Everyone, Agent, Mine (board owner), and My reviews filters, plus text search.
- Per-state counts, collapsible sections, same-state nesting, and parent references across states.
- Compact and comfortable row layouts, card details and event history.
- Full board opens the configured remote site or a session-owned local Web UI.

The board is registered as both a conversation panel and a global app. Host versions
that expose these entrypoints can list Kanban directly in their tools and app menus.
After updating the plugin, restart the desktop app to load the new tool registration.

## Open the board

Choose **Kanban** from the right sidebar's **More tools** menu on clients that
offer MCP Apps entrypoints. The entrypoint opens the full board, with a project
picker. Asking Codex to show the board for a project calls `kanban_board` with a
project filter and starts the app on that selection.

Clients that only support MCP tools receive the usual text result. To open the
editable web board in the desktop app, run `ukb web --no-open` and open the
printed local URL in the built-in browser.
