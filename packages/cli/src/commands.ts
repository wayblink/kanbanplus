import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CARD_PRIORITIES,
  buildInsights,
  KanbanError,
  describeMutation,
  isInPlay,
  openBoard,
  sanitizeTerminalText,
  type Actor,
  type BoardService,
  type Card,
  type CardPriority,
  type CardState,
} from "@wayblink/kanbanplus-core";
import {
  readRuntimeAgentsSnapshot,
  writeRuntimeAgentSnapshot,
  type RuntimeAgentSample,
} from "@wayblink/kanbanplus-telemetry";
import {
  flagBoolean,
  flagNumbers,
  flagString,
  parseArgv,
  resolveAuth,
  resolveDir,
  resolveOpenAccess,
  resolvePostgresUrl,
  resolveStorage,
  UsageError,
} from "./argv.js";
import { resolveActor, resolveOwner } from "./identity.js";
import {
  loadConfig,
  removeCredential,
  resolveTransport,
  saveCredential,
} from "@wayblink/kanbanplus-config";
import {
  formatBoard,
  formatCard,
  formatCardBrief,
  formatMine,
  formatMutation,
  formatProjectOpen,
  formatProjects,
  type CommandHints,
} from "./render.js";
import { detectProject, matchBoardProject } from "./project-detect.js";
import { runInit } from "./init.js";
import { runDoctor } from "./doctor.js";
import { readPipedLine, runUserCommand } from "./user.js";
import { runMigrate } from "./migrate.js";

/**
 * Each intent verb reports itself in its own words.
 *
 * Only the verb is per-door: the transition tuple itself comes from
 * `describeMutation`, so no call site can claim a move that did not happen.
 */
const TRANSITION_VERBS = {
  claim: {
    verb: "claimed",
    run: async (kanban: BoardService, id: number, actor: Actor) =>
      kanban.claim(id, actor, "cli"),
  },
  review: {
    verb: "moved to review",
    run: async (kanban: BoardService, id: number, actor: Actor) =>
      kanban.review(id, actor, "cli"),
  },
  done: {
    verb: "done",
    run: async (kanban: BoardService, id: number, actor: Actor) =>
      kanban.done(id, actor, "cli"),
  },
  reopen: {
    verb: "reopened",
    run: async (kanban: BoardService, id: number, actor: Actor) =>
      kanban.reopen(id, actor, "cli"),
  },
} as const;

/** The fields a list consumer needs; leaves bodies, notes and audit metadata out. */
function briefCard(card: Card): Pick<
  Card,
  | "id"
  | "title"
  | "state"
  | "assignee"
  | "reviewer"
  | "project"
  | "subproject"
  | "priority"
  | "blockedBy"
  | "parent"
  | "children"
  | "mergedInto"
  // The Pi panel orders rows by recency; without it every card ties at zero and
  // the panel falls back to priority/id, i.e. its pre-recency order.
  | "updatedAt"
> {
  const {
    id,
    title,
    state,
    assignee,
    reviewer,
    project,
    subproject,
    priority,
    blockedBy,
    parent,
    children,
    mergedInto,
    updatedAt,
  } = card;
  return {
    id,
    title,
    state,
    assignee,
    reviewer,
    project,
    subproject,
    priority,
    blockedBy,
    parent,
    children,
    mergedInto,
    updatedAt,
  };
}

export interface Io {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Home directory used by installers (defaults to os.homedir()); injectable for tests. */
  home?: string | undefined;
}

/** The project name this cwd names, before matching board spellings. */
function detectedProjectName(io: Io, dir: string): string | null {
  const detected = detectProject(io.cwd, {
    boardDir: dir,
    home: io.home ?? homedir(),
  });
  return detected === null ? null : detected.name;
}

/** The project this cwd names, spelled the way the board already spells it. */
function inferredProject(
  io: Io,
  dir: string,
  cards: readonly Card[],
): string | null {
  const detected = detectedProjectName(io, dir);
  if (detected === null) return null;
  return matchBoardProject(
    detected,
    cards.map((card) => card.project),
  );
}

/**
 * Hints echo only non-secret board selectors; credentials never enter this
 * shape. A `--pg-url` value can carry credentials, so its presence suppresses
 * executable hint commands entirely instead of pointing them at the default
 * board.
 */
function hintFlags(flags: Record<string, string | true>): CommandHints {
  const pgUrlSupplied = flags["pg-url"] !== undefined;
  return {
    dir: flagString(flags, "dir"),
    server: flagString(flags, "server"),
    storage: flagString(flags, "storage"),
    ...(pgUrlSupplied ? { secretConnection: true } : {}),
  };
}

const COMMANDS = [
  "mine",
  "list",
  "board",
  "show",
  "add",
  "edit",
  "claim",
  "review",
  "done",
  "reopen",
  "move",
  "delete",
  "block",
  "unblock",
  "parent",
  "unparent",
  "relate",
  "unrelate",
  "merge",
  "note",
  "note-edit",
  "note-remove",
  "web",
  "init",
  "doctor",
  "user",
  "migrate",
  "heartbeat",
  "runtime-sampler",
  "login",
  "logout",
  "help",
] as const;

/**
 * `ukb help`.
 *
 * The `gui` section documents the Pi package's slash command rather than a CLI
 * verb, because this is the one reference surface an operator already knows to
 * look at — and a panel you cannot discover is a panel you never use. It mirrors
 * the help text in packages/pi/extensions/using-kanban/index.ts; the two are
 * pinned against each other by a test in packages/cli/tests/commands.test.ts.
 */
