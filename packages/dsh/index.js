/**
 * ukb — DeepSeek Harness bundle for using-kanban.
 *
 * The DSH counterpart of `packages/pi`: one `ukb` tool, one `/ukb` command, and
 * the board guidance in the system prompt. Every read and write is the `ukb`
 * CLI; there is no board logic here at all.
 *
 * Differences from the Pi extension, all forced by the host:
 *  - no overlay panel (DSH plugins render through slots, not a TUI) — the
 *    browser half's Full board button starts `ukb web` and opens it;
 *  - no per-turn digest yet: DSH has no pre-turn message hook that is guaranteed
 *    to land before the turn's first step, so the digest would arrive late.
 */

import { spawn } from "node:child_process";
import { homedir, userInfo } from "node:os";

import { defineTool } from "@deepseek-ai/dsh-tools";

import {
  ACTIONS,
  COLUMNS,
  DIRECTIONS,
  PRIORITIES,
  buildArgs,
  splitTokens,
} from "./src/args.js";
import { createBoardCache } from "./src/board-cache.js";
import { createBoardReader } from "./src/board-reader.js";
import { readUkbConfig } from "./src/config.js";
import { createDshRuntimeHistory } from "./src/dsh-runtime-history.js";
import { renderGuidance, resolveGuidance } from "./src/guidance.js";
import { createDshRuntimeReporter, modelArgsFor } from "./src/live-agents.js";
import { resolveUkb } from "./src/resolve.js";
import { createDshRuntimeHistorySampler } from "./src/runtime-history.js";
import {
  WEB_ARGS,
  WEB_VERB,
  createDetachedWebSpawner,
  createWebController,
  launchWebServer,
  remoteWebUrl,
} from "./src/web.js";

export const name = "ukb";

export const inject = ["tools", "agents"];

const TOOL_NAME = "ukb";
const SECTION_NAME = "tool:ukb";
const SECTION_ORDER = 151;
const AGENT_NAME = "dsh";
const MAX_OUTPUT_CHARS = 24_000;

const TOOL_DESCRIPTION = [
  "The shared kanban board (ukb): list and read cards, claim work, move it through review,",
  "and record notes. Use it as your todo list for anything another agent or a human may need to see.",
  "`mine` first, `show` before acting, `claim` before starting, `review` when ready.",
  "Card bodies hold target files and acceptance criteria.",
].join(" ");

/**
 * The same strict timestamp gate as core's `parseStrictIsoTimestamp`: a full
 * calendar date and wall-clock time with an explicit `Z` or `±HH:mm` zone.
 * `Date.parse` is not a validator here — it accepts `"0"` and silently rolls
 * impossible dates such as February 30 into March.
 */
const STRICT_ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/** @param {unknown} value */
export function parseStrictIsoTimestamp(value) {
  if (typeof value !== "string") return null;
  const match = STRICT_ISO_TIMESTAMP.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const millisecond =
    match[7] === undefined ? 0 : Number(match[7].padEnd(3, "0"));
  const zone = match[8];

  let offsetMs = 0;
  if (zone !== "Z") {
    const offsetHours = Number(match[10]);
    const offsetMinutes = Number(match[11]);
    if (offsetHours > 23 || offsetMinutes > 59) return null;
    const sign = match[9] === "+" ? 1 : -1;
    offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
  }

  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, millisecond);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second ||
    probe.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }
  const timestamp = probe.getTime() - offsetMs;
  return Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * Resolve the cockpit's optional historical bounds. Both ends are required
 * together, both naming styles are accepted but not mixed, and the same
 * strict ISO + calendar + 366-day + not-in-the-future rules as core apply.
 *
 * @param {URLSearchParams} searchParams
 * @param {number} [now]
 * @returns {{ pulseFrom?: string, pulseTo?: string }}
 */
export function parseCockpitPulseRange(searchParams, now = Date.now()) {
  const camel = searchParams.has("pulseFrom") || searchParams.has("pulseTo");
  const kebab = searchParams.has("pulse-from") || searchParams.has("pulse-to");
  if (camel && kebab) {
    throw new RangeError(
      "use either pulseFrom/pulseTo or pulse-from/pulse-to, not both",
    );
  }
  const rawFrom = searchParams.get(camel ? "pulseFrom" : "pulse-from");
  const rawTo = searchParams.get(camel ? "pulseTo" : "pulse-to");
  if ((rawFrom === null) !== (rawTo === null)) {
    throw new RangeError("pulseFrom and pulseTo must be supplied together");
  }
  if (rawFrom === null || rawTo === null) return {};
  const start = parseStrictIsoTimestamp(rawFrom);
  const end = parseStrictIsoTimestamp(rawTo);
  if (start === null || end === null) {
    throw new RangeError(
      "pulse range must use strict ISO-8601 timestamps with an explicit time zone",
    );
  }
  if (start >= end) throw new RangeError("pulseFrom must be before pulseTo");
  if (end > now) throw new RangeError("pulseTo cannot be in the future");
  if (end - start > 366 * 86_400_000) {
    throw new RangeError("pulse range cannot exceed 366 days");
  }
  return { pulseFrom: rawFrom, pulseTo: rawTo };
}

