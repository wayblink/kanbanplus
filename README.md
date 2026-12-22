# KanbanPlus

[English](README.md) · [简体中文](README.zh-CN.md)

[![CI](https://github.com/wayblink/using-kanban/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wayblink/using-kanban/actions/workflows/ci.yml) [![Release](https://github.com/wayblink/using-kanban/actions/workflows/release.yml/badge.svg)](https://github.com/wayblink/using-kanban/actions/workflows/release.yml) [![dsh](https://img.shields.io/badge/dsh-%E2%89%A5%200.2.2--rc.1-4d6bfe)](packages/dsh/package.json) [![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

> **KanbanPlus (`/kb`)** — One shared kanban board and multi-model delivery loop for the humans steering the work and the coding agents shipping it. *(Formerly `using-kanban` / `ukb`; `ukb` and `/ukb` remain full aliases.)*

KanbanPlus is a shared, event-sourced kanban board where people create, prioritize and review work, and coding agents claim the same cards from their harness. Pair it with **`/kb-loop`** to turn a project's board into a continuous multi-model pipeline: one orchestrator model coordinates dependencies and git worktrees, parallel dev/fix subagents ship code and tests, and an independent read-only review model gates every `done` transition. Run it locally on a laptop, or host it behind HTTPS for a team.

![The board: five states, one umbrella card and its children](docs/web-ui.png)

## Features

- **Four doors, one board.** The `kb` CLI (aliases `kanbanplus`, `ukb`), the `/kb` command and native tool in DeepSeek Harness, the KanbanPlus sidebar panel, and the HTTP API behind the Web UI all read and write the same store (`packages/core`), so no two surfaces can disagree about what a transition means.
- **Continuous multi-model delivery (`/kb-loop`).** Scoped strictly to one `project`, `/kb-loop` prompts you at startup to pick per-stage models (`orchestrator`, `dev`, `fix`, `review`) and a subagent concurrency window (e.g. `2–6`). As soon as any slot frees up, the next non-conflicting ready card is claimed into an isolated git worktree — no wave barrier waiting on stragglers — and every card must pass an independent read-only review before `kb done`.
- **The board is derived from an event log.** Every change is an appended event, and card states, history and insights are projections of that log. Card IDs and event IDs have separate sequences. Local storage is SQLite by default; JSONL, in-memory and Postgres are one flag away.
- **Claim before work.** A card carries its target files and acceptance criteria in the body. Claiming moves it to `doing` and sets the assignee; a second claim on an owned card returns `claim_conflict` instead of silently reassigning.
- **Five states with a real handoff.** `todo → doing → review → done`, plus `someday` for work that is parked rather than finished. Priorities (`high`, `normal`, `low`) order cards inside a column.
- **Structure that survives a big effort.** Cards nest under umbrella cards to any depth, can wait on other cards, and can carry notes with links to local documents. Umbrellas are composition, not blocking: an umbrella does not block its children, and its two ends move together.
- **A Web UI for the human side of the loop.** Board, card detail, insights, audit events and the bilingual manual, with live updates over SSE and drag-and-drop transitions.
- **Numbers for the week.** Insights compares created and completed work over 7, 30 or 90 days in your time zone: project totals, cumulative flow, median and P85 cycle time, and cards stuck in Doing or Review.
- **Built for sharing.** The server binds to loopback by default. Named accounts live in `<dir>/.ukb/accounts.json` with scrypt-hashed passwords and per-account parameters, browsers sign in with HTTP Basic, and automation uses revocable machine tokens. A Docker Compose stack puts the board behind Caddy with Postgres and backups.
- **Agent-native, not agent-only.** A stdio MCP server, a Pi extension, a DeepSeek Harness bundle and a Codex Desktop plugin preview all teach the agent the same rules: read the card, claim it, then work.

## Screenshots

![Insights: throughput, cumulative flow and work stuck in Doing or Review](docs/web-ui-insights.png)

*Insights answers "how is the week going?" — throughput, flow, cycle time and stuck cards.*

![Card dialog with body, relations, children and history](docs/web-ui-card-dialog.png)

*The card view holds the body, relations, child cards, notes and the full event history.*

![The Kanban sidebar in DeepSeek Harness, with state columns](docs/dsh-kanban.png)

*The DeepSeek Harness sidebar scopes the board to the current project and pages long columns.*

## Install

You need Node.js 20+ and pnpm 10. The board is built from a checkout; `npm link` puts `kb` (and aliases `kanbanplus` and `ukb`) on your `PATH`.

```bash
git clone https://github.com/wayblink/using-kanban.git
cd using-kanban
pnpm install --frozen-lockfile
pnpm build
(cd packages/cli && npm link)
```

Check the result with `kb doctor`, which prints the store path, the config file, and who you are acting as.

### DeepSeek Harness

Write the workflow snippet into the project first, then add the bundle:

```bash
kb init --for dsh
```

In DSH, open **Plugins → Add plugin** and pick `packages/dsh` in this checkout. DSH links the directory into its profile, so a `git pull` takes effect after a reload. The bundle is `@wayblink/using-kanban-dsh` and requires DSH `>= 0.2.2-rc.1`. It registers `/kb` (with legacy `/ukb` alias), the native board tool, and the **KanbanPlus** sidebar panel. To enable `/kb-loop` globally in DSH, link `packages/pi/skills/kb-loop` into `~/.agents/skills/kb-loop`.

## Usage

### Start a board

```bash
kb add "Fix login validation" --project web --subproject auth --assignee codex
kb board --project web
kb web
```

The first write creates the local board. By default its store is `~/.ukb/`; pass `--dir <dir>` or set `UKB_DIR` to keep the board elsewhere, and the store then lives in `<dir>/.ukb/`. `kb web` starts the API and Web UI and prints the URL to open.

Use the repository name as `project` and a workstream such as `auth` as `subproject`, so one repo can hold several streams without becoming several projects. A subproject requires a project.

### Autonomous multi-model loop (`/kb-loop`)

Once cards and dependencies are on a project's board, run `/kb-loop <project>` (or `/kb-loop #<umbrella>`) inside DeepSeek Harness:

- **Strict single-project boundary**: never scans or mutates cards outside the locked `<project>`.
- **Interactive startup picker**: lets you confirm per-stage models (`orchestrator`, `dev`, `fix`, `review`) and your subagent concurrency window (e.g. `2–6`, with reserved review slots) before dispatch (`--yes` skips the prompt).
- **Slot-driven continuous concurrency**: whenever any subagent finishes, the freed slot immediately claims the next ready, non-conflicting card in an isolated git worktree (`review → fix → dev` priority) instead of waiting for a whole batch to finish.
- **Persistent machine defaults**: configure default models and concurrency under `loop` in `~/.config/ukb/config.json`, with optional per-project overrides in `loop.projects.<project>` or `.kb-loop.json`.

See [packages/pi/skills/kb-loop/SKILL.md](packages/pi/skills/kb-loop/SKILL.md) for the full protocol.

### Workflow

| State     | What happens                                                       |
| --------- | ------------------------------------------------------------------ |
| `todo`    | New work starts here. `kb reopen <id>` sends a card back for rework. |
| `doing`   | The assignee starts work with `kb claim <id>`.                     |
| `review`  | The assignee hands off with `kb review <id>`.                      |
| `done`    | The reviewer accepts with `kb done <id>`.                          |
| `someday` | `kb move <id> someday` parks it and clears assignee and reviewer.  |

`kb mine` (or plain `kb`) lists your open assignments. `kb show <id>` includes the body, relations, notes and history.

### Everyday commands

| I want to…                    | Run                                                        |
| ----------------------------- | ---------------------------------------------------------- |
| See my open cards             | `kb mine`                                                  |
| See a project's board         | `kb board --project web`                                   |
| Create a card                 | `kb add "Title" --project web --assignee codex`            |
| Read a card                   | `kb show 12`                                               |
| Start work                    | `kb claim 12`                                              |
| Hand off for review           | `kb review 12`                                             |
| Accept the work               | `kb done 12`                                               |
| Park work for later           | `kb move 12 someday`                                       |
| Make #12 wait on #11          | `kb block 12 --by 11`                                      |
| Make #12 part of umbrella #10 | `kb parent 12 --of 10`                                     |
| Attach a design doc           | `kb note 12 "Design doc" --url docs/design.md`             |

`kb help` has the full verb list (`ukb` and `kanbanplus` are aliases for `kb`). Dependencies are configured independently of umbrellas, and a card can be both a child and blocked by a third card.

### Web UI

| Page         | What you can do                                                                                                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Board**    | Search and filter by project, subproject, assignee or reviewer. Drag to Doing to claim, Review to hand off, Done to finish, Todo to reopen, or Someday to park. The board loads card summaries and updates live over SSE. |
| **Card**     | Edit fields, relations, children and notes, and read the event history. `#/card/<id>` opens a card directly; **Copy link** shares the address with anyone who can reach the same board.                                    |
| **Insights** | Compare created and completed cards over 7, 30 or 90 days in your time zone, with project totals, cumulative flow, median and P85 cycle time, and stuck work.                                                             |
| **Events**   | Browse the audit log by actor, action and source. The project filter applies across the whole paginated log.                                                                                                               |
| **Docs**     | Read the product manual in English or Chinese at `#/docs`.                                                                                                                                                                 |

### Agent integrations

Run the installer from the project you want the agent to work on, after building and linking the checkout. Restart the harness after configuration. For MCP installers, `--local` points at this build and `--dry-run` previews the files that would change.

| Harness          | Setup                                                                     | What it adds                                                                                                      |
| ---------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Codex            | `ukb init --for codex --local`                                            | A stdio `using-kanban` MCP entry in `~/.codex/config.toml` and workflow guidance in `AGENTS.md`.                  |
| Pi               | `ukb init --for pi`                                                       | The local `packages/pi` extension and skill in `~/.pi/agent/settings.json`, plus project guidance in `AGENTS.md`. |
| DeepSeek Harness | `ukb init --for dsh`, then add `packages/dsh` in **Plugins → Add plugin** | Project guidance in `AGENTS.md`, and the native tool and UI from the installed bundle.                            |
| Claude Code      | `ukb init --for claude-code --local`                                      | `.mcp.json` and `CLAUDE.md`.                                                                                      |
| opencode         | `ukb init --for opencode --local`                                         | `opencode.json` and `AGENTS.md`.                                                                                  |

**Codex.** The MCP setup exposes `kanban_*` tools under the agent identity `codex`. Check the entry with `codex mcp list`, then ask Codex to list its open kanban cards. See the [Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

<details>
<summary>Codex Desktop plugin preview</summary>

**Codex Desktop plugin preview.** If **Using Kanban** is already installed from the local `using-kanban` marketplace, open **Kanban** from the right sidebar’s **More tools** menu, or ask Codex to show the board for the current project. The MCP App groups cards by state, nests same-state child cards, filters by project, assignee, and text, and opens card details and history. The panel refreshes every 20 seconds while visible and supports manual refresh, collapsible states, compact rows, owner and review filters. **Full board** opens the local or configured remote Web UI. [Codex sidebar setup](packages/codex/README.md)

This checkout includes `packages/codex` and the local plugin marketplace at `.agents/plugins/marketplace.json`. Use the same Node version to build and run the plugin, as SQLite uses a native addon. The desktop app must be able to find `node` on its `PATH`. After `pnpm install --frozen-lockfile` and `pnpm build`, run these commands from the repository root.

```bash
pnpm --filter @wayblink/using-kanban-mcp deploy --legacy --prod packages/codex/dist/server
codex plugin marketplace add "$PWD"
codex plugin add using-kanban@using-kanban
```

</details>

**Pi.** The native `ukb` tool and skill teach the agent the workflow; the default agent identity is `pi`. `/ukb` lists your cards, and `/ukb gui show` opens a terminal panel scoped to the current Git project. `/ukb gui split` adds a second pane, `/ukb gui help` lists display options, and `/ukb web` opens the Web UI — the configured remote board when there is one, otherwise a local server in the background that `/ukb web stop` shuts down.

**DeepSeek Harness.** The bundle supplies a native `ukb` tool, the `/ukb` command and system-prompt guidance, and runs the CLI as `dsh`. Its web client adds a **Kanban** sidebar, a composer chip with state counts, and a card/board view for tool calls. Both the sidebar and the chip start on the project matched from the session workspace path and fall back to the whole board. **Full board** starts `ukb web` and opens it in a new tab, or opens the configured remote server instead. If the bundle cannot find the CLI, set its `ukb_path` option or `UKB_BIN`; `UKB_NODE` overrides the Node binary. The [integration notes](docs/dsh-integration.md) explain why the bundle runs a real Node instead of Electron's embedded one.

**Other MCP clients.** `ukb-mcp` is a stdio server. From a built checkout, set the command to `node` with arguments `/path/to/using-kanban/packages/mcp/dist/bin.js --agent <name>`. It exposes tools for your assignments and review queue, reading cards, transitions, dependencies, umbrellas and notes, plus the `kanban://board` resource.

## Configuration

### Storage and identity

- The store is SQLite by default. Choose JSONL, in-memory or Postgres with `--storage` or `UKB_STORAGE`. Postgres reads its URL from `--pg-url`, `UKB_PG_URL` or `DATABASE_URL`. The board and its history are projections of the append-only event log; card IDs and event IDs have separate sequences.
- The CLI and browser default to the board owner. Set `owner` in `~/.config/ukb/config.json` (or `$XDG_CONFIG_HOME/ukb/config.json`), or override it with `UKB_OWNER`.
- The CLI accepts `--agent <name> --agent-type agent` for agent actions; `UKB_AGENT` and `UKB_AGENT_TYPE` do the same. Pi also reads `guidance` and `overlay` from that config file.

### Environment variables

| Variable           | Used by        | Meaning                                                                 |
| ------------------ | -------------- | ----------------------------------------------------------------------- |
| `UKB_DIR`          | CLI, Web UI    | Board directory; the store is `<dir>/.ukb/`. Defaults to the home directory. |
| `UKB_STORAGE`      | CLI, server    | `sqlite` (default), `jsonl`, `memory` or `postgres`.                    |
| `UKB_PG_URL`       | CLI, server    | Postgres connection URL (fallback: `DATABASE_URL`).                     |
| `UKB_OWNER`        | CLI, Web UI    | The board owner's name.                                                 |
| `UKB_AGENT`        | CLI            | Actor name for agent actions (with `UKB_AGENT_TYPE=agent`).             |
| `UKB_SERVER`       | CLI, MCP, Pi, DSH | URL of a shared board.                                               |
| `UKB_TOKEN`        | CLI, MCP, Pi, DSH | Machine token for that board.                                        |
| `UKB_AUTH`         | CLI, server    | `off` turns off login and the per-card creator/assignee guard.          |
| `UKB_OPEN_ACCESS`  | server         | `1` allows a non-loopback bind with no accounts: open reads, token-guarded writes. |
| `UKB_ALLOW_IMPORT` | server         | `1` accepts `ukb migrate` uploads into an empty board.                  |
| `UKB_BIN`, `UKB_NODE` | DSH bundle  | Explicit CLI path, and the Node binary used to run it.                  |

### Access control

Card edits are available to the creator, assignee and board owner; the creator and board owner may delete. One switch, `auth`, controls both login and that guard: `auth: false` in the config (or `--auth off` / `UKB_AUTH=off`) is for a personal board and lifts the creator/assignee check. Leave it on for a shared board. On a server, `auth: off` also accepts anonymous writes, so only use it on a trusted host.

These rules are a collaboration convention, not cryptographic isolation. Expose a board to other people only with accounts and HTTPS.

### Shared server, accounts and HTTPS

The server binds to loopback by default. Without accounts, loopback reads are open and writes require the server token. Binding beyond loopback requires an account, unless `auth` is explicitly off — that opens reads and writes to anyone who can reach the port, and is only for a personal or trusted board.

With accounts configured, browsers sign in with HTTP Basic and automation uses machine tokens. Create users and issue tokens on the host that runs the store; `/healthz` stays available for probes.

```bash
ukb user add alice
ukb user token add alice --label laptop
```

Serve shared boards over HTTPS. The repository's Docker Compose stack runs the Web UI and API behind Caddy, with Postgres and a backup script. Configure `.env` and create the first account before starting the board. The first account is an admin, and machine tokens are shown once. See the [deployment runbook](docs/deployment.md) and [accounts and authentication](docs/shared-board-accounts.md).

### Connect a client

Set the board URL with `--server`, `UKB_SERVER` or `"server"` in the shared config, and supply a machine token with `--token`, `UKB_TOKEN` or `ukb login`. Login stores a per-server token in `credentials.json` beside the config file.

```bash
ukb login --server https://board.example.com --token 'ukb_…'
ukb --server https://board.example.com board --project web
```

The MCP server, Pi and DeepSeek Harness use the same settings. Run `ukb init` before setting a remote default, then give the harness process access to the same config and credentials. `ukb web`, `ukb init`, `ukb doctor`, `ukb user` and `ukb migrate` require local mode.

### Migrate an existing board

`ukb migrate --to postgres` copies a local SQLite event log into Postgres. To upload to a running board, enable `UKB_ALLOW_IMPORT=1` on the target and run `ukb migrate --to https://board.example.com --token 'ukb_…'` from the source with an admin machine token. Both paths preserve card and event IDs and require an empty destination by default. The [migration steps](docs/deployment.md#9-migrating-an-existing-sqlite-board) cover the details.

### Troubleshooting

- **`board_not_found`.** Check `UKB_DIR` and the active board URL. If the local board has not been initialized, create a first card with `ukb add`.
- **`unauthorized`.** Sign in through the browser on a shared board, or check the CLI's machine token and server URL. For a local `ukb web` session, use the URL it printed.
- **`forbidden`.** Check the active actor and the card's creator or assignee. The board owner can edit and delete any card. On a personal board, `auth: false` (or `--auth off`) lifts the per-card guard.
- **`revision_conflict`.** Reload the card before applying changes again.

## Development

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @wayblink/using-kanban-web browser-check
pnpm --filter @wayblink/using-kanban-web drag-check
```

The workspace holds the board engine and storage (`packages/core`), shared configuration (`packages/config`), the CLI, the MCP and HTTP servers, the Web UI, and the Pi and DeepSeek Harness adapters. The Web UI build emits a single `index.html` with bundled assets.

## License

[MIT](LICENSE)
