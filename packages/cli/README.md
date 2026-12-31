# KanbanPlus

[English](https://github.com/wayblink/kanbanplus#readme) · [简体中文](https://github.com/wayblink/kanbanplus/blob/main/README.zh-CN.md)

[![npm](https://img.shields.io/npm/v/kanbanplus)](https://www.npmjs.com/package/kanbanplus) [![CI](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml) [![Release](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml/badge.svg)](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml) [![dsh](https://img.shields.io/badge/dsh-%E2%89%A5%200.2.2--rc.1-4d6bfe)](https://github.com/wayblink/kanbanplus/blob/main/packages/dsh/package.json) [![license](https://img.shields.io/badge/license-MIT-green)](https://github.com/wayblink/kanbanplus/blob/main/LICENSE)

> **KanbanPlus (`/kb`)** — One shared, event-sourced kanban board and continuous multi-model delivery loop for the humans steering the work and the coding agents shipping it.

Most coding agents keep private todo lists inside a single chat that disappear on reset — and when you run multiple agents at once, nobody knows who claimed what, which files conflict, or whether an independent model actually verified the diff.

**KanbanPlus** puts humans and coding agents on **one shared board** (CLI, Web UI, MCP, and integrations for DeepSeek Harness, Claude Code, Codex, Pi, and opencode). Pair it with **`/kb-loop`** to turn any single project's board into a **slot-driven multi-model pipeline**: one orchestrator coordinates dependencies and `git worktree` isolation, parallel `dev` / `fix` subagents ship code and tests, and an independent read-only `review` model gates every `done` transition.

![KanbanPlus architecture and /kb-loop continuous multi-model pipeline](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/kb-loop-architecture.png)

---

## Why KanbanPlus?

| Dimension                       | `TODO.md` / Chat Lists                      | Classic Jira / Linear                                 | Single-Agent Board Wrappers                     | **KanbanPlus (`/kb` + `/kb-loop`)**                                                       |
| :------------------------------ | :------------------------------------------ | :---------------------------------------------------- | :---------------------------------------------- | :---------------------------------------------------------------------------------------- |
| **Shared truth across tools**   | Dies with session or drifts across branches | Human-first; heavy API/auth ceremony for local agents | Usually tied to one IDE or one harness          | **One core engine** shared by CLI, Web UI, MCP and every harness integration              |
| **Multi-agent collision guard** | None — two agents overwrite the same task   | Manual assignment                                     | Often FIFO or loose locks                       | **Hard `claim_conflict` guard** + dynamic write-scope overlap checks                      |
| **Parallel throughput**         | Serial                                      | N/A                                                   | Wave barrier (slow card blocks the whole batch) | **Sliding concurrency window (`min–max`)**: freed slot immediately claims next ready card |
| **Quality gate**                | Agent self-certifies                        | Manual PR review only                                 | Same model writes & reviews                     | **Independent read-only review model** (`PASS` / `CHANGES_REQUESTED` → fix worktree loop) |
| **Local-first & team-ready**    | Local only                                  | Cloud SaaS only                                       | Local only                                      | **Zero-config SQLite locally**, one Docker Compose stack to Postgres + Caddy HTTPS        |

---

## Highlights

- **One board, many doors.** The `kb` CLI (also available as `kanbanplus`), `/kb` and the native tools in DeepSeek Harness, the **KanbanPlus** sidebar, MCP and native integrations for Claude Code, Codex, Pi and opencode, and the HTTP/SSE API behind the Web UI all execute against one event-sourced engine (`packages/core`).
- **Continuous multi-model delivery (`/kb-loop`).** Strictly locked to a single `project` (never runs global board sweeps). Prompts at startup to pick per-stage models (`orchestrator`, `dev`, `fix`, `review`) and overall subagent concurrency (`min–max`, with reserved review slots), refills slots immediately on every completion, and enforces an independent read-only review gate before `kb done`. See the [full `/kb-loop` guide](https://github.com/wayblink/kanbanplus/blob/main/docs/kb-loop.md).
- **Event-sourced from day one.** Every mutation is an appended event; board state, audit log, and Insights metrics are projections. Card IDs and event IDs have independent sequences. Supports SQLite (default), JSONL, in-memory, and Postgres.
- **Real handoff semantics.** Five states (`someday`, `todo`, `doing`, `review`, `done`), `high`/`normal`/`low` priorities, arbitrary-depth umbrella hierarchies whose two ends move together, independent upstream/downstream blockers, and document notes rendered inline in the Web UI.
- **Human-grade Web UI & Insights.** Live SSE updates, drag-and-drop transitions, full card history, bilingual manual (`#/docs`), and 7/30/90-day throughput, cumulative flow, median/P85 cycle time, and stuck-card diagnostics.
- **Team-ready security.** Binds to loopback by default; supports scrypt-hashed accounts, HTTP Basic for browsers, revocable machine tokens for automation, and a ready-to-run Docker Compose + Caddy + Postgres + backup stack.

---

## Screenshots

Click a title to switch screenshots.

<details name="kanbanplus-screenshots" open>
<summary><b>Board</b> · five columns, umbrella progress and filters</summary>

![The board: five columns, one umbrella card and its children](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui.png)

_Board view: TODO / DOING / REVIEW / DONE / SOMEDAY columns, nested umbrella progress (`▸done/total`), blockers and review relations, filters and live SSE sync._

</details>

<details name="kanbanplus-screenshots">
<summary><b>Insights</b> · live command center and task trace</summary>

![Insights command center: live agents, model mix, column counts and task trace](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui-insights.png)

_Insights Tasks Panel: live agents and model mix, current column counts, and a task trace / running-agent chart over a selectable time range._

</details>

<details name="kanbanplus-screenshots">
<summary><b>Insights</b> · 30-day throughput, cycle time and stuck cards</summary>

![Insights history view: throughput, cumulative flow, cycle time, stuck cards and projects](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui-insights-history.png)

_Insights history view: 30-day throughput, cumulative flow, median/P85 cycle time, and work stuck in Doing or Review._

</details>

<details name="kanbanplus-screenshots">
<summary><b>Card detail</b> · body, notes, relations and history</summary>

![Card detail: Markdown body, notes, parent/blocker relations and event history](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui-card-dialog.png)

_Card page: Markdown body, document notes, parent and upstream/downstream relations, child progress and the full event log._

</details>

<details name="kanbanplus-screenshots">
<summary><b>Event log</b> · every transition leaves a trace</summary>

![Event log: who created, claimed, reviewed or finished each card, when and through which door](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui-events.png)

_Event log: every create, claim, review and done records the actor, timestamp and entry point, with project filtering and search._

</details>

<details name="kanbanplus-screenshots">
<summary><b>Built-in manual</b> · docs without leaving the board</summary>

![Built-in bilingual manual: workflow, metric definitions and setup](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui-docs.png)

_Built-in bilingual manual (`#/docs`): workflow, metric definitions, CLI and harness setup._

</details>

<details name="kanbanplus-screenshots">
<summary><b>DeepSeek Harness sidebar</b> · board grouped by state</summary>

![The KanbanPlus sidebar in DeepSeek Harness, grouped by state](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/dsh-kanban.png)

_DeepSeek Harness right sidebar: follows the active workspace project, with a collapsible Tasks Panel, per-state columns and nested child cards._

</details>

---

## Quick Start (60 Seconds)

### 1. Install the CLI

Requires Node.js 20+. Installing `kanbanplus` puts `kb` and `kanbanplus` onto your `PATH`:

```bash
npm install -g kanbanplus
kb doctor
```

<details>
<summary>Install from source (for local development)</summary>

```bash
git clone https://github.com/wayblink/kanbanplus.git
cd kanbanplus
pnpm install --frozen-lockfile
pnpm build
(cd packages/cli && npm link)
```

</details>

### 2. Create your first cards & open the Web UI

```bash
kb add "Fix login validation" --project web --subproject auth --assignee codex \
  --body "Target: src/auth/login.ts. AC: reject empty email with 400 and unit test."
kb board --project web
kb web
```

The first write initializes a local board automatically. `kb doctor` prints the data and config paths; use `--dir <path>` to choose a different board directory.

### 3. Connect DeepSeek Harness & enable `/kb-loop`

```bash
kb init --for dsh
```

In DeepSeek Harness, install **`@wayblink/kanbanplus-dsh`** from **Plugins** (or pick `packages/dsh` from a local checkout; requires DSH `^0.4.0-rc.2`, verified on the latest DSH 0.4.0-rc.2). You immediately get:

- `/kb` slash command and native board tool;
- **KanbanPlus** right-sidebar panel, top-right header shortcut & live composer chip.

To enable **`/kb-loop <project>`** globally in DSH, link `packages/pi/skills/kb-loop` into `~/.agents/skills/kb-loop` (or install `@wayblink/kanbanplus-pi`).

---

## Autonomous Multi-Model Loop (`/kb-loop`)

Run `/kb-loop <project>` (or `/kb-loop #<umbrella_id>`) inside DeepSeek Harness to drive a project's cards to `done`:

1. **Locks one `<project>`** — refuses global board sweeps or cross-project edits.
2. **Interactive startup picker** — pre-selects your defaults from the local config (`kb doctor` shows its path) or `.kb-loop.json` and lets you pick `orchestrator`, `dev`, `fix`, `review` models and subagent concurrency (e.g. `2–6`, with reserved review slots) in one prompt (`--yes` skips).
3. **Sliding-window dispatch** — as soon as any subagent completes, its freed slot immediately picks up the next conflict-free card in `P1 Review → P2 Fix → P3 Ready Dev` order.
4. **Hard independent review gate** — every card is developed in an isolated `git worktree`, rebased & smoke-checked by the orchestrator, and verified read-only by an independent model until `PASS`.

Example machine defaults for the `loop` block:

```json
{
  "owner": "your-name",
  "loop": {
    "models": {
      "orchestrator": "<gemini-provider>/<gemini-model>",
      "dev": "<deepseek-provider>/<deepseek-model>",
      "fix": "<deepseek-provider>/<deepseek-model>",
      "review": "<gpt-provider>/<gpt-model>"
    },
    "concurrency": { "min": 2, "max": 6, "reserveReview": 1 }
  }
}
```

Read the full walkthrough and troubleshooting guide in **[docs/kb-loop.md](https://github.com/wayblink/kanbanplus/blob/main/docs/kb-loop.md)** and the skill spec in **[packages/pi/skills/kb-loop/SKILL.md](https://github.com/wayblink/kanbanplus/blob/main/packages/pi/skills/kb-loop/SKILL.md)**.

---

## Everyday CLI Commands

| Goal                      | Command                                                              |
| :------------------------ | :------------------------------------------------------------------- |
| Check my open assignments | `kb mine` (or just `kb`)                                             |
| View one project's board  | `kb board --project web`                                             |
| Create a card             | `kb add "Title" --project web --assignee codex --body "Target & AC"` |
| Inspect details & history | `kb show 12`                                                         |
| Claim before starting     | `kb claim 12` (`todo → doing`)                                       |
| Hand off for review       | `kb review 12` (`→ review`)                                          |
| Accept and finish         | `kb done 12` (`→ done`)                                              |
| Park for later            | `kb move 12 someday`                                                 |
| Add a blocker dependency  | `kb block 12 --by 11`                                                |
| Attach under an umbrella  | `kb parent 12 --of 10`                                               |
| Link a local design doc   | `kb note 12 "Design doc" --url docs/design.md`                       |
| Open the local Web UI     | `kb web`                                                             |

Run `kb help` for the complete verb list.

---

## Coding Harness Support

KanbanPlus serves every coding harness from the same board. This is what the in-repo adapters cover today (`●` full, `◐` partial, `○` basic):

| Harness               | Setup / integration                                                                                    | Board access                                 | Native UI                                                              | Runtime telemetry                                                     | Support              |
| :-------------------- | :----------------------------------------------------------------------------------------------------- | :------------------------------------------- | :--------------------------------------------------------------------- | :-------------------------------------------------------------------- | :------------------- |
| **DeepSeek Harness**  | `kb init --for dsh` + install `@wayblink/kanbanplus-dsh` (or `packages/dsh`) in Plugins                | Native board tool, `/kb`                     | Right sidebar, composer chip, header shortcut, tool-call view          | Ships with the bundle; polls every 2s, main + subagents               | `●` Native           |
| **Pi**                | Run `kb init --for pi` from a source checkout (registers the local `packages/pi` extension and skills) | Native board tool, `/kb`                     | `/kb gui` TUI panel (above the editor or split)                        | Lifecycle events + 15s refresh                                        | `●` Native           |
| **Codex**             | `kb init --for codex --local`, or install the Codex plugin from the plugin directory                   | `kanban_*` MCP tools                         | MCP Apps conversation panel / global app (where MCP Apps is supported) | 8 official hooks; event-driven, expires after 60s without a new event | `◐` Deep integration |
| **Claude Code**       | `kb init --for claude-code --local`                                                                    | `kanban_*` MCP tools                         | —                                                                      | 8 official hooks; event-driven, expires after 60s without a new event | `◐` Deep integration |
| **opencode**          | `kb init --for opencode --local`                                                                       | `kanban_*` MCP tools                         | —                                                                      | —                                                                     | `○` Basic MCP        |
| **Other MCP clients** | `node <checkout>/packages/mcp/dist/bin.js --agent <name>`                                              | `kanban_*` tools + `kanban://board` resource | Up to the host (MCP Apps hosts can render the board)                   | —                                                                     | `○` Generic MCP      |

- `●` **Native**: native tools and commands + built-in UI + runtime telemetry; `◐` **Deep integration**: MCP tools and project guidance, plus UI or telemetry; `○` **Basic**: MCP tools work, and the rest is up to the host.
- **`/kb-loop` currently targets DeepSeek Harness**: automatic dispatch relies on DSH's model listing and subagent capabilities. Other harnesses can still use the board tools, CLI and Web UI.
- **Runtime telemetry is optional**: without it, Insights falls back to estimating owners from Doing cards. Telemetry only reads local snapshots under the board directory; a remote shared board does not receive them automatically. See [docs/insights.md](https://github.com/wayblink/kanbanplus/blob/main/docs/insights.md) for sources, merging, expiry and field rules.
- `kb init --for codex|claude-code|opencode --local` points the MCP entry at your local build; omit `--local` to use the published npm package.

> **Contributions welcome!** Missing your harness, or can move a `◐` / `○` row closer to `●`? Open an [issue](https://github.com/wayblink/kanbanplus/issues) or send a PR — see [Contributing](#contributing).

---

## Configuration, Shared Hosting & Docs

- **Shared config**: `kb doctor` prints the exact local config and data paths; `--dir <path>` selects a board directory.
- **Access switch**: `auth: true` (default) requires accounts and keeps the per-card guard; `auth: false` turns both off and allows anonymous writes on a personal or trusted board only. The CLI, Web UI and MCP resolve `--auth on|off` → explicit `config.auth`. The standalone server deliberately ignores the personal config and accepts only explicit auth parameters, so deployment authentication stays explicit and a personal config cannot open a non-loopback bind. Accepted values are `on|off`, `true|false`, `1|0`, `yes|no`, `enable|enabled`, and `disable|disabled` (case-insensitive); any other non-empty value is an error, never a silent `off`. `--open-access` and `--allow-anonymous` remain legacy per-card/bind knobs.
- **Storage backends**: SQLite (default), JSONL, in-memory, or Postgres (`--storage postgres --pg-url ...`).
- **Shared HTTPS server**: Includes accounts (`kb user add`), revocable machine tokens (`kb user token add`), client login (`kb login`), board migration (`kb migrate --to postgres|<url>`), and a Docker Compose stack with Caddy + Postgres (`ghcr.io/wayblink/kanbanplus:latest`).

### Documentation Index

| Guide                                                                                                           | Topics                                                                               |
| :-------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| [docs/kb-loop.md](https://github.com/wayblink/kanbanplus/blob/main/docs/kb-loop.md)                             | Multi-model `/kb-loop` setup, sliding concurrency, startup picker, safety guardrails |
| [docs/dsh-integration.md](https://github.com/wayblink/kanbanplus/blob/main/docs/dsh-integration.md)             | DeepSeek Harness bundle architecture, Node resolution, sidebar & composer chip       |
| [docs/deployment.md](https://github.com/wayblink/kanbanplus/blob/main/docs/deployment.md)                       | Self-hosting with Docker Compose, Caddy HTTPS, Postgres, backups & migration         |
| [docs/shared-board-accounts.md](https://github.com/wayblink/kanbanplus/blob/main/docs/shared-board-accounts.md) | Accounts, scrypt hashing, HTTP Basic, machine tokens & access control                |
| [docs/parent-child.md](https://github.com/wayblink/kanbanplus/blob/main/docs/parent-child.md)                   | Nested umbrella hierarchies & two-ends transition rules                              |
| [docs/insights.md](https://github.com/wayblink/kanbanplus/blob/main/docs/insights.md)                           | Throughput, cumulative flow, cycle time, stuck cards & runtime telemetry             |
| [docs/local-ci.md](https://github.com/wayblink/kanbanplus/blob/main/docs/local-ci.md)                           | Local CI (`pnpm verify`), Node 26 preflight, Playwright Chromium & pre-push hook     |

---

## Development

```bash
pnpm verify        # full local CI: every check CI runs, one after another
pnpm verify:fast   # same steps, skipping only the three browser checks
```

Use Node 26 (pinned in `.nvmrc`). On a fresh checkout, run
`pnpm install --frozen-lockfile` and `pnpm exec playwright install chromium`
before the first full verify. `pnpm hooks:install` makes every `git push` run
`pnpm verify` first. See [docs/local-ci.md](https://github.com/wayblink/kanbanplus/blob/main/docs/local-ci.md) for the setup,
the step-by-step CI mapping, and the `--no-verify` exception.

## Contributing

Bug reports, docs and screenshot improvements, and new coding-harness integrations are all welcome. Run `pnpm verify` before opening a PR; see [docs/local-ci.md](https://github.com/wayblink/kanbanplus/blob/main/docs/local-ci.md) for local setup and CI. When adding a harness, update the support table above and include what you actually verified — adapters that need no core changes are especially welcome.

## License

[MIT](https://github.com/wayblink/kanbanplus/blob/main/LICENSE)
