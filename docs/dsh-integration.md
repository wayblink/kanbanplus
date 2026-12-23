# DeepSeek Harness integration

DeepSeek Harness (DSH) gets the board through `packages/dsh`, a normal DSH
bundle: one native `ukb` tool, a `/ukb` command, the board guidance in the
system prompt, and a Kanban panel whose Full board button starts the full Web UI. It is the counterpart of the Pi extension, not a second board
implementation — every call runs the `ukb` CLI, so validation, transitions,
attribution and error codes stay in one place.

![The DeepSeek Harness Kanban sidebar with state columns](dsh-kanban.png)

## Install

```bash
ukb init --for dsh          # writes the AGENTS.md workflow snippet
```

Then install the bundle directory in DSH: **Plugins** → **Add plugin** →
`packages/dsh` in this checkout. DSH links the directory into its profile, so a
`git pull` is live after DSH reloads. There is no MCP config to merge: the bundle
registers the tool directly.

`ukb init --for dsh --dry-run` prints what it would write.

## Why a bundle and not the MCP server

The MCP server (`ukb-mcp`, 22 tools) is a complete door too, and it needs nothing
but a config row. The bundle exists for the part MCP cannot do: put the board
rules in the system prompt _before_ the model decides whether it needs a todo
list at all, and expose the whole board as **one** tool schema instead of 22.
A model that never reads a skill never learns that `claim` comes before work; a
model that sees nine paragraphs of board discipline up front does.

## What the tool exposes

`action` plus the same fields the CLI takes: `id`/`ids`, `title`, `body`,
`column`, `priority`, `assignee`, `reviewer`, `blockedBy`, `project`, `other`,
`parent`, `direction`, `noteId`, `text`, `url`, `json`, `brief`.

Ids are positional and batchable exactly as on the command line
(`done 1 2 3`), because turning a set of ids into flags would invent a second
grammar for the same operation.

## CLI resolution

The DSH executable is Electron, whose embedded Node cannot load a native addon
built for the system Node. This was observed in practice: better-sqlite3 failed
with `NODE_MODULE_VERSION 147` vs `149`. So the bundle runs the checkout's
`packages/cli/dist/bin.js` with a real Node, resolved in this order:

1. `ukb_path` in the bundle config, or `$UKB_BIN` (an executable).
2. `$UKB_NODE`, then `node` on the host's PATH, then `/opt/homebrew/bin/node`,
   `/usr/local/bin/node`, `~/.local/bin/node`.
3. The runtime Node shipped beside the DSH desktop executable.
4. `ukb` on PATH, then the usual install locations.
5. Electron as Node — last, and it warns that native addons may not load.

The chosen source is logged when the bundle loads (`[ukb] using …`).

## Runtime telemetry

While a DSH Host has the bundle loaded, it publishes that Host's view of live DSH agents into the board's shared runtime directory. Every 2 seconds it reads `ctx.agents.list()` and atomically replaces its own writer file under `<board>/.ukb/runtime-agents/`. Every live agent is included — main sessions and subagents, running and idle. The writer id is `dsh:<pid>:<uuid>`, so concurrent DSH Hosts and other harnesses never overwrite one another. On unload, after it has published at least once, the reporter writes an empty snapshot for its own writer only.

The bundle uses the zero-dependency mirror in `src/runtime-snapshot.js` instead of importing the telemetry workspace package, because a standalone bundle install may not resolve it. File naming, schema, validation and atomic replacement match `packages/telemetry`; only the shared reader owns the 60-second TTL. The reporter skips agents without an id, takes `model` from `agent.model.current()` (`provider/model`, falling back to `options.model`) and `cwd` from the session header. If the Host has no `agents.list()` API, nothing is published; if a read or write fails, the error is logged once per failure streak and the plugin, board and board tool keep working.

This is optional presence, not process monitoring. Agent status is whatever the Host reports (`running`, otherwise `idle`), and an idle main session with a running descendant is shown as orchestrating rather than active-running. Separately from runtime presence, DSH passes the initiating agent's model as `--model` on mutating board calls, which is what attributes a claim/review/done event to that model. Old single-file `.ukb/live-agents.json` snapshots remain readable as a legacy `dsh` writer; new writers never rewrite that file, and readers merge it with new snapshots by `(source, agentId)`.

**Reader states and harness limits.** `missing` means no fresh, valid snapshot exists at all (none on disk or all expired), and only then do Insights fall back to board-derived Doing owners. `empty` means at least one fresh, valid snapshot exists but the **merged** agent count is zero; it remains runtime telemetry and does not fall back. `ok` means the merged result has at least one agent — clearing Pi while DSH still reports agents leaves the merged state `ok`.

