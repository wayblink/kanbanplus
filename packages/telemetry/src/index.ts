/**
 * Harness-neutral runtime agent snapshots.
 *
 * Each writer owns one file under `<dir>/.ukb/runtime-agents/`. Writers never
 * read-modify-write a shared document: they atomically replace their own file,
 * so one harness cannot erase another harness's agents. Readers merge every
 * fresh, valid file and ignore expired or corrupt files independently.
 *
 * `missing` means no valid snapshot existed. `empty` means at least one valid
 * writer explicitly reported zero agents. Callers must preserve that difference:
 * an empty runtime snapshot is still runtime telemetry, while a missing snapshot
 * falls back to board-derived counts.
 *
 * TTL is measured from the writer snapshot's `updatedAt` (default 60 seconds).
 * A small clock-skew allowance accepts timestamps up to 60 seconds in the future.
 * Agent `status` is supplied by the writer: `running` is active work; `idle` is
 * online but not currently executing. An idle main agent with a running descendant
 * is counted as orchestrating by Insights, not as idle.
 *
 * Duplicate `agentId`s collapse to one logical agent. The newest agent-level
 * `updatedAt` wins; ties use the newest snapshot, then lexicographically greater
 * `source` and `writerId` so the result is deterministic across filesystems.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export const RUNTIME_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const RUNTIME_AGENTS_TTL_MS = 60_000;
const CLOCK_SKEW_MS = 60_000;
const RUNTIME_DIR = ".ukb";
const RUNTIME_FILES_DIR = "runtime-agents";
const LEGACY_FILE_NAME = "live-agents.json";

export type RuntimeAgentKind = "main" | "subagent";
export type RuntimeAgentStatus = "running" | "idle";

/** One agent as reported by a harness writer. */
export interface RuntimeAgentSample {
  readonly agentId: string;
  readonly model: string | null;
  readonly cwd: string;
  readonly project?: string | null | undefined;
  readonly kind: RuntimeAgentKind;
  readonly status: RuntimeAgentStatus;
  readonly updatedAt: string;
  readonly parentId?: string | null | undefined;
}

/** The versioned document owned by exactly one writer. */
export interface RuntimeAgentSnapshot {
  readonly schemaVersion: typeof RUNTIME_SNAPSHOT_SCHEMA_VERSION;
  /** Neutral harness identifier, for example `dsh`, `pi`, `claude-code`, `codex`. */
  readonly source: string;
  /** Stable writer identity; also determines the independent filename. */
  readonly writerId: string;
  readonly updatedAt: string;
  readonly agents: readonly RuntimeAgentSample[];
}

/** Structured shape consumed by core Insights. */
export interface RuntimeAgentView {
  readonly id: string;
  readonly model: string | null;
  readonly cwd: string | null;
  readonly project: string | null;
  readonly kind: RuntimeAgentKind;
  readonly status: RuntimeAgentStatus;
  readonly parentId: string | null;
}

export interface RuntimeAgentsSnapshotResult {
  /** `missing` = no valid snapshot; `empty` = valid writer(s), zero agents. */
  readonly state: "missing" | "empty" | "ok";
  readonly agents: readonly RuntimeAgentView[];
}

interface Candidate {
  readonly view: RuntimeAgentView;
  readonly agentUpdatedAt: number;
  readonly snapshotUpdatedAt: number;
  readonly source: string;
  readonly writerId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeWriterStem(writerId: string): string {
  if (
    /^[A-Za-z0-9._-]{1,80}$/u.test(writerId) &&
    writerId !== "." &&
    writerId !== ".."
  ) {
    return writerId;
  }
  const slug = writerId
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  const digest = createHash("sha256")
    .update(writerId)
    .digest("hex")
    .slice(0, 12);
  return `${slug || "writer"}-${digest}`;
}

/** Deterministic path for a writer's independent snapshot file. */
export function runtimeSnapshotPath(dir: string, writerId: string): string {
  if (!nonEmptyString(writerId)) {
    throw new TypeError("writerId must be a non-empty string");
  }
  return join(
    dir,
    RUNTIME_DIR,
    RUNTIME_FILES_DIR,
    `${safeWriterStem(writerId)}.json`,
  );
}

function parseAgent(
  value: unknown,
  snapshotUpdatedAt: string,
): RuntimeAgentSample | null {
  if (!isRecord(value)) return null;
  if (!nonEmptyString(value.agentId)) return null;
  if (typeof value.cwd !== "string") return null;
  if (value.kind !== "main" && value.kind !== "subagent") return null;
  if (value.status !== "running" && value.status !== "idle") return null;
  const updatedAt =
    timestamp(value.updatedAt) === null
      ? snapshotUpdatedAt
      : (value.updatedAt as string);
  return {
    agentId: value.agentId,
    model: nullableString(value.model),
    cwd: value.cwd,
    ...(value.project === undefined
      ? {}
      : { project: nullableString(value.project) }),
    kind: value.kind,
    status: value.status,
    updatedAt,
    ...(value.parentId === undefined
      ? {}
      : { parentId: nullableString(value.parentId) }),
  };
}

function parseSnapshot(value: unknown): RuntimeAgentSnapshot | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== RUNTIME_SNAPSHOT_SCHEMA_VERSION) return null;
  if (!nonEmptyString(value.source) || !nonEmptyString(value.writerId)) {
    return null;
  }
  if (timestamp(value.updatedAt) === null || !Array.isArray(value.agents)) {
    return null;
  }
  const updatedAt = value.updatedAt as string;
  const agents: RuntimeAgentSample[] = [];
  for (const entry of value.agents) {
    const agent = parseAgent(entry, updatedAt);
    if (agent) agents.push(agent);
  }
  return {
    schemaVersion: RUNTIME_SNAPSHOT_SCHEMA_VERSION,
    source: value.source,
    writerId: value.writerId,
    updatedAt,
    agents,
  };
}