const USAGE = `kb — KanbanPlus command line (aliases: kanbanplus, ukb)

usage: kb [command] [args]

board:
  kb                               current project's open cards — todo, doing,
                                   review, including unowned cards (project
                                   inferred from .ukb/, git checkout,
                                   AGENTS.md or package.json; falls back to
                                   kb list when the cwd has no project)
  kb mine                          doing/review cards assigned to you — the
                                   concurrent claim view; assigned todo
                                   cards are not listed (kb shows the
                                   project's open work)
  kb list                          every project on the board with its counts
  kb board [--project p] [--subproject s] [--json [--brief]]
                                     the whole board, or one project's slice
                                     (--json emits { projects, someday, todo,
                                      doing, review, done } for scripts and the
                                      overlay)
                                      (--pulse adds live + historical telemetry;
                                      --pulse-from <iso> --pulse-to <iso> select
                                      the historical range, default last 24h)
  kb show <id>                     card detail + event history

work:
  kb add "<title>" [--body "..."] [--assignee X] [--reviewer Y]
                                     [--project p] [--subproject s]
                                     [--priority high|normal|low]
  kb claim <id>                    todo → doing, assigned to you (do this first!)
  kb review <id> [<id> …]          → review, one line per card
  kb done <id> [<id> …]            → done
  kb reopen <id> [<id> …]          → todo
  kb move <id> <someday|todo|doing|review|done>
                                     someday parks a card for later: it leaves
                                     the to-do list and is unhooked from its
                                     owner (assignee and reviewer are cleared)
  kb edit <id> [--title T] [--body B] [--assignee X] [--reviewer Y]
                                     [--project p] [--subproject s]
                                     [--priority high|normal|low]
  kb delete <id> [<id> …]          creator only
  kb block <id> --by <id>          make a card wait on another
  kb unblock <id> --by <id>
  kb parent <id> --of <id>         make a card a child of an umbrella
  kb unparent <id>                 make it a top-level card again
  kb relate <id> --with <id> --as upstream|downstream
                                     name the direction of a relation;
                                     "upstream" = the other card is a
                                     predecessor, "downstream" = a successor
  kb unrelate <id> --with <id>     drop the relation, either way round
  kb merge <into> <from> [<from> …]
                                     merge todo cards into <into>: its body and
                                     notes move to <into>, its dependencies are
                                     rewired there, and <from> becomes a done
                                     alias pointing at <into>. Same project,
                                     subproject, umbrella and todo state only
  kb note <id> "design doc" [--url docs/design.md]
                                     add a remark — a doc link, say
  kb note-edit <id> <noteId> ["…"] [--url …]
  kb note-remove <id> <noteId>

gui (the Pi panel — /kb gui, legacy /ukb gui, not a CLI verb):
  /kb gui [show] [scope=…] [group=…] [states=…] [project=…] [lines=<n>]
                                     mount the panel above the editor. On demand
                                     by default: the panel competes with the
                                     latest conversation, so you ask for it.
                                     Default scope is the current Git project.
  /kb gui more | less              grow / shrink the row budget
  /kb gui hide                     remove it
  /kb gui collapse | expand        one line / full height
  /kb gui split | split=off        add a second pane beside the flow
  /kb gui right scope=… states=…   address the right pane (left returns)
  /kb gui help
  scope: current-project | mine | all | project:<slug>
  group: state | project | owner | none
  states: doing, todo, review, someday, done (default: doing/todo/review,
                                     and someday joins while those hold fewer
                                     than 5 cards)
  rows: doing, then todo, then review, then someday — newest change first
                                     inside each state, umbrella cards kept
                                     whole and ranked by their freshest card
  split: both panes share one row budget; the right pane shows someday and
                                     inherits the left pane's scope unless it
                                     names its own. Off by default.

setup:
  kb web [--host H] [--port N] [--no-open]
                                     start the API + Web UI (--host 0.0.0.0
                                     needs an account or --allow-anonymous)
  kb web --auth on|off              the one access switch (default: on): off
                                     disables login and the per-card guard and
                                     allows anonymous writes — personal or
                                     trusted board only (env UKB_AUTH; config
                                     auth). --open-access is a legacy alias for
                                     the per-card guard only.
  kb web --allow-anonymous          bind a trusted network without accounts:
                                     reads open, writes still need the token
                                     (never for the internet)
  kb web --doc-root <dir>[,<dir>]   let card notes link docs from there
                                     in Pi, /kb web opens the configured remote
                                     board or runs the local server in the
                                     background; /kb web stop stops the local server
  kb init --for <framework> [--browser]
                                     wire this project into an agent framework
                                     (--browser also adds the Playwright MCP server)
                                     pi registers the extension + skill package
  kb doctor                         check the environment
  kb migrate --to <url> [--token T] [--from <sqlite>] [--force] [--dry-run]
                                     upload the local log over HTTP, keeping
                                     event and card ids (or --to postgres)
  kb heartbeat --writer-id <id> --source <harness> (--agent-id <id> | --clear | --agents-json '<JSON array>')
                                       [--model <id>] [--cwd <path>] [--project <slug>]
                                       [--kind main|subagent] [--status running|idle]
                                       [--parent-id <id>]
                                        atomically publish one, multiple, or zero
                                        runtime agents; writer id identifies the
                                        stable writer/session, not one agent
  --agents-json item:
                                       {"agentId":"main","model":null,"cwd":"/path",
                                        "project":null,"kind":"main","status":"running",
                                        "updatedAt":"2026-12-23T08:00:00.000Z","parentId":null}
                                       project and parentId may be omitted

priority:
  high | normal | low   normal is the default. Rows sort high → normal → low
                                     inside each column. "not now" is not a
                                     priority — park a card with
                                     kb move <id> someday instead. The Pi
                                     panel always prints the tag; the CLI text
                                     prints it only when it is not normal,
                                     because its lines already carry six other
                                     markers and kb show states the priority
                                     outright.

scope:
  project names the code repository; subproject names a direction inside it,
  so one repo can hold several streams without becoming several projects.
  kb add "…" --project web --subproject auth
  A subproject needs a project. Clearing the project clears the direction.

hierarchy:
  Umbrella cards (a big goal) and their children (the work that supports it)
  nest to any depth: a part may be a goal of its own, and only a cycle is
  refused. This is composition, not blocking — an umbrella does not block its
  children, and
  a card can be both someone's child and blocked by a third card. The two ends
  move together: an umbrella goes to doing first, then its parts may be doing
  or review, and the umbrella cannot be reviewed or done until every part is
  done. kb board marks them ⤷#parent and ▸done/total.

global flags:
  --dir <path>       board directory (default: home; the store is <dir>/.ukb)
  --project <dir>    where "kb init" writes the agent config (default: cwd)
  --storage <kind>   sqlite (default) | jsonl | memory | postgres
  --pg-url <url>     postgres connection (or UKB_PG_URL / DATABASE_URL)
  --agent <name>     who you are (default: the machine's owner, see config)
  --agent-type <t>   human (default) | agent
  --model <id>       optional model identifier (or UKB_MODEL) for agent attribution

config: ~/.config/ukb/config.json — one file for the CLI, the MCP server,
  kb web and the Pi panel. It carries owner (override with UKB_OWNER), agent,
  auth, guidance, overlay and loop defaults. \`kb doctor\` prints the path, the owner
  and who you are acting as.

frameworks for init: claude-code, codex, opencode (anything else gets the generic setup)

remote:
  kb --server <url> <command>       run against a shared board instead of the
                                     local store (or UKB_SERVER / server in
                                     ~/.config/ukb/config.json)
  kb login --server <url> [--token T]
                                     store a machine token for that server
                                     (otherwise reads it from stdin)
  kb logout --server <url>          forget that token

accounts:
  kb user add <name> [--role admin|member] [--password-stdin]
  kb user list | passwd <name> | remove <name>
  kb user token add <name> [--label <text>] | list | revoke <id>

The first account is an admin; machine tokens are shown once.
`;