/** @param {string} text */
function boundOutput(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const cut = text.lastIndexOf("\n", MAX_OUTPUT_CHARS);
  const end = cut > 0 ? cut : MAX_OUTPUT_CHARS;
  return `${text.slice(0, end)}\n… (output truncated at ${MAX_OUTPUT_CHARS} chars — re-read with show <id> or a narrower board --project)`;
}

/**
 * Run the CLI. Never rejects for a non-zero exit: exit 1 is a usage error and
 * exit 2 is a `KanbanError` printed as `code: message` on stderr; the caller
 * decides what to show.
 *
 * @param {import("./src/resolve.js").UkbCommand} cli
 * @param {readonly string[]} argv
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ code: number, output: string }>}
 */
function runUkb(cli, argv, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli.command, [...cli.prefix, ...argv], {
      env: { ...process.env, ...cli.env, UKB_AGENT_TYPE: "agent" },
      stdio: ["ignore", "pipe", "pipe"],
      ...(signal === undefined ? {} : { signal }),
    });
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    child.stdout?.on("data", (chunk) => out.push(String(chunk)));
    child.stderr?.on("data", (chunk) => err.push(String(chunk)));
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      const text = [...out, ...err].join("").trim() || "(no output)";
      resolve({ code: code ?? 1, output: text });
    });
  });
}

/**
 * @param {boolean} ok
 * @param {string} text
 */
function commandResult(ok, text) {
  return { kind: ok ? "success" : "error", text };
}