function parseLegacySnapshot(value: unknown): RuntimeAgentSnapshot | null {
  if (!isRecord(value)) return null;
  if (timestamp(value.updatedAt) === null || !Array.isArray(value.agents)) {
    return null;
  }
  const updatedAt = value.updatedAt as string;
  const agents: RuntimeAgentSample[] = [];
  for (const entry of value.agents) {
    if (!isRecord(entry) || !nonEmptyString(entry.id)) continue;
    agents.push({
      agentId: entry.id,
      model: nullableString(entry.model),
      cwd: typeof entry.cwd === "string" ? entry.cwd : "",
      project: nullableString(entry.project),
      kind: entry.kind === "subagent" ? "subagent" : "main",
      status: entry.status === "idle" ? "idle" : "running",
      updatedAt,
      parentId: nullableString(entry.parentId),
    });
  }
  return {
    schemaVersion: RUNTIME_SNAPSHOT_SCHEMA_VERSION,
    source: "dsh",
    writerId: "legacy",
    updatedAt,
    agents,
  };
}

function isFresh(updatedAt: string, now: Date, maxAgeMs: number): boolean {
  const updated = timestamp(updatedAt);
  if (updated === null || !Number.isFinite(now.getTime())) return false;
  const age = now.getTime() - updated;
  return age <= maxAgeMs && age >= -CLOCK_SKEW_MS;
}

function viewOf(agent: RuntimeAgentSample): RuntimeAgentView {
  return {
    id: agent.agentId,
    model: agent.model,
    cwd: agent.cwd,
    project: agent.project ?? null,
    kind: agent.kind,
    status: agent.status,
    parentId: agent.parentId ?? null,
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Positive means `left` should replace `right`. */
function compareCandidates(left: Candidate, right: Candidate): number {
  return (
    left.agentUpdatedAt - right.agentUpdatedAt ||
    left.snapshotUpdatedAt - right.snapshotUpdatedAt ||
    compareText(left.source, right.source) ||
    compareText(left.writerId, right.writerId)
  );
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * Merge every fresh writer snapshot, plus the legacy single-file snapshot while
 * older harness versions are still deploying. Corrupt and expired files are
 * ignored independently and never hide another writer.
 */
export function readRuntimeAgentsSnapshot(
  dir: string,
  now: Date = new Date(),
  maxAgeMs: number = RUNTIME_AGENTS_TTL_MS,
): RuntimeAgentsSnapshotResult {
  const snapshots: RuntimeAgentSnapshot[] = [];
  const runtimeDir = join(dir, RUNTIME_DIR, RUNTIME_FILES_DIR);
  let names: string[] = [];
  try {
    names = readdirSync(runtimeDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    // A missing directory is the normal "no runtime" state.
  }
  for (const name of names) {
    const parsed = parseSnapshot(readJson(join(runtimeDir, name)));
    if (parsed && isFresh(parsed.updatedAt, now, maxAgeMs)) {
      snapshots.push(parsed);
    }
  }

  const legacy = parseLegacySnapshot(
    readJson(join(dir, RUNTIME_DIR, LEGACY_FILE_NAME)),
  );
  if (legacy && isFresh(legacy.updatedAt, now, maxAgeMs)) {
    snapshots.push(legacy);
  }

  if (snapshots.length === 0) return { state: "missing", agents: [] };

  const byId = new Map<string, Candidate>();
  for (const snapshot of snapshots) {
    for (const agent of snapshot.agents) {
      const candidate: Candidate = {
        view: viewOf(agent),
        agentUpdatedAt: timestamp(agent.updatedAt) ?? 0,
        snapshotUpdatedAt: timestamp(snapshot.updatedAt) ?? 0,
        source: snapshot.source,
        writerId: snapshot.writerId,
      };
      const current = byId.get(agent.agentId);
      if (!current || compareCandidates(candidate, current) > 0) {
        byId.set(agent.agentId, candidate);
      }
    }
  }

  const agents = [...byId.values()]
    .map((candidate) => candidate.view)
    .sort((left, right) => compareText(left.id, right.id));
  return { state: agents.length === 0 ? "empty" : "ok", agents };
}

/**
 * Atomically replace one writer's snapshot. The temporary file is unique to the
 * process and attempt, then renamed over the target so readers see either the
 * old complete document or the new complete document.
 */
export function writeRuntimeAgentSnapshot(
  dir: string,
  snapshot: RuntimeAgentSnapshot,
): string {
  const normalized = parseSnapshot(snapshot);
  if (!normalized) {
    throw new TypeError("invalid runtime agent snapshot");
  }
  const target = runtimeSnapshotPath(dir, normalized.writerId);
  const temp = join(
    dirname(target),
    `.${basename(target)}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file may never have been created; preserve the first error.
    }
    throw error;
  }
  return target;
}