/** Runs one command. Returns the process exit code. */
/** Commands that only look. Everything else may create the store. */
const READ_ONLY_COMMANDS = new Set(["mine", "list", "board", "show"]);

export async function runCommand(
  argv: readonly string[],
  io: Io,
): Promise<number> {
  const parsed = parseArgv(argv);

  if (
    flagBoolean(parsed.flags, "help") ||
    flagBoolean(parsed.flags, "h") ||
    parsed.command === "help"
  ) {
    io.stdout(USAGE);
    return 0;
  }
  if (flagBoolean(parsed.flags, "version") || flagBoolean(parsed.flags, "v")) {
    io.stdout("kb 0.3.0 (KanbanPlus)");
    return 0;
  }

  const defaultView = parsed.command === null;
  const command = parsed.command ?? "mine";
  if (!(COMMANDS as readonly string[]).includes(command)) {
    throw new UsageError(`unknown command "${command}" — try: kb help`);
  }

  const dir = resolveDir(parsed.flags, io.env);
  const storage = resolveStorage(parsed.flags, io.env);
  const postgresUrl = resolvePostgresUrl(parsed.flags, io.env);
  const config = loadConfig(io.env);
  const auth = resolveAuth(parsed.flags, io.env, config);
  const openAccess = resolveOpenAccess(parsed.flags, io.env, config, auth);

  if (command === "login") {
    return runLogin(parsed.flags, io, config);
  }
  if (command === "logout") {
    return runLogout(parsed.flags, io, config);
  }
  const transport = resolveTransport({
    ...(flagString(parsed.flags, "server") === undefined
      ? {}
      : { server: flagString(parsed.flags, "server") }),
    ...(flagString(parsed.flags, "token") === undefined
      ? {}
      : { token: flagString(parsed.flags, "token") }),
    env: io.env,
    config,
  });
  // Setup verbs talk to the store on this machine; a remote door must not
  // silently edit a local file that the server will never read.
  const LOCAL_ONLY = new Set([
    "web",
    "init",
    "doctor",
    "user",
    "migrate",
    "heartbeat",
    "runtime-sampler",
  ]);
  if (transport.server !== null && LOCAL_ONLY.has(command)) {
    throw new UsageError(
      `ukb ${command} runs on the machine that owns the store; this CLI is pointed at ${transport.server}. Run it there, or unset --server/UKB_SERVER.`,
    );
  }
  if (command === "heartbeat") {
    return runHeartbeat(parsed.flags, io, dir);
  }
  if (command === "runtime-sampler") {
    return runRuntimeSampler(io, dir, storage, postgresUrl, openAccess);
  }

  switch (command) {
    case "web":
      return runWeb(
        parsed.flags,
        io,
        dir,
        storage,
        postgresUrl,
        openAccess,
        auth,
      );
    case "init":
      // Onboarding a framework is about the project you are standing in, which
      // is no longer the board directory now that the store is centralised.
      // `--project` overrides where the config files are written.
      return runInit(
        parsed.flags,
        io,
        flagString(parsed.flags, "project") ?? io.cwd,
        io.home ?? homedir(),
      );
    case "doctor":
      return runDoctor(
        parsed.flags,
        io,
        dir,
        storage,
        postgresUrl,
        io.home ?? homedir(),
      );
    case "user":
      return runUserCommand(parsed.positionals, parsed.flags, io, dir);
    case "migrate":
      return runMigrate(parsed.flags, io, dir, postgresUrl);
    default:
      break;
  }

  const actor = resolveActor(parsed.flags, io.env, config);
  const hints = hintFlags(parsed.flags);
  // Reads must not conjure a board: `ukb board` in the wrong directory should
  // say so, not report an empty one.
  const kanban = openBoard({
    dir,
    storage,
    create: !READ_ONLY_COMMANDS.has(command),
    owner: resolveOwner(io.env, config),
    server: transport.server,
    token: transport.token,
    postgresUrl,
    openAccess,
  });
  try {
    switch (command) {
      case "mine": {
        if (defaultView) {
          const explicitProject = flagString(parsed.flags, "project");
          const subproject = flagString(parsed.flags, "subproject") ?? null;
          let allCards: Card[];
          let project: string | null;
          if (explicitProject !== undefined) {
            allCards = await kanban.cards();
            project = matchBoardProject(
              explicitProject,
              allCards.map((card) => card.project),
            );
          } else {
            // Decide from local evidence first: a remote caller with no
            // project context should go straight to projectSummary() instead
            // of paying for a full cards() round-trip it will throw away.
            const detected = detectedProjectName(io, dir);
            if (detected === null) {
              io.stdout(
                `no project inferred from ${sanitizeTerminalText(io.cwd)} — showing project counts:\n\n${formatProjects(await kanban.projectSummary(), hints)}`,
              );
              return 0;
            }
            allCards = await kanban.cards();
            project = matchBoardProject(
              detected,
              allCards.map((card) => card.project),
            );
          }
          if (project === null || project === "") {
            io.stdout(
              `no project inferred from ${sanitizeTerminalText(io.cwd)} — showing project counts:\n\n${formatProjects(await kanban.projectSummary(), hints)}`,
            );
            return 0;
          }
          io.stdout(
            formatProjectOpen({
              project,
              allCards,
              subproject,
              byId: new Map(allCards.map((card) => [card.id, card])),
              hints,
            }),
          );
          return 0;
        }
        const projectFlag = flagString(parsed.flags, "project");
        const subprojectFlag = flagString(parsed.flags, "subproject");
        // One read of the board feeds both the claim list and the hidden
        // breakdown. Reading twice would cost a second remote round-trip and
        // let a concurrent write make the two halves of one output disagree.
        const allCards = await kanban.cards();
        const hintProject =
          projectFlag !== undefined
            ? matchBoardProject(
                projectFlag,
                allCards.map((card) => card.project),
              )
            : inferredProject(io, dir, allCards);
        const projectFilter = projectFlag === undefined ? null : hintProject;
        const subprojectFilter = subprojectFlag ?? null;
        const cards = allCards.filter(
          (card) =>
            card.assignee === actor.name &&
            isInPlay(card.state) &&
            (projectFilter === null || card.project === projectFilter) &&
            (subprojectFilter === null || card.subproject === subprojectFilter),
        );
        io.stdout(
          formatMine(
            cards,
            actor.name,
            new Map(allCards.map((card) => [card.id, card])),
            {
              allCards,
              project: hintProject === "" ? null : hintProject,
              subproject: subprojectFlag ?? null,
            },
            hints,
          ),
        );
        return 0;
      }
      case "list": {
        const summaries = await kanban.projectSummary();
        if (flagBoolean(parsed.flags, "json")) {
          io.stdout(JSON.stringify({ projects: summaries }));
          return 0;
        }
        io.stdout(formatProjects(summaries, hints));
        return 0;
      }
      case "board": {
        const board = await kanban.board(
          flagString(parsed.flags, "project"),
          flagString(parsed.flags, "subproject"),
        );
        // `--json` is the raw machine door onto the same board the text
        // renderer shows. `--brief` is its list projection: the Pi overlay only
        // needs identity/ownership, not 100 KiB of bodies, notes and audit data.
        if (flagBoolean(parsed.flags, "json")) {
          const snapshot = flagBoolean(parsed.flags, "brief")
            ? {
                someday: board.someday.map(briefCard),
                todo: board.todo.map(briefCard),
                doing: board.doing.map(briefCard),
                review: board.review.map(briefCard),
                done: board.done.map(briefCard),
              }
            : board;
          let telemetry:
            | {
                live: ReturnType<typeof buildInsights>["live"];
                last24h: ReturnType<typeof buildInsights>["last24h"];
                runtimeSeries: ReturnType<
                  typeof buildInsights
                >["runtimeSeries"];
              }
            | undefined;
          if (flagBoolean(parsed.flags, "pulse")) {
            if (kanban.events !== undefined) {
              // The DSH sidebar and anything else reading `board --pulse` must
              // get the same sampled running-agent series as GET /api/insights.
              let runtimeSamples;
              try {
                const { readRuntimeSeries } =
                  await import("@wayblink/kanbanplus-server");
                runtimeSamples = readRuntimeSeries(dir, await kanban.cards());
              } catch {
                // An older bundled server has no history module; keep the pulse
                // usable and simply omit the optional series.
                runtimeSamples = undefined;
              }
              const runtime = runtimeForPulse(dir);
              const summary = buildInsights({
                events: await kanban.events(),
                cards: await kanban.cards(),
                days: 1,
                timeZone: flagString(parsed.flags, "tz") ?? "UTC",
                project: flagString(parsed.flags, "project"),
                liveAgents: runtime.liveAgents,
                runtimeMeta: runtime.runtimeMeta,
                pulseFrom: flagString(parsed.flags, "pulse-from"),
                pulseTo: flagString(parsed.flags, "pulse-to"),
                runtimeSamples,
              });
              telemetry = {
                live: summary.live,
                last24h: summary.last24h,
                runtimeSeries: summary.runtimeSeries,
              };
            } else if (transport.server !== null) {
              // A remote board has no local event log or history file. Ask
              // the server that owns them for the same `/api/insights` payload
              // the Web cockpit uses, instead of silently omitting telemetry.
              try {
                telemetry = await fetchRemotePulseTelemetry(
                  transport.server,
                  transport.token,
                  {
                    timeZone: flagString(parsed.flags, "tz") ?? "UTC",
                    project: flagString(parsed.flags, "project"),
                    pulseFrom: flagString(parsed.flags, "pulse-from"),
                    pulseTo: flagString(parsed.flags, "pulse-to"),
                  },
                  remotePulseTimeoutMs(io.env.UKB_REMOTE_PULSE_TIMEOUT_MS),
                );
              } catch {
                // Telemetry is optional: an older remote server without
                // /api/insights, an error there, or a hung insights request
                // must not hide the card lists. Emit no diagnostic either —
                // DSH concatenates stdout and stderr before parsing this JSON.
                telemetry = undefined;
              }
            }
          }
          io.stdout(
            JSON.stringify({
              ...snapshot,
              projects: await kanban.projects(),
              ...(telemetry ?? {}),
            }),
          );
          return 0;
        }
        io.stdout(
          formatBoard(
            board,
            await kanban.projects(),
            // Full index: a project slice must still count children in other
            // projects, or an umbrella's `▸done/total` would undercount.
            new Map((await kanban.cards()).map((card) => [card.id, card])),
          ),
        );
        return 0;
      }
      case "show": {
        const id = requireId(parsed.positionals[0], command);
        const card = await kanban.card(id);
        if (!card)
          throw new KanbanError("card_not_found", `card ${id} not found`);
        const allCards = await kanban.cards();
        io.stdout(
          formatCard(card, await kanban.history(id), {
            parent:
              card.parent === null ? null : await kanban.card(card.parent),
            children: await kanban.childrenOf(id),
            mergedInto:
              card.mergedInto === null
                ? null
                : await kanban.card(card.mergedInto),
            mergedFrom: allCards.filter(
              (entry) => entry.mergedInto === card.id,
            ),
          }),
        );
        return 0;
      }
      case "add": {
        const title = parsed.positionals.join(" ").trim();
        if (!title)
          throw new UsageError(
            'ukb add needs a title: ukb add "fix the flaky test"',
          );
        const { card } = await kanban.add(
          {
            title,
            body: flagString(parsed.flags, "body") ?? null,
            assignee: flagString(parsed.flags, "assignee") ?? null,
            reviewer: flagString(parsed.flags, "reviewer") ?? null,
            project: clearableFlag(parsed.flags, "project"),
            subproject: clearableFlag(parsed.flags, "subproject"),
            priority: flagPriority(parsed.flags),
            blockedBy: flagNumbers(parsed.flags, "blocked-by"),
          },
          actor,
          "cli",
        );
        io.stdout(formatMutation(card, "created"));
        return 0;
      }
      case "edit": {
        const id = requireId(parsed.positionals[0], command);
        const { card } = await kanban.edit(
          id,
          {
            title: flagString(parsed.flags, "title"),
            body: flagString(parsed.flags, "body"),
            assignee: flagString(parsed.flags, "assignee"),
            reviewer: flagString(parsed.flags, "reviewer"),
            project: clearableFlag(parsed.flags, "project"),
            subproject: clearableFlag(parsed.flags, "subproject"),
            priority: flagPriority(parsed.flags),
          },
          actor,
          "cli",
        );
        io.stdout(formatMutation(card, "updated"));
        return 0;
      }
      case "claim": {
        // Batch-claiming is refused rather than quietly ignored: the board's
        // invariant is exactly one card in `doing`, so `claim 1 2` is a
        // contradiction, not a convenience.
        if (parsed.positionals.length > 1) {
          throw new UsageError(
            "ukb claim takes one card at a time — the board allows exactly one card in doing. Claim each in turn.",
          );
        }
        const id = requireId(parsed.positionals[0], command);
        const result = await TRANSITION_VERBS[command].run(kanban, id, actor);
        io.stdout(
          describeMutation(
            formatCardBrief(result.card),
            result,
            TRANSITION_VERBS[command].verb,
          ),
        );
        return 0;
      }
      case "review":
      case "done":
      case "reopen": {
        // Batch: one line per card, in the order given. A card the board
        // refuses throws, so the run stops there — a later card is not
        // transitioned on the strength of an earlier one that failed — and
        // everything applied before the stop has already been printed.
        const ids = requireIds(parsed.positionals, command);
        for (const id of ids) {
          const result = await TRANSITION_VERBS[command].run(kanban, id, actor);
          io.stdout(
            describeMutation(
              formatCardBrief(result.card),
              result,
              TRANSITION_VERBS[command].verb,
            ),
          );
        }
        return 0;
      }
      case "move": {
        const id = requireId(parsed.positionals[0], command);
        const to = parsed.positionals[1];
        if (
          !to ||
          !["someday", "todo", "doing", "review", "done"].includes(to)
        ) {
          throw new UsageError(
            "ukb move needs a column: ukb move <id> <someday|todo|doing|review|done>",
          );
        }
        const result = await kanban.move(id, to as CardState, actor, "cli");
        io.stdout(
          describeMutation(
            formatCardBrief(result.card),
            result,
            `moved to ${to}`,
          ),
        );
        return 0;
      }
      case "delete": {
        // Batch, like the transition verbs above.
        const ids = requireIds(parsed.positionals, command);
        for (const id of ids) {
          await kanban.remove(id, actor, "cli");
          io.stdout(`deleted #${id}`);
        }
        return 0;
      }
      case "block":
      case "unblock": {
        const id = requireId(parsed.positionals[0], command);
        const by = Number(flagString(parsed.flags, "by"));
        if (!Number.isInteger(by) || by <= 0) {
          throw new UsageError(`ukb ${command} needs --by <card id>`);
        }
        const { card } =
          command === "block"
            ? await kanban.block(id, by, actor, "cli")
            : await kanban.unblock(id, by, actor, "cli");
        io.stdout(
          formatMutation(
            card,
            command === "block" ? `blocked on #${by}` : `unblocked from #${by}`,
          ),
        );
        return 0;
      }
      case "parent":
      case "unparent": {
        const id = requireId(parsed.positionals[0], command);
        if (command === "unparent") {
          const { card } = await kanban.unparent(id, actor, "cli");
          io.stdout(formatMutation(card, "now top-level"));
          return 0;
        }
        const of = Number(flagString(parsed.flags, "of"));
        if (!Number.isInteger(of) || of <= 0) {
          throw new UsageError("ukb parent needs --of <card id>");
        }
        const { card } = await kanban.parent(id, of, actor, "cli");
        io.stdout(formatMutation(card, `child of #${of}`));
        return 0;
      }
      case "relate":
      case "unrelate": {
        const id = requireId(parsed.positionals[0], command);
        const withId = Number(flagString(parsed.flags, "with"));
        if (!Number.isInteger(withId) || withId <= 0) {
          throw new UsageError(`ukb ${command} needs --with <card id>`);
        }
        if (command === "unrelate") {
          const { card } = await kanban.unrelate(id, withId, actor, "cli");
          io.stdout(formatMutation(card, `unrelated from #${withId}`));
          return 0;
        }
        const as = flagString(parsed.flags, "as") ?? "upstream";
        if (as !== "upstream" && as !== "downstream") {
          throw new UsageError(
            "ukb relate --as expects upstream (default) or downstream",
          );
        }
        const { card } = await kanban.relate(id, withId, as, actor, "cli");
        const waiting = as === "upstream" ? id : withId;
        const waitedOn = as === "upstream" ? withId : id;
        io.stdout(
          formatMutation(card, `#${waiting} now waits on #${waitedOn}`),
        );
        return 0;
      }
      case "merge": {
        const into = requireId(parsed.positionals[0], command);
        const from = parsed.positionals
          .slice(1)
          .map((raw) => requireId(raw, command));
        if (from.length === 0) {
          throw new UsageError(
            "ukb merge needs at least one source card: ukb merge <into> <from> [<from> …]",
          );
        }
        const { card } = await kanban.merge(into, from, actor, "cli");
        io.stdout(
          formatMutation(
            card,
            `absorbed ${from.map((id) => `#${id}`).join(", ")}`,
          ),
        );
        return 0;
      }
      case "note": {
        const id = requireId(parsed.positionals[0], command);
        const text = parsed.positionals.slice(1).join(" ").trim();
        if (!text) {
          throw new UsageError(
            'ukb note needs text: ukb note 4 "design doc" --url docs/design.md',
          );
        }
        const { card } = await kanban.addNote(
          id,
          { text, url: flagString(parsed.flags, "url") ?? null },
          actor,
          "cli",
        );
        const note = card.notes[card.notes.length - 1];
        io.stdout(
          formatMutation(
            card,
            `noted #${note?.id ?? "?"}${note?.url ? ` — ${note.url}` : ""}`,
          ),
        );
        return 0;
      }
      case "note-edit": {
        const id = requireId(parsed.positionals[0], command);
        const noteId = requireId(parsed.positionals[1], command);
        const text = parsed.positionals.slice(2).join(" ").trim();
        const url = flagString(parsed.flags, "url");
        if (!text && url === undefined) {
          throw new UsageError("ukb note-edit needs text and/or --url");
        }
        const { card } = await kanban.updateNote(
          id,
          noteId,
          {
            ...(text ? { text } : {}),
            ...(url !== undefined ? { url } : {}),
          },
          actor,
          "cli",
        );
        io.stdout(formatMutation(card, `updated note #${noteId}`));
        return 0;
      }
      case "note-remove": {
        const id = requireId(parsed.positionals[0], command);
        const noteId = requireId(parsed.positionals[1], command);
        const { card } = await kanban.removeNote(id, noteId, actor, "cli");
        io.stdout(formatMutation(card, `removed note #${noteId}`));
        return 0;
      }
      default:
        throw new UsageError(`unhandled command "${command}"`);
    }
  } finally {
    kanban.close();
  }
}