export function apply(ctx, rowConfig = {}) {
  const guidance = resolveGuidance(rowConfig.guidance);
  const cli = resolveUkb(rowConfig.ukb_path);

  if (cli === null) {
    ctx.logger?.warn?.(
      "[ukb] the `ukb` CLI was not found (set ukb_path in the bundle config, or install the CLI). The tool will report this on each call.",
    );
  } else {
    ctx.logger?.info?.(`[ukb] using ${cli.source}`);
  }

  /* ---------------- live agents (runtime writer heartbeat) ----------------- */

  // `kb board --pulse` learns who is actually working from the merged
  // `<board>/.ukb/runtime-agents/*.json` snapshots, not from the board's own
  // columns. While loaded, this Host instance refreshes its own writer every
  // two seconds with every live DSH agent — running and idle, main sessions
  // and subagents. A unique writerId per instance keeps concurrent DSH Hosts
  // and other harnesses from overwriting each other; the shared reader owns
  // the 60-second TTL.
  //
  // Missing host APIs and failed writes (read-only home, full disk, host API
  // change) must never take the Host or the board tools down: the reporter
  // warns once per failure streak and the rest of the plugin keeps working.
  const runtimeReporter = createDshRuntimeReporter({
    dir: process.env.UKB_DIR?.trim() || homedir(),
    agents: ctx.agents,
    logger: ctx.logger,
  });
  // The reporter unrefs its own interval so it cannot keep the process alive;
  // this effect cleans up the timer and clears only this Host's own writer.
  // Register it before start(): the initial synchronous report() runs host
  // code that can re-enter unload, and a later effect registration failure
  // must not orphan the reporter.
  ctx.effect(() => () => runtimeReporter.dispose());
  runtimeReporter.start();

  // History is hybrid: DSH sessions are reconstructed from committed session
  // events, while every other harness keeps the shared 30-second sampler. The
  // sampler excludes source=dsh; this effect owns DSH's incremental event cache
  // and one bounded startup backfill, with no polling timer.
  const runtimeHistory = createDshRuntimeHistorySampler({
    cli,
    remote: () => remoteWebUrl(process.env, readUkbConfig()),
    logger: ctx.logger,
  });
  ctx.effect(() => () => runtimeHistory.dispose());
  runtimeHistory.start();

  const dshRuntimeHistory = createDshRuntimeHistory({
    dir: process.env.UKB_DIR?.trim() || homedir(),
    ctx,
    logger: ctx.logger,
  });
  ctx.effect(() => () => dshRuntimeHistory.dispose());
  dshRuntimeHistory.start();

  // Board panel / cockpit reads share one short-lived memo so their two
  // 20-second polls do not each spawn a full `board --pulse` replay.
  const boardCache = createBoardCache();
  const READ_ONLY_VERBS = new Set([
    "",
    "board",
    "list",
    "show",
    "mine",
    "help",
  ]);

  /** Whether an argv only reads the board (never invalidates the memo). */
  const isReadOnly = (argv) => {
    const verb =
      argv.find((arg) => typeof arg === "string" && !arg.startsWith("-")) ?? "";
    return READ_ONLY_VERBS.has(verb);
  };

  /** @param {readonly string[]} argv @param {AbortSignal | undefined} signal */
  const invoke = async (argv, signal) => {
    if (cli === null) {
      return {
        code: 2,
        output:
          "ukb CLI not found: set ukb_path in the bundle config or put `ukb` on PATH.",
      };
    }
    // A write through the host's own tool must be visible to the next read:
    // drop the memo before it runs (a poll already in flight may have read the
    // old board) and again after it lands (that poll may have stored it).
    const mutating = !isReadOnly(argv);
    if (mutating) boardCache.invalidate();
    // Identity goes last: the CLI's parser accepts global flags after positionals.
    // Model attribution only rides on writes, and only when the Host can say
    // which agent is executing the call (tool calls can come from main sessions
    // or subagents; a slash command with no initiator carries no flag).
    const result = await runUkb(
      cli,
      [
        ...argv,
        ...modelArgsFor(ctx, argv),
        "--agent",
        AGENT_NAME,
        "--agent-type",
        "agent",
      ],
      signal,
    );
    if (mutating) boardCache.invalidate();
    return result;
  };

  /* ---------------------------- full board (`ukb web`) ---------------------- */

  // The panel's Full board button and the `/ukb web` command share one owner.
  // The controller deduplicates concurrent starts and owns the `disposed` /
  // `stopRequested` flags: a stop or unload that arrives while
  // `launchWebServer` is still waiting for the URL stops the arriving process
  // instead of leaving it behind as an orphan.
  const web = createWebController({
    remote: () => remoteWebUrl(process.env, readUkbConfig()),
    launch: async () => {
      if (cli === null) {
        throw new Error(
          "ukb CLI not found: set ukb_path in the bundle config or put `ukb` on PATH.",
        );
      }
      const launch = await launchWebServer({
        argv: [WEB_VERB, ...WEB_ARGS],
        spawn: createDetachedWebSpawner(cli),
      });
      if (!launch.ok) throw new Error(launch.error);
      return launch.server;
    },
  });

  /** Start — or reuse — the full board UI (`ukb web`). */
  const ensureWeb = () => web.start();

  /**
   * `/ukb web` — the same launch as the panel's Full board button, answered
   * with the URL instead of a tab.
   *
   * The generic command path awaits the CLI, and `ukb web` is the one verb that
   * does not return, so it would park the command until it was aborted. `stop`
   * is this Host's word: the process to wind down is the one it started.
   *
   * @param {readonly string[]} rest tokens after the `web` verb
   */
  const handleWebCommand = async (rest) => {
    if (rest.length === 1 && rest[0] === "stop") {
      const result = await web.stop();
      if (!result.stopped) {
        return commandResult(true, "ukb web: no server started by this Host");
      }
      return commandResult(true, `ukb web: stopped ${result.url}`);
    }
    const args = rest.filter((token) => token !== "--no-open");
    if (args.length > 0) {
      return commandResult(
        false,
        "ukb web: usage: /ukb web [--no-open] | /ukb web stop",
      );
    }
    try {
      const { url, mode, reused } = await ensureWeb();
      const state = reused ? "already running" : "started";
      const where =
        mode === "remote" ? "configured remote board" : "local server";
      return commandResult(true, `ukb web: ${state} (${where}) — ${url}`);
    } catch (error) {
      return commandResult(
        false,
        `ukb web: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  // The Host owns the server it started, exactly as `/ukb web` owns it in Pi.
  // A server started outside the panel (`ukb web` in a terminal) is not ours.
  ctx.effect(() => () => {
    void web.dispose().catch(() => undefined);
  });

  const systemPrompt = ctx.get("systemPrompt");
  if (systemPrompt !== undefined) {
    ctx.effect(() =>
      systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        text: renderGuidance(guidance),
      }),
    );
  }

  ctx.tools.register(
    defineTool({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      parameters: {
        action: {
          type: "string",
          enum: [...ACTIONS],
          required: true,
          description:
            "mine = your open cards (start here); board/list = the whole board; show = one card with body, notes and history; claim before starting; review/done/reopen; add/edit/move; block/parent/relate for structure; merge to combine small same-scope todo cards into one work item; note for paperwork.",
        },
        id: {
          type: "integer",
          description:
            "Card id for the single-card verbs; for merge, the target card that absorbs ids",
        },
        ids: {
          type: "array",
          items: { type: "integer" },
          description:
            "Several card ids for review/done/reopen/delete (claim accepts several so the CLI can refuse), or the source cards for merge (with id as the target)",
        },
        title: { type: "string", description: "add/edit: card title" },
        body: {
          type: "string",
          description:
            "add/edit: the card body — target files and acceptance criteria",
        },
        column: {
          type: "string",
          enum: [...COLUMNS],
          description:
            "move: target column; someday parks a card and clears its owner",
        },
        priority: {
          type: "string",
          enum: [...PRIORITIES],
          description: "add/edit: priority",
        },
        assignee: { type: "string", description: "add/edit: assignee name" },
        reviewer: { type: "string", description: "add/edit: reviewer name" },
        blockedBy: {
          type: "integer",
          description: "add/block: the card that must finish first",
        },
        project: {
          type: "string",
          description: "Project slug, or the board slice for mine/board",
        },
        other: {
          type: "integer",
          description: "relate/unrelate: the card on the other end",
        },
        parent: { type: "integer", description: "parent: the umbrella card" },
        direction: {
          type: "string",
          enum: [...DIRECTIONS],
          description: "relate: which side `other` sits on relative to `id`",
        },
        noteId: {
          type: "integer",
          description: "note-edit/note-remove: the note id shown by show",
        },
        text: {
          type: "string",
          description: "note: the remark line; note-edit: the new remark",
        },
        url: {
          type: "string",
          description: "note/note-edit: https://… or a path on this machine",
        },
        json: {
          type: "boolean",
          description: "list/board: machine-readable output",
        },
        brief: { type: "boolean", description: "board: one line per card" },
      },
      output: {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text", text: value }],
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        const params = /** @type {import("./src/args.js").UkbParams} */ (args);
        const { code, output } = await invoke(buildArgs(params), exec.signal);
        if (code !== 0) throw new Error(boundOutput(output));
        return boundOutput(output);
      },
    }),
  );

  const commands = ctx.get("commands");
  if (commands !== undefined) {
    /** @param {{ rawInput?: string, signal?: AbortSignal }} input */
    const handleSlashCommand = async ({ rawInput, signal }) => {
      const tokens = splitTokens((rawInput ?? "").trim());
      // `kb web` serves until signalled and must not be awaited here.
      if (tokens[0] === "web") return handleWebCommand(tokens.slice(1));
      const argv = tokens.length === 0 ? ["mine"] : tokens;
      try {
        const { code, output } = await invoke(argv, signal);
        return commandResult(code === 0, output);
      } catch (error) {
        return commandResult(
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    };

    ctx.effect(() =>
      commands.register({
        name: "kb",
        description:
          "KanbanPlus — no args lists your cards; `web` starts (or reuses) the full board UI and answers with its URL; `help` prints the CLI help; any other input passes through to the kb CLI",
        input: { hint: "[mine|board|show <id>|claim <id>|web|help]" },
        handler: handleSlashCommand,
      }),
    );
    ctx.effect(() =>
      commands.register({
        name: "ukb",
        description:
          "KanbanPlus (legacy alias for /kb) — no args lists your cards; `web` starts (or reuses) the full board UI; any other input passes through to the CLI",
        input: { hint: "[mine|board|show <id>|claim <id>|web|help]" },
        handler: handleSlashCommand,
      }),
    );
  }

  /* ------------------------------ web panel data ----------------------------- */

  // The browser half (client.js) renders a board panel and a composer chip, and
  // both need data the browser cannot reach. One exact route answers them; it is
  // a GET reader over the same CLI the tool uses, cached briefly so a polling
  // chip does not fork a process per second.
  // `ctx.get` is empty during apply; the route registers when the service is
  // actually available, which is also when a profile without a webserver keeps
  // this block dormant instead of failing the plugin.
  ctx.inject(["webServer"], (scope) => {
    const webServer = scope.webServer;
    // Who the board belongs to: the human owner from the ukb config (or the
    // machine name), and the agent name this bundle acts as. The panel filters
    // by both, so it must not guess them from the browser.
    const readIdentity = () => {
      const config = readUkbConfig();
      const configured =
        typeof config.owner === "string" ? config.owner.trim() : "";
      /** @type {{ owner: string | null, agent: string }} */
      const identity = {
        owner: process.env.UKB_OWNER?.trim() || configured || null,
        agent: AGENT_NAME,
      };
      if (identity.owner === null) {
        try {
          identity.owner = userInfo().username;
        } catch {
          identity.owner = null;
        }
      }
      return identity;
    };

    const boardReader = createBoardReader({
      invoke,
      identity: readIdentity,
      cache: boardCache,
    });

    /** @param {string | null} project */
    const readBoard = (project, timeZone = "UTC", pulseFrom, pulseTo) =>
      boardReader.read(project, timeZone, pulseFrom, pulseTo);

    // Card detail: the panel expands a card in place, and `ukb show` is the only
    // source for a body and its history.
    ctx.effect(() =>
      webServer.register({
        kind: "exact",
        path: "/api/ukb/card",
        resource: async (request) => {
          const id = new URL(request.url).searchParams.get("id") ?? "";
          if (!/^[0-9]+$/u.test(id)) {
            return new Response(JSON.stringify({ error: "invalid card id" }), {
              status: 400,
              headers: { "content-type": "application/json; charset=utf-8" },
            });
          }
          try {
            const { code, output } = await invoke(["show", id], undefined);
            if (code !== 0) {
              return new Response(JSON.stringify({ error: output }), {
                status: 502,
                headers: { "content-type": "application/json; charset=utf-8" },
              });
            }
            return new Response(
              JSON.stringify({ id: Number(id), text: output }),
              {
                headers: {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": "no-store",
                },
              },
            );
          } catch (error) {
            return new Response(
              JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
              {
                status: 500,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
        },
      }),
    );

    ctx.effect(() =>
      webServer.register({
        kind: "exact",
        path: "/api/ukb/board",
        resource: async (request) => {
          try {
            const url = new URL(request.url);
            const project = url.searchParams.get("project");
            const timeZone = url.searchParams.get("tz") || "UTC";
            const body = await readBoard(
              project === null || project === "" ? null : project,
              timeZone,
            );
            return new Response(JSON.stringify(body), {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              },
            });
          } catch (error) {
            return new Response(
              JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
              {
                status: 500,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
        },
      }),
    );

    // The cockpit's slim feed: real-time status + the last 24h pulse, without
    // the card lists `/api/ukb/board` carries. The panel polls this while the
    // cockpit is open, so the payload stays small; both numbers are derived by
    // the CLI from the same board snapshot as `/api/ukb/board`.
    ctx.effect(() =>
      webServer.register({
        kind: "exact",
        path: "/api/ukb/cockpit",
        resource: async (request) => {
          try {
            const url = new URL(request.url);
            const rawProject = url.searchParams.get("project");
            const project =
              rawProject === null || rawProject.trim() === ""
                ? null
                : rawProject.trim().toLowerCase();
            const timeZone = url.searchParams.get("tz")?.trim() || "UTC";
            let pulse;
            try {
              pulse = parseCockpitPulseRange(url.searchParams);
            } catch (error) {
              return new Response(
                JSON.stringify({
                  error: {
                    code: "invalid_input",
                    message:
                      error instanceof Error ? error.message : String(error),
                  },
                }),
                {
                  status: 400,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            const board = await readBoard(
              project,
              timeZone,
              pulse.pulseFrom,
              pulse.pulseTo,
            );
            const body = {
              project,
              generatedAt: new Date().toISOString(),
              live: board.live ?? null,
              last24h: board.last24h ?? null,
              runtimeSeries: board.runtimeSeries ?? null,
            };
            return new Response(JSON.stringify(body), {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              },
            });
          } catch (error) {
            return new Response(
              JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
              {
                status: 500,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
        },
      }),
    );

    // The Full board button: start (or reuse) `ukb web` and answer with the URL
    // the page opens. The server owns the port and the token, so the URL comes
    // from it rather than from a second implementation here.
    //
    // `resource` routes answer GET/HEAD only, and starting a server is not a
    // mutation of the board — one GET both starts it and reads its address.
    ctx.effect(() =>
      webServer.register({
        kind: "exact",
        path: "/api/ukb/web",
        resource: async () => {
          try {
            const body = await ensureWeb();
            return new Response(JSON.stringify(body), {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              },
            });
          } catch (error) {
            return new Response(
              JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
              {
                status: 502,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
        },
      }),
    );
  });
}
