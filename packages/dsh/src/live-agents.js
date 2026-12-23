/**
 * live-agents.js — who is actually running in DSH right now, and which model a
 * write should be attributed to.
 *
 * Pure and host-free so it can be unit-tested without a DSH runtime. The Host
 * half (`../index.js`) polls `ctx.agents.list()` every couple of seconds and
 * writes the running subset to `<board>/.ukb/live-agents.json`; the CLI reads
 * that snapshot when it builds the `live` block of `kb board --pulse`.
 *
 * Every live DSH agent is reported — main sessions and subagents, running or
 * idle, no matter who started them. The dashboard counts running agents in the
 * hero number and idle agents in the caption. The snapshot is a DSH-only
 * capability: outside DSH there is no agent runtime to read, so the cockpit
 * falls back to board-derived counts.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ACTIONS } from "./args.js";

/** How often the Host refreshes the snapshot while a DSH session is loaded. */
export const LIVE_AGENTS_INTERVAL_MS = 2_000;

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
 * Atomically replace `<dir>/.ukb/live-agents.json` with the live agents.
 *
 * A reader never sees a half-written file: the JSON lands in a sibling temp
 * file and is renamed over the target. Returns the snapshot's path.
 *
 * @param {string} dir Board directory (the CLI's `--dir` / `UKB_DIR` / home).
 * @param {readonly LiveAgentSample[]} agents
 * @param {Date} [now]
 * @returns {string}
 */
export function writeLiveAgentsSnapshot(dir, agents, now = new Date()) {
  const ukbDir = join(dir, ".ukb");
  const target = join(ukbDir, "live-agents.json");
  const temp = join(
    ukbDir,
    `.live-agents.json.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  mkdirSync(ukbDir, { recursive: true });
  const body = `${JSON.stringify(
    { updatedAt: now.toISOString(), agents },
    null,
    2,
  )}\n`;
  try {
    writeFileSync(temp, body, "utf8");
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file may never have been created; the original error wins.
    }
    throw error;
  }
  return target;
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