function runtimeForPulse(dir: string) {
  const runtime = readRuntimeAgentsSnapshot(dir);
  if (runtime.state === "missing") {
    return { liveAgents: undefined, runtimeMeta: undefined };
  }
  return {
    liveAgents: runtime.agents,
    runtimeMeta: {
      state: runtime.state,
      sources: runtime.sources,
      updatedAt: runtime.updatedAt,
      expiresAt: runtime.expiresAt,
      ttlMs: runtime.ttlMs,
    },
  };
}

interface PulseTelemetry {
  readonly live: ReturnType<typeof buildInsights>["live"];
  readonly last24h: ReturnType<typeof buildInsights>["last24h"];
  readonly runtimeSeries: ReturnType<typeof buildInsights>["runtimeSeries"];
}

const REMOTE_PULSE_TIMEOUT_MS = 5_000;

/** The timeout for optional remote telemetry; env only exists for tests. */
function remotePulseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) return REMOTE_PULSE_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : REMOTE_PULSE_TIMEOUT_MS;
}

/**
 * Read the historical pulse from a remote board's own aggregate endpoint.
 * The server applies its clock, event log, runtime snapshot and history; the
 * CLI only forwards the selected scope and returns the three telemetry fields
 * DSH expects from `board --json --pulse`.
 */
