/**
 * live-agents.js — who is actually running in DSH right now, and which model a
 * write should be attributed to.
 *
 * Pure and host-free so it can be unit-tested without a DSH runtime. The Host
 * half (`../index.js`) polls `ctx.agents.list()` every couple of seconds and
 * atomically replaces this Host instance's own writer snapshot under
 * `<board>/.ukb/runtime-agents/<writer>.json`. The shared telemetry reader
 * merges every fresh writer and owns the 60-second TTL, so multiple DSH Hosts
 * and other harnesses never overwrite one another.
 *
 * Every live DSH agent is reported — main sessions and subagents, running or
 * idle, no matter who started them. The dashboard counts running agents in the
 * hero number and idle agents in the caption. DSH can see its agent runtime
 * directly; its snapshot uses the same neutral protocol as Pi, Claude Code and
 * Codex.
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { ACTIONS } from "./args.js";
import {
  RUNTIME_SNAPSHOT_SCHEMA_VERSION,
  writeRuntimeAgentSnapshot,
} from "./runtime-snapshot.js";

/**
 * How often the Host refreshes its writer while a DSH session is loaded. This
 * must stay well under the shared reader's 60-second TTL so an active Host
 * never ages out between refreshes.
 */
export const LIVE_AGENTS_INTERVAL_MS = 2_000;
/** Neutral harness identifier in every runtime snapshot this package writes. */
export const DSH_RUNTIME_SOURCE = "dsh";

/**
 * Verbs that never change the board. A write is every tool action outside this
 * set (and `web` / `help`, which are slash-command verbs, not tool actions).
 */
const READ_ONLY_ACTIONS = new Set([
  "mine",
  "list",
  "board",
  "show",
  "web",
  "help",
]);

/** Tool actions that mutate the board and may carry `--model`. */
const WRITE_ACTIONS = new Set(
  ACTIONS.filter((action) => !READ_ONLY_ACTIONS.has(action)),
);

/**
 * @typedef {object} LiveAgentSample
 * @property {string} id
 * @property {string | null} parentId
 * @property {string | null} model
 * @property {string | null} cwd
 * @property {"main" | "subagent"} kind
 * @property {"running" | "idle"} status
 */

/**
 * `provider/model`, without doubling the slash when the provider already ends
 * with one. Returns null unless both halves are non-empty strings.
 *
 * @param {unknown} provider
 * @param {unknown} model
 * @returns {string | null}
 */
function formatModel(provider, model) {
  if (typeof provider !== "string" || typeof model !== "string") return null;
  const p = provider.trim();
  const m = model.trim();
  if (p === "" || m === "") return null;
  return p.endsWith("/") ? `${p}${m}` : `${p}/${m}`;
}

/**
 * The model an agent is running, in `provider/model` form.
 *
 * `agent.model.current()` is the live truth; a session that has not resolved a
 * model yet still carries its configured `agent.options.model`. Anything
 * malformed or throwing degrades to null instead of breaking the poll.
 *
 * @param {any} agent
 * @returns {string | null}
 */
function agentModel(agent) {
  if (agent === null || typeof agent !== "object") return null;
  let current;
  try {
    current = agent.model?.current?.();
  } catch {
    current = undefined;
  }
  if (current !== null && typeof current === "object") {
    const formatted = formatModel(current.provider, current.model);
    if (formatted !== null) return formatted;
  }
  const fallback = agent.options?.model;
  if (typeof fallback === "string" && fallback.trim() !== "") {
    return fallback.trim();
  }
  return null;
}

/**
 * @param {unknown} agent
 * @returns {string}
 */
function agentId(agent) {
  if (agent === null || typeof agent !== "object") return "";
  const rec = /** @type {any} */ (agent);
  if (typeof rec.id === "string" && rec.id !== "") return rec.id;
  const headerId = rec.session?.header?.id;
  return typeof headerId === "string" ? headerId : "";
}

/**
 * One DSH agent → the sample the CLI's snapshot understands. Tolerates fake or
 * partially initialised agents: every field falls back independently.
 *
 * @param {any} agent
 * @returns {LiveAgentSample}
 */
export function agentSample(agent) {
  const rec = agent !== null && typeof agent === "object" ? agent : {};
  const header =
    rec.session !== null &&
    typeof rec.session === "object" &&
    rec.session.header !== null &&
    typeof rec.session.header === "object"
      ? rec.session.header
      : {};
  return {
    id: agentId(rec),
    parentId:
      typeof header.parentSession === "string" && header.parentSession !== ""
        ? header.parentSession
        : null,
    model: agentModel(rec),
    cwd: typeof header.cwd === "string" ? header.cwd : null,
    kind: header.origin === "subagent" ? "subagent" : "main",
    status: rec.status === "running" ? "running" : "idle",
  };
}

