# KanbanPlus

[English](https://github.com/wayblink/kanbanplus#readme) · [简体中文](https://github.com/wayblink/kanbanplus/blob/main/README.zh-CN.md)

[![npm](https://img.shields.io/npm/v/kanbanplus)](https://www.npmjs.com/package/kanbanplus) [![CI](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml) [![Release](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml/badge.svg)](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml) [![dsh](https://img.shields.io/badge/dsh-%E2%89%A5%200.2.2--rc.1-4d6bfe)](https://github.com/wayblink/kanbanplus/blob/main/packages/dsh/package.json) [![license](https://img.shields.io/badge/license-MIT-green)](https://github.com/wayblink/kanbanplus/blob/main/LICENSE)

> **KanbanPlus (`/kb`)** — One shared, event-sourced kanban board and continuous multi-model delivery loop for the humans steering the work and the coding agents shipping it.
> _(Formerly `using-kanban` / `ukb` — `ukb` and `/ukb` remain full aliases.)_

Most coding agents keep private todo lists inside a single chat that disappear on reset — and when you run multiple agents at once, nobody knows who claimed what, which files conflict, or whether an independent model actually verified the diff.

**KanbanPlus** puts humans and coding agents on **one shared board** (CLI, Web UI, MCP, DeepSeek Harness, Pi, Codex). Pair it with **`/kb-loop`** to turn any single project's board into a **slot-driven multi-model pipeline**: one orchestrator coordinates dependencies and `git worktree` isolation, parallel `dev` / `fix` subagents ship code and tests, and an independent read-only `review` model gates every `done` transition.

![KanbanPlus architecture and /kb-loop continuous multi-model pipeline](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/kb-loop-architecture.png)

---

## Why KanbanPlus?

| Dimension                       | `TODO.md` / Chat Lists                      | Classic Jira / Linear                                 | Single-Agent Board Wrappers                     | **KanbanPlus (`/kb` + `/kb-loop`)**                                                       |
| :------------------------------ | :------------------------------------------ | :---------------------------------------------------- | :---------------------------------------------- | :---------------------------------------------------------------------------------------- |
| **Shared truth across tools**   | Dies with session or drifts across branches | Human-first; heavy API/auth ceremony for local agents | Usually tied to one IDE or one harness          | **One core engine** shared by CLI (`kb`), Web UI (SSE), MCP, DSH, Pi & Codex              |
| **Multi-agent collision guard** | None — two agents overwrite the same task   | Manual assignment                                     | Often FIFO or loose locks                       | **Hard `claim_conflict` guard** + dynamic write-scope overlap checks                      |
| **Parallel throughput**         | Serial                                      | N/A                                                   | Wave barrier (slow card blocks the whole batch) | **Sliding concurrency window (`min–max`)**: freed slot immediately claims next ready card |
| **Quality gate**                | Agent self-certifies                        | Manual PR review only                                 | Same model writes & reviews                     | **Independent read-only review model** (`PASS` / `CHANGES_REQUESTED` → fix worktree loop) |
| **Local-first & team-ready**    | Local only                                  | Cloud SaaS only                                       | Local only                                      | **Zero-config SQLite locally**, one Docker Compose stack to Postgres + Caddy HTTPS        |

---

## Highlights

- **Four doors, one board.** The `kb` CLI (aliases `kanbanplus`, `ukb`), `/kb` slash command & native tool in DeepSeek Harness, the **KanbanPlus** sidebar panel, and the HTTP/SSE API behind the Web UI all execute against one event-sourced engine (`packages/core`).
- **Continuous multi-model delivery (`/kb-loop`).** Strictly locked to a single `project` (never runs global board sweeps). Prompts at startup to pick per-stage models (`orchestrator`, `dev`, `fix`, `review`) and overall subagent concurrency (`min–max`, with reserved review slots), refills slots immediately on every completion, and enforces an independent read-only review gate before `kb done`. See the [full `/kb-loop` guide](https://github.com/wayblink/kanbanplus/blob/main/docs/kb-loop.md).
- **Event-sourced from day one.** Every mutation is an appended event; board state, audit log, and Insights metrics are projections. Card IDs and event IDs have independent sequences. Supports SQLite (default), JSONL, in-memory, and Postgres.
- **Real handoff semantics.** Five states (`someday`, `todo`, `doing`, `review`, `done`), `high`/`normal`/`low` priorities, arbitrary-depth umbrella hierarchies whose two ends move together, independent upstream/downstream blockers, and document notes rendered inline in the Web UI.
- **Human-grade Web UI & Insights.** Live SSE updates, drag-and-drop transitions, full card history, bilingual manual (`#/docs`), and 7/30/90-day throughput, cumulative flow, median/P85 cycle time, and stuck-card diagnostics.
- **Team-ready security.** Binds to loopback by default; supports scrypt-hashed accounts, HTTP Basic for browsers, revocable machine tokens for automation, and a ready-to-run Docker Compose + Caddy + Postgres + backup stack.

---

## Screenshots

![The board: five states, one umbrella card and its children](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui.png)

_Board view: five states, nested umbrella progress (`▸done/total`), filters and live SSE sync._

<details>
<summary>More screenshots: Insights, Card Detail &amp; DeepSeek Harness Sidebar</summary>

![Insights: throughput, cumulative flow and work stuck in Doing or Review](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui-insights.png)

_Insights answers "how is the week going?" — throughput, cumulative flow, cycle time and stuck cards._

![Card dialog with body, relations, children and history](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/web-ui-card-dialog.png)

_Card view: Markdown body, upstream/downstream relations, child cards, document notes and full event log._

![The KanbanPlus sidebar in DeepSeek Harness, with state columns](https://raw.githubusercontent.com/wayblink/kanbanplus/main/docs/dsh-kanban.png)

_DeepSeek Harness sidebar: auto-scopes to the active workspace project, expands card details inline, and pages long columns._

</details>

---

## Quick Start (60 Seconds)

### 1. Install the CLI

Requires Node.js 20+. Installing `kanbanplus` puts `kb`, `kanbanplus`, and legacy `ukb` onto your `PATH`:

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

The first write initializes `~/.ukb/` automatically (override with `--dir <path>` or `UKB_DIR`).

### 3. Connect DeepSeek Harness & enable `/kb-loop`

```bash
kb init --for dsh
```

In DeepSeek Harness, install **`@wayblink/kanbanplus-dsh`** from **Plugins** (or pick `packages/dsh` from a local checkout; requires DSH `>= 0.2.2-rc.1`). To enable `/kb-loop` globally in DSH, link `packages/pi/skills/kb-loop` into `~/.agents/skills/kb-loop` (or install `@wayblink/kanbanplus-pi`). You immediately get:

- `/kb` slash command (legacy `/ukb` alias preserved) and native board tool;
- **KanbanPlus** right-sidebar panel & live composer chip;
- **`/kb-loop <project>`** interactive multi-model delivery loop.

---

## Autonomous Multi-Model Loop (`/kb-loop`)

Run `/kb-loop <project>` (or `/kb-loop #<umbrella_id>`) inside DeepSeek Harness to drive a project's cards to `done`:

1. **Locks one `<project>`** — refuses global board sweeps or cross-project edits.
2. **Interactive startup picker** — pre-selects your defaults from `~/.config/ukb/config.json` (or `.kb-loop.json`) and lets you pick `orchestrator`, `dev`, `fix`, `review` models and subagent concurrency (e.g. `2–6`, with reserved review slots) in one prompt (`--yes` skips).
3. **Sliding-window dispatch** — as soon as any subagent completes, its freed slot immediately picks up the next conflict-free card in `P1 Review → P2 Fix → P3 Ready Dev` order.
4. **Hard independent review gate** — every card is developed in an isolated `git worktree`, rebased & smoke-checked by the orchestrator, and verified read-only by an independent model until `PASS`.

Example machine defaults in `~/.config/ukb/config.json`:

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
| See the current project   | `kb` (todo/doing/review, including unassigned cards)                 |
| Check my claimed cards    | `kb mine` (open work assigned to you, across projects)               |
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

Run `kb help` for the complete verb list (`kanbanplus` and `ukb` are full aliases).

---

## Agent & Harness Integrations

Run the installer from the repository you want your agent to work on (`--dry-run` previews changes; `--local` points MCP configs at your local build):

| Harness               | Setup                                                              | What it registers                                                                                                                                            |
| :-------------------- | :----------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness**  | `kb init --for dsh` + **Plugins → Add plugin** (`packages/dsh`)    | Native board tool, `/kb` (`/ukb`), **KanbanPlus** sidebar, composer chip, `AGENTS.md`                                                                        |
| **Codex**             | `kb init --for codex --local`                                      | Stdio MCP entry in `~/.codex/config.toml` + `AGENTS.md` ([Codex sidebar preview](https://github.com/wayblink/kanbanplus/blob/main/packages/codex/README.md)) |
| **Claude Code**       | `kb init --for claude-code --local`                                | `.mcp.json` + `CLAUDE.md`                                                                                                                                    |
| **Pi**                | `kb init --for pi`                                                 | Local `packages/pi` extension (`/kb`, `/kb gui`, `/kb web`) + skills + `AGENTS.md`                                                                           |
| **opencode**          | `kb init --for opencode --local`                                   | `opencode.json` + `AGENTS.md`                                                                                                                                |
| **Other MCP clients** | `node /path/to/kanbanplus/packages/mcp/dist/bin.js --agent <name>` | `kanban_*` tools + `kanban://board` resource                                                                                                                 |

### Runtime telemetry (optional)

KanbanPlus can show which agents are working **right now** in the Insights command center. This is optional telemetry on top of the board: the board, CLI and 24-hour history work without it. It is a harness's best-effort view of its own sessions, not OS-level process monitoring.

| Harness              | Refresh and signals                                                                                                                                                                                  | What it reports                                                                                                                                                                                                                                                                                        | Limits and cleanup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| :------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **DeepSeek Harness** | Ships with the bundle; polls `ctx.agents.list()` every 2s (first report on load)                                                                                                                     | running/idle from agent status; model (`provider/model`, fallback `options.model`); cwd; main sessions and subagents with a parent link                                                                                                                                                                | Requires the Host's `agents.list`; agents without an id are skipped; unload clears only its own writer; failures warn once and never block the board                                                                                                                                                                                                                                                                                                                                                                                        |
| **Pi**               | Lifecycle events + 15s refresh                                                                                                                                                                       | One `main` per session; `session_start` idle, `agent_start` / `turn_start` / `turn_end` running, `model_select` keeps the current state, `agent_end` waits on `isIdle()` when available and otherwise falls back to idle after a delay, `agent_settled` goes idle directly; model (`provider/id`); cwd | Pi has no reliable child-agent lifecycle, so subagents are not reported; `session_shutdown` or a session switch clears its own writer; falls back to `kb heartbeat` if the shared telemetry package cannot load                                                                                                                                                                                                                                                                                                                             |
| **Claude Code**      | Project `.claude/settings.json` hooks for 8 events (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SessionEnd`, `SubagentStart`, `SubagentStop`); synchronous, 2s timeout | running/idle from those events; model from the hook payload or that writer's 24h cache; cwd from payload, cache, then hook cwd; main + subagent with parent link                                                                                                                                       | `SessionEnd` clears the main writer, `SubagentStop` the child; hooks are best-effort and silent on failure; event-driven only with no background heartbeat — even while an agent is still running, 60s without a new supported hook event on disk lets its snapshot expire via the TTL (not only a missed stop); local board only — with `UKB_SERVER` or `config.server` pointing at a remote board, the local `kb heartbeat` call is refused and the hook fails open silently without reporting remotely; reload the harness after install |
| **Codex**            | `~/.codex/hooks.json` (default; override with `CODEX_HOME`) with the same eight events; trust the hook via `/hooks`                                                                                  | Same mapping as Claude Code; subagent hooks carry the parent `session_id` and child `agent_id`                                                                                                                                                                                                         | Same clear, event-driven 60s expiry, local-only and failure rules as Claude Code                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Each writer atomically replaces its own file under `<board>/.ukb/runtime-agents/`, so one harness cannot overwrite another; readers merge fresh files and ignore corrupt or expired ones (60s TTL from `updatedAt`). The legacy `.ukb/live-agents.json` file stays readable as `source: "dsh"` and is merged with new writers, deduplicated by `(source, agentId)` with the newest agent timestamp winning. Insights counts running agents plus idle main sessions that have a running descendant as active, and reports idle counts separately. `missing` means there is no fresh, valid snapshot at all, so only then do Insights fall back to unique Doing-card owners with the label **Doing owners (estimated)**. `empty` means at least one fresh, valid snapshot exists but the **merged** agent count is zero; it is still runtime telemetry and does not fall back. `ok` means the merged result has at least one agent — for example, clearing Pi while DSH still reports agents keeps the merged state `ok`. See [docs/insights.md](https://github.com/wayblink/kanbanplus/blob/main/docs/insights.md) for the full matrix and rules.

Fresh snapshots also carry `sources`, `updatedAt`, `expiresAt` and `ttlMs`. `sources` is the sorted, unique set of harness ids with a fresh valid writer (including one that has just written an empty snapshot); `updatedAt` is the newest writer time and `expiresAt` is the earliest writer expiry (each `updatedAt + ttlMs`), which is what makes the cockpit go stale — one slow writer cannot borrow another's newer timestamp. The cockpit shows **Updated HH:mm:ss** from the snapshot time and falls back to **Fetched HH:mm:ss** from the browser receipt time when an older server omits `updatedAt`; `ttlMs` is 60000. Clearing a writer writes an empty snapshot: its agents leave the counts and model mix on the next successful read, and its harness stays in `sources` only while that snapshot is fresh (for at most the 60s TTL). Once the writer is older than the TTL it is excluded from `sources` even if the expired file has not been removed — the reader reaps expired files on a best-effort basis, and exclusion does not depend on that removal succeeding. `sources` therefore lists fresh writers (including empty ones), not only harnesses with active agents. The server's 30s running-agent sampler writes daily UTC shards under `<board>/.ukb/runtime-history/YYYY-MM-DD.jsonl`, and both `/api/insights` and `kb board --json --brief --pulse` expose that history as `runtimeSeries`; see [docs/insights.md](https://github.com/wayblink/kanbanplus/blob/main/docs/insights.md) for the exact shape and gap rules.

**Local board directory only.** Every writer publishes to the local `<board>/.ukb/runtime-agents/`; a remote shared board server does not receive local snapshots automatically. Pi's CLI fallback forces the local transport with `--server=`. Claude Code and Codex hooks instead run the local `kb heartbeat --dir ...`: when `UKB_SERVER` or `config.server` points at a remote board, the CLI refuses that local-only verb and the hook silently fails open, reporting nothing remotely.

**Event-driven refresh limit.** Claude Code and Codex have no background heartbeat. Even while an agent is still long-running, its snapshot expires once 60 seconds pass without a new supported hook event landing on disk — a missed stop event is not the only way it can expire. By contrast DSH polls every 2s and Pi refreshes every 15s plus lifecycle events while online.

---

## Configuration, Shared Hosting & Docs

- **Shared config file**: `~/.config/ukb/config.json` (or `$XDG_CONFIG_HOME/ukb/config.json`) holds `owner`, `agent`, `server`, `auth`, `guidance`, `overlay`, and `loop` defaults.
- **Storage backends**: SQLite (default at `~/.ukb/board.db`), JSONL, in-memory, or Postgres (`--storage postgres --pg-url ...`).
- **Shared HTTPS server**: Includes accounts (`kb user add`), revocable machine tokens (`kb user token add`), client login (`kb login`), board migration (`kb migrate --to postgres|<url>`), and a Docker Compose stack with Caddy + Postgres (`ghcr.io/wayblink/kanbanplus:latest`).

### Documentation Index

| Guide                                                                                                           | Topics                                                                               |
| :-------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| [docs/kb-loop.md](https://github.com/wayblink/kanbanplus/blob/main/docs/kb-loop.md)                             | Multi-model `/kb-loop` setup, sliding concurrency, startup picker, safety guardrails |
| [docs/dsh-integration.md](https://github.com/wayblink/kanbanplus/blob/main/docs/dsh-integration.md)             | DeepSeek Harness bundle architecture, Node resolution, sidebar & composer chip       |
| [docs/deployment.md](https://github.com/wayblink/kanbanplus/blob/main/docs/deployment.md)                       | Self-hosting with Docker Compose, Caddy HTTPS, Postgres, backups & migration         |
| [docs/shared-board-accounts.md](https://github.com/wayblink/kanbanplus/blob/main/docs/shared-board-accounts.md) | Accounts, scrypt hashing, HTTP Basic, machine tokens & access control                |
| [docs/parent-child.md](https://github.com/wayblink/kanbanplus/blob/main/docs/parent-child.md)                   | Nested umbrella hierarchies & two-ends transition rules                              |
| [docs/insights.md](https://github.com/wayblink/kanbanplus/blob/main/docs/insights.md)                           | Throughput, cumulative flow, cycle time & stuck-card metrics                         |

---

## Development

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test
node --test packages/dsh/test/*.test.js
pnpm --filter @wayblink/kanbanplus-web browser-check
pnpm --filter @wayblink/kanbanplus-web drag-check
```

## License

[MIT](https://github.com/wayblink/kanbanplus/blob/main/LICENSE)