async function fetchRemotePulseTelemetry(
  server: string,
  token: string | null,
  query: {
    readonly timeZone: string;
    readonly project?: string | undefined;
    readonly pulseFrom?: string | undefined;
    readonly pulseTo?: string | undefined;
  },
  timeoutMs: number = REMOTE_PULSE_TIMEOUT_MS,
): Promise<PulseTelemetry> {
  const url = new URL(`${server.replace(/\/+$/u, "")}/api/insights`);
  url.searchParams.set("days", "1");
  url.searchParams.set("tz", query.timeZone);
  if (query.project !== undefined) {
    url.searchParams.set("project", query.project);
  }
  if (query.pulseFrom !== undefined) {
    url.searchParams.set("pulseFrom", query.pulseFrom);
  }
  if (query.pulseTo !== undefined) {
    url.searchParams.set("pulseTo", query.pulseTo);
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(
      `cannot reach the board server at ${server}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `board server answered HTTP ${response.status}: ${text.trim() || "(empty body)"}`,
    );
  }
  const body = (await response.json()) as Partial<PulseTelemetry>;
  return {
    live: body.live as PulseTelemetry["live"],
    last24h: body.last24h as PulseTelemetry["last24h"],
    runtimeSeries: body.runtimeSeries as PulseTelemetry["runtimeSeries"],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseHeartbeatAgents(raw: string): RuntimeAgentSample[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new UsageError("--agents-json expects a valid JSON array");
  }
  if (!Array.isArray(parsed)) {
    throw new UsageError("--agents-json expects a JSON array");
  }
  return parsed.map((value, index) => {
    const field = (name: string) => `--agents-json agent[${index}].${name}`;
    if (!isRecord(value)) {
      throw new UsageError(`--agents-json agent[${index}] must be an object`);
    }
    if (typeof value.agentId !== "string" || value.agentId.trim() === "") {
      throw new UsageError(`${field("agentId")} must be a non-empty string`);
    }
    if (value.model !== null && typeof value.model !== "string") {
      throw new UsageError(`${field("model")} must be a string or null`);
    }
    if (typeof value.cwd !== "string") {
      throw new UsageError(`${field("cwd")} must be a string`);
    }
    if (
      value.project !== undefined &&
      value.project !== null &&
      typeof value.project !== "string"
    ) {
      throw new UsageError(`${field("project")} must be a string or null`);
    }
    if (value.kind !== "main" && value.kind !== "subagent") {
      throw new UsageError(`${field("kind")} must be main | subagent`);
    }
    if (value.status !== "running" && value.status !== "idle") {
      throw new UsageError(`${field("status")} must be running | idle`);
    }
    if (
      typeof value.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(value.updatedAt))
    ) {
      throw new UsageError(`${field("updatedAt")} must be an ISO timestamp`);
    }
    if (
      value.parentId !== undefined &&
      value.parentId !== null &&
      typeof value.parentId !== "string"
    ) {
      throw new UsageError(`${field("parentId")} must be a string or null`);
    }
    return {
      agentId: value.agentId.trim(),
      model: value.model,
      cwd: value.cwd,
      ...(value.project === undefined
        ? {}
        : { project: value.project as string | null }),
      kind: value.kind,
      status: value.status,
      updatedAt: value.updatedAt,
      ...(value.parentId === undefined
        ? {}
        : { parentId: value.parentId as string | null }),
    };
  });
}

function runHeartbeat(
  flags: Record<string, string | true>,
  io: Io,
  dir: string,
): number {
  const writerId = flagString(flags, "writer-id")?.trim();
  const source = flagString(flags, "source")?.trim();
  const rawAgentId = flagString(flags, "agent-id");
  if (flags["agent-id"] !== undefined && rawAgentId === undefined) {
    throw new UsageError("--agent-id expects a non-empty string");
  }
  const agentId = rawAgentId?.trim();
  if (rawAgentId !== undefined && !agentId) {
    throw new UsageError("--agent-id expects a non-empty string");
  }
  if (
    flags.clear !== undefined &&
    flags.clear !== true &&
    flags.clear !== "true" &&
    flags.clear !== "false"
  ) {
    throw new UsageError("--clear expects true | false");
  }
  const clear = flags.clear === true || flags.clear === "true";
  const rawAgentsJson = flagString(flags, "agents-json");
  if (flags["agents-json"] !== undefined && rawAgentsJson === undefined) {
    throw new UsageError("--agents-json expects a JSON array");
  }
  const agentsJson = rawAgentsJson;
  if (!writerId || !source) {
    throw new UsageError(
      "ukb heartbeat needs --writer-id <id> --source <harness> and one of --agent-id, --agents-json, --clear",
    );
  }
  const modes = [agentId !== undefined, agentsJson !== undefined, clear].filter(
    Boolean,
  ).length;
  if (modes !== 1) {
    throw new UsageError(
      "ukb heartbeat accepts exactly one of --agent-id, --agents-json, --clear",
    );
  }
  let batchAgents: RuntimeAgentSample[] = [];
  if (agentsJson !== undefined) {
    batchAgents = parseHeartbeatAgents(agentsJson);
  }
  const kind = flagString(flags, "kind") ?? "main";
  if (kind !== "main" && kind !== "subagent") {
    throw new UsageError("--kind expects main | subagent");
  }
  const status = flagString(flags, "status") ?? "running";
  if (status !== "running" && status !== "idle") {
    throw new UsageError("--status expects running | idle");
  }
  const now = new Date();
  const path = writeRuntimeAgentSnapshot(dir, {
    schemaVersion: 1,
    source,
    writerId,
    updatedAt: now.toISOString(),
    agents: clear
      ? []
      : agentsJson !== undefined
        ? batchAgents
        : [
            {
              agentId: agentId ?? "",
              model: flagString(flags, "model") ?? null,
              cwd: flagString(flags, "cwd") ?? io.cwd,
              ...(flagString(flags, "project") === undefined
                ? {}
                : { project: flagString(flags, "project") }),
              kind,
              status,
              updatedAt: now.toISOString(),
              ...(flagString(flags, "parent-id") === undefined
                ? {}
                : { parentId: flagString(flags, "parent-id") }),
            },
          ],
  });
  io.stdout(path);
  return 0;
}

/**
 * Long-lived writer used by DSH while its bundle is loaded. The Web server and
 * this command share exactly the same sampler, project attribution and gap
 * semantics; only the process lifetime differs. Multiple writers append to the
 * same UTC-day shards and readers de-duplicate by timestamp.
 */
async function runRuntimeSampler(
  io: Io,
  dir: string,
  storage: "sqlite" | "jsonl" | "memory" | "postgres",
  postgresUrl: string | undefined,
  openAccess: boolean,
): Promise<number> {
  const [{ startRuntimeHistorySampler }, { openBoard }] = await Promise.all([
    import("@wayblink/kanbanplus-server"),
    import("@wayblink/kanbanplus-core"),
  ]);
  const config = loadConfig(io.env);
  const kanban = openBoard({
    dir,
    create: false,
    owner: resolveOwner(io.env, config),
    storage,
    postgresUrl,
    openAccess,
  });
  let warned = false;
  try {
    const stop = startRuntimeHistorySampler({
      dir,
      cards: () => kanban.cards(),
      unref: false,
      onError: (error) => {
        if (warned) return;
        warned = true;
        io.stderr(
          `[ukb] runtime history sampling failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },
    });
    try {
      await new Promise<void>((resolve) => {
        const finish = () => {
          process.off("SIGINT", finish);
          process.off("SIGTERM", finish);
          resolve();
        };
        process.once("SIGINT", finish);
        process.once("SIGTERM", finish);
      });
    } finally {
      stop();
    }
    return 0;
  } finally {
    kanban.close();
  }
}