/**
 * All live agents (main sessions and subagents alike), sorted by id so the
 * snapshot is deterministic between polls.
 *
 * @param {Iterable<any> | null | undefined} agents
 * @returns {LiveAgentSample[]}
 */
export function collectLiveAgents(agents) {
  if (agents === null || agents === undefined) return [];
  /** @type {LiveAgentSample[]} */
  const out = [];
  for (const agent of agents) {
    out.push(agentSample(agent));
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * One DSH sample → the harness-neutral `RuntimeAgentSample` the telemetry
 * reader consumes. `cwd` is required to be a string there, and `parentId`
 * keeps the orchestrating relationship for subagents; `updatedAt` is the
 * snapshot's heartbeat time.
 *
 * @param {LiveAgentSample} sample
 * @param {string} updatedAt
 * @returns {object}
 */
export function toRuntimeAgentSample(sample, updatedAt) {
  return {
    agentId: sample.id,
    model: sample.model,
    cwd: typeof sample.cwd === "string" ? sample.cwd : "",
    kind: sample.kind,
    status: sample.status,
    updatedAt,
    parentId: sample.parentId,
  };
}

/**
 * All identifiable live agents in neutral form, sorted deterministically by
 * agentId. Agents with no id yet (a partially initialised Host record) are
 * skipped: the shared writer rejects an empty `agentId` and one unidentified
 * record must not poison the whole snapshot.
 *
 * @param {Iterable<any> | null | undefined} agents
 * @param {string} updatedAt
 * @returns {Array<object>}
 */
export function collectRuntimeAgentSamples(agents, updatedAt) {
  return collectLiveAgents(agents)
    .filter((sample) => sample.id !== "")
    .map((sample) => toRuntimeAgentSample(sample, updatedAt));
}

/**
 * Build the versioned document owned by exactly one DSH writer.
 *
 * @param {string} writerId
 * @param {Iterable<any> | null | undefined} agents
 * @param {Date} [now]
 * @returns {object}
 */
export function runtimeAgentsSnapshot(writerId, agents, now = new Date()) {
  const updatedAt = now.toISOString();
  return {
    schemaVersion: RUNTIME_SNAPSHOT_SCHEMA_VERSION,
    source: DSH_RUNTIME_SOURCE,
    writerId,
    updatedAt,
    agents: collectRuntimeAgentSamples(agents, updatedAt),
  };
}

/**
 * A unique, stable-per-instance writer id. The pid makes it easier to correlate
 * a snapshot with a process; the random instance id keeps two DSH Hosts in the
 * same process (or re-created after an HMR reload) from sharing a file.
 *
 * @param {number} [pid]
 * @returns {string}
 */
export function createRuntimeWriterId(pid = process.pid) {
  return `dsh:${pid}:${randomUUID()}`;
}

/**
 * Create the per-Host runtime snapshot reporter.
 *
 * The reporter never throws to its caller: a missing Host API, a failing
 * `list()`, or an unwritable snapshot directory is contained and reported once
 * per failure streak. A successful heartbeat resets that latch. On dispose it
 * stops its timer and writes an empty snapshot for its OWN writer — the same
 * clear semantics as Pi's heartbeat and the CLI's `ukb heartbeat --clear` —
 * leaving every other writer file untouched.
 *
 * @param {{
 *   dir?: string | (() => string),
 *   agents?: { list?: () => Iterable<any> } | null,
 *   now?: () => Date,
 *   pid?: number,
 *   writerId?: string,
 *   intervalMs?: number,
 *   logger?: { warn?: (message: string) => void } | null,
 *   write?: (dir: string, snapshot: object) => unknown,
 *   setInterval?: typeof setInterval,
 *   clearInterval?: typeof clearInterval,
 * }} [options]
 */
export function createDshRuntimeReporter(options = {}) {
  const configuredDir = options.dir;
  const dirOf =
    typeof configuredDir === "function"
      ? configuredDir
      : () => configuredDir || process.env.UKB_DIR?.trim() || homedir();
  const now = options.now ?? (() => new Date());
  const intervalMs = options.intervalMs ?? LIVE_AGENTS_INTERVAL_MS;
  const write = options.write ?? writeRuntimeAgentSnapshot;
  const schedule = options.setInterval ?? setInterval;
  const unschedule = options.clearInterval ?? clearInterval;
  const logger = options.logger;
  const writerId = options.writerId ?? createRuntimeWriterId(options.pid);
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  let hasPublished = false;
  let disposed = false;
  let warned = false;
  let inFlightWrite = false;
  let cleared = false;

  /** @param {unknown} error */
  const warn = (error) => {
    if (warned) return;
    warned = true;
    try {
      logger?.warn?.(
        `[ukb] runtime agent snapshot reporter failed (${
          error instanceof Error ? error.message : String(error)
        }); the board will fall back to board-derived counts.`,
      );
    } catch {
      // Diagnostics are best-effort; telemetry must never break the plugin.
    }
  };

  const hasListApi = () => {
    try {
      const service = options.agents;
      return (
        service !== null &&
        service !== undefined &&
        typeof service.list === "function"
      );
    } catch {
      return false;
    }
  };

  /**
   * Write this writer's empty snapshot once, after a non-empty snapshot may
   * already be on disk. The latch makes repeated dispose() calls and late
   * polls harmless.
   */
  const clearOwnSnapshot = () => {
    if (cleared) return;
    cleared = true;
    try {
      // Empty agents is the shared "writer cleared" protocol; never delete or
      // rewrite another harness's or another DSH instance's writer.
      write(dirOf(), runtimeAgentsSnapshot(writerId, [], now()));
    } catch (error) {
      warn(error);
    }
  };

  /**
   * Poll once and replace this writer's snapshot. Returns whether a snapshot
   * was written. Missing Host API is silently skipped (there is nothing to
   * report); real list/write failures are contained and warned once.
   */
  const report = () => {
    if (disposed) return false;
    let writeStarted = false;
    try {
      const service = options.agents;
      if (
        service === null ||
        service === undefined ||
        typeof service.list !== "function"
      ) {
        return false;
      }
      const snapshot = runtimeAgentsSnapshot(writerId, service.list(), now());
      // service.list() and now() are host callbacks: they may synchronously
      // unload the plugin (dispose()). Never publish a sample collected across
      // that boundary, and never mark a disposed writer as published.
      if (disposed) return false;
      inFlightWrite = true;
      writeStarted = true;
      try {
        write(dirOf(), snapshot);
      } finally {
        inFlightWrite = false;
      }
      if (disposed) {
        // dispose() re-entered inside write(): it could not clear while this
        // write owned the file, and the write may just have put non-empty
        // agents on disk. Clear now that the write has returned.
        clearOwnSnapshot();
        return false;
      }
      hasPublished = true;
      warned = false;
      return true;
    } catch (error) {
      // A write that threw after re-entering dispose() may still have reached
      // disk; its report() must not leave non-empty agents behind either.
      warn(error);
      if (disposed && writeStarted) clearOwnSnapshot();
      return false;
    }
  };

  const start = () => {
    if (disposed || timer !== null) return;
    // An older / partial Host without list(): stay absent instead of claiming
    // an empty runtime, so readers can still fall back to board-derived counts.
    if (!hasListApi()) return;
    report();
    if (disposed || timer !== null) return;
    timer = schedule(report, intervalMs);
    // A host-provided scheduler may synchronously unload the plugin while
    // scheduling; never leave that just-created timer behind.
    if (disposed) {
      unschedule(timer);
      timer = null;
      return;
    }
    timer?.unref?.();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      unschedule(timer);
      timer = null;
    }
    // A write in flight owns the file until it returns; report() clears the
    // writer as soon as that write settles.
    if (inFlightWrite) return;
    if (!hasPublished) return;
    clearOwnSnapshot();
  };

  return { writerId, start, report, dispose };
}

/**
 * `--model <provider/model>` for a write made by the currently executing agent,
 * or nothing.
 *
 * Reads never carry it (nothing to attribute), a slash command without an
 * initiator has no one to attribute to, and a model-less write stays as it was.
 * `ctx.agents.currentInitiator()` is called defensively: it is host API, not a
 * contract this plugin controls.
 *
 * @param {any} ctxLike Object with an optional `agents.currentInitiator()`.
 * @param {readonly string[]} argv The CLI argv, verb first.
 * @returns {string[]}
 */
export function modelArgsFor(ctxLike, argv) {
  const command = Array.isArray(argv) ? argv[0] : undefined;
  if (typeof command !== "string" || !WRITE_ACTIONS.has(command)) return [];
  let initiator;
  try {
    initiator = ctxLike?.agents?.currentInitiator?.();
  } catch {
    initiator = undefined;
  }
  const model = agentModel(initiator);
  return model === null ? [] : ["--model", model];
}