**Local board directory only.** All four writers publish to the local `<board>/.ukb/runtime-agents/`; a remote shared board server does not receive local snapshots automatically. Pi's CLI fallback forces local transport with `--server=`. Claude Code and Codex hooks invoke the local `kb heartbeat --dir ...`, so when `UKB_SERVER` or `config.server` points at a remote board, the CLI refuses that local-only verb and the hook silently fails open without reporting remotely. Codex reads `~/.codex/hooks.json` by default, overridable with `CODEX_HOME`.

**Merged metadata and clearing.** A fresh runtime frame also carries `sources` (sorted unique harness ids of every fresh valid writer, including an explicitly cleared empty writer), `updatedAt` (the newest writer time), `expiresAt` (the earliest `updatedAt + ttlMs`), and `ttlMs` (60000). `expiresAt` governs freshness; `updatedAt` is the "Updated HH:mm:ss" label, and an older server that omits it falls back to the browser receipt time ("Fetched HH:mm:ss"). Clearing a writer — DSH unload, Claude Code `SessionEnd` / `SubagentStop`, `kb heartbeat --clear` — writes an empty snapshot: its agents leave the counts and model mix on the next successful read, while the empty writer remains a fresh source in `sources` only while that snapshot is fresh (at most the 60-second TTL). Once the writer is older than the TTL it is excluded from `sources` even if the expired file has not been removed — the reader reaps expired files on a best-effort basis, and exclusion does not depend on that removal succeeding. So `sources` lists fresh writers, not only harnesses with active agents. Stages C1 and C2 of `scripts/smoke-multi-harness.mjs` pin both halves of this behaviour against a real `kb web` server.

**Event-driven refresh limit.** Claude Code and Codex have no background heartbeat. Even while an agent is still running, its snapshot expires after 60 seconds without a new supported hook event on disk — a missed stop event is not the only cause. DSH polls every 2s while loaded; Pi refreshes every 15s plus lifecycle events.

The four-harness support matrix (DSH, Pi, Claude Code, Codex), the missing-versus-empty rule and the fallback to board-derived owners are documented in [insights.md](insights.md).

## Differences from the Pi extension

| Pi                                               | DSH                                                 | Why                                                                                                              |
| ------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| overlay panel above the editor                   | the Kanban panel's Full board button, or `/ukb web` | DSH plugins render through slots, not a TUI pane                                                                 |
| per-turn board digest via `before_agent_start`   | not implemented                                     | DSH has no pre-turn hook guaranteed to land before the turn's first step, so a digest would arrive one step late |
| rendering truncation in the TUI                  | the tool result is bounded at 24,000 chars          | DSH puts tool results into context verbatim                                                                      |
| `pi.exec`                                        | `child_process.spawn` with the resolved Node        | see CLI resolution                                                                                               |
| `/ukb web` opens the URL / starts a local server | the same, from the panel button or `/ukb web`       | both read the URL out of the CLI's banner; the process is started detached                                       |

## Full board (ukb web)

The Kanban panel's **Full board ↗** button starts `ukb web` the way the CLI
intends and opens the result in a new tab:

- the Host spawns the resolved CLI detached and reads the URL from its banner —
  the port may be OS-assigned and the token is generated per launch, so only the
  process knows its address;
- the server is reused until it exits, so repeated clicks open the same tab;
- with a remote board (`server` in `~/.config/ukb/config.json`, or `$UKB_SERVER`),
  the button opens that server instead: `ukb web` is a local-mode verb;
- a server the bundle started is stopped when the bundle unloads; one started by
  hand is not touched.

`/ukb web` performs the same launch and answers with the URL instead of opening
a tab; `/ukb web stop` stops the server this Host started.

## Troubleshooting

| Symptom                                | Cause                                                             | Fix                                                                                         |
| -------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `ukb CLI not found`                    | no CLI in the checkout or on PATH                                 | build `packages/cli`, or set `ukb_path`                                                     |
| `better-sqlite3 … NODE_MODULE_VERSION` | the Electron Node loaded a native addon built for the system Node | set `UKB_NODE` to the Node you use for the CLI, or rebuild the addon                        |
| `forbidden` on claim/edit              | the card belongs to someone else                                  | set `auth: false` for a personal board, or `show` the card and let its creator/assignee act |
| Board JSON truncated                   | the tool result cap                                               | use `board` without `json`, or a `--project` slice                                          |
| Full board reports an error            | the CLI's `web` verb failed to serve or to print its URL          | run `ukb web --no-open` once in a terminal to see its own output                            |