async function runLogin(
  flags: Record<string, string | true>,
  io: Io,
  config: { readonly server?: string },
): Promise<number> {
  const server =
    flagString(flags, "server") ?? io.env.UKB_SERVER ?? config.server;
  if (server === undefined || server.trim() === "") {
    throw new UsageError(
      "ukb login needs --server <url> (or UKB_SERVER / server in ~/.config/ukb/config.json)",
    );
  }
  const token =
    flagString(flags, "token") ??
    io.env.UKB_TOKEN ??
    (await readPipedLine()).trim();
  if (token.trim() === "") {
    throw new UsageError(
      "ukb login needs a token: pass --token, set UKB_TOKEN, or pipe it on stdin",
    );
  }
  const path = saveCredential(io.env, server, token);
  io.stdout(`signed in to ${server}`);
  io.stdout(`  token stored at ${path} (0600)`);
  return 0;
}

async function runLogout(
  flags: Record<string, string | true>,
  io: Io,
  config: { readonly server?: string },
): Promise<number> {
  const server =
    flagString(flags, "server") ?? io.env.UKB_SERVER ?? config.server;
  if (server === undefined || server.trim() === "") {
    throw new UsageError(
      "ukb logout needs --server <url> (or UKB_SERVER / server in ~/.config/ukb/config.json)",
    );
  }
  const removed = removeCredential(io.env, server);
  io.stdout(
    removed ? `signed out of ${server}` : `no stored token for ${server}`,
  );
  return 0;
}

async function runWeb(
  flags: Record<string, string | true>,
  io: Io,
  dir: string,
  storage: "sqlite" | "jsonl" | "memory" | "postgres",
  postgresUrl: string | undefined,
  openAccess: boolean,
  auth: boolean | undefined,
): Promise<number> {
  const { startServer } = await import("@wayblink/kanbanplus-server");
  const uiDir = flagString(flags, "ui") ?? (await resolveDefaultUiDir());

  // The browser acts as the machine's owner, not as whatever user account the
  // server happens to run under: one person, one name, same as the terminal.
  const config = loadConfig(io.env);
  const owner = resolveOwner(io.env, config);

  const running = await startServer({
    dir,
    storage,
    postgresUrl,
    openAccess,
    auth,
    host: flagString(flags, "host"),
    port: flagString(flags, "port")
      ? Number(flagString(flags, "port"))
      : undefined,
    token: flagString(flags, "token"),
    allowAnonymous: flagBoolean(flags, "allow-anonymous"),
    uiDir,
    owner,
    actor: { type: "human", name: owner },
    // Where a card note's document link may point. Comma-separated because
    // the argv parser keeps the last of a repeated flag.
    docRoots: (flagString(flags, "doc-root") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  });

  io.stdout("");
  io.stdout(`KanbanPlus — ${running.url}`);
  io.stdout(`  store  ${dir}/.ukb (${storage})`);
  io.stdout(
    uiDir
      ? `  ui     ${uiDir}`
      : "  ui     none (install @wayblink/kanbanplus-web or pass --ui <dir>)",
  );
  const docRoots = (flagString(flags, "doc-root") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  io.stdout(
    docRoots.length > 0
      ? `  docs   ${docRoots.join(", ")}`
      : "  docs   cwd and the store dir only (pass --doc-root to allow more)",
  );
  io.stdout("  Ctrl+C to stop");
  io.stdout("");

  if (!flagBoolean(flags, "no-open")) {
    openBrowser(running.url);
  }

  await new Promise<void>((resolve) => {
    process.on("SIGINT", () => resolve());
    process.on("SIGTERM", () => resolve());
  });
  await running.close();
  return 0;
}

function openBrowser(url: string): void {
  const opener =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "start"
        : "xdg-open";
  try {
    const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // opening a browser is best-effort
  }
}

async function resolveDefaultUiDir(): Promise<string | undefined> {
  try {
    const url = hereUrl();
    if (!url) return undefined;
    const bundled = fileURLToPath(new URL("../web/index.html", url));
    if (existsSync(bundled)) return dirname(bundled);
    // require.resolve returns a filesystem path, not a URL.
    const require = createRequire(url);
    return dirname(require.resolve("@wayblink/kanbanplus-web/dist/index.html"));
  } catch {
    return undefined;
  }
}

/** `import.meta.url` is undefined in the bundled binary — fall back to argv[1]. */
function hereUrl(): string | undefined {
  if (
    typeof import.meta.url === "string" &&
    import.meta.url.startsWith("file:")
  ) {
    return import.meta.url;
  }
  const entry = process.argv[1];
  return entry ? pathToFileURL(resolve(entry)).href : undefined;
}

/**
 * A flag whose empty spelling means "clear it".
 *
 * `--project ""` and `--subproject ""` need a way to say null: the slug
 * schemas reject an empty string, and without this the CLI could set a scope
 * but never take it back.
 */
function clearableFlag(
  flags: Record<string, string | true>,
  name: string,
): string | null | undefined {
  const value = flagString(flags, name);
  return value === "" ? null : value;
}

/**
 * `--priority`, validated here so the error names the accepted values rather
 * than surfacing as a zod message from three layers down.
 */
function flagPriority(
  flags: Record<string, string | true>,
): CardPriority | undefined {
  const value = flagString(flags, "priority");
  if (value === undefined) return undefined;
  if (value === "pending") {
    // Retired in favour of the `someday` state. The old value is common enough
    // in muscle memory (and in docs) that a bare "expects high | normal | low"
    // would read as a typo rather than a moved concept.
    throw new UsageError(
      '"--priority pending" is gone: shelving is now a column. Use `ukb move <id> someday` (or create the card and move it).',
    );
  }
  if (!(CARD_PRIORITIES as readonly string[]).includes(value)) {
    throw new UsageError(
      `--priority expects ${CARD_PRIORITIES.join(" | ")} (got "${value}")`,
    );
  }
  return value as CardPriority;
}

function requireId(value: string | undefined, command: string): number {
  const id = Number(value);
  if (!value || !Number.isInteger(id) || id <= 0) {
    throw new UsageError(`ukb ${command} needs a card id: ukb ${command} <id>`);
  }
  return id;
}

/**
 * Every positional as a card id, for the batch verbs.
 *
 * One id is the common case and must stay valid, so `ukb done 1` and
 * `ukb done 1 2` share this path. A bad id anywhere is a usage error rather than
 * a skipped card: silently dropping `done 1 abc 3` would leave the caller
 * believing three cards were retired.
 */
function requireIds(values: readonly string[], command: string): number[] {
  if (values.length === 0) {
    throw new UsageError(
      `ukb ${command} needs at least one card id: ukb ${command} <id> [<id> …]`,
    );
  }
  const ids = values.map((value) => Number(value));
  for (const [index, id] of ids.entries()) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new UsageError(
        `ukb ${command} expects positive card ids (got "${values[index]}")`,
      );
    }
  }
  return ids;
}

export { formatCardBrief, resolveDefaultUiDir };
/** Every subcommand the CLI accepts — other front doors check themselves against it. */
export const CLI_COMMANDS = COMMANDS;
