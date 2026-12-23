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
 * A merged frame exposes both the newest `updatedAt` (for display) and the
 * earliest `expiresAt` (for freshness): one slow writer must not extend
 * another writer's snapshot using the newest timestamp.
 * A small clock-skew allowance accepts timestamps up to 60 seconds in the future.
 * Agent timestamps further into the future than that allowance are normalized
 * to the snapshot time on both write and read; valid past timestamps are kept so
 * an old agent state cannot become fresh merely because its writer file is new.
 * Agent `status` is supplied by the writer: `running` is active work; `idle` is
 * online but not currently executing. An idle main agent with a running descendant
 * is counted as orchestrating by Insights, not as idle.
 *
 * Duplicate `(source, agentId)` pairs collapse to one logical agent, so legacy
 * and new writers from the same harness still deduplicate while unrelated
 * harnesses may both use local ids such as `main`. The newest agent-level
 * `updatedAt` wins; ties use the newest snapshot, then lexicographically greater
 * `writerId` so the result is deterministic across filesystems.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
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
  readonly source: string;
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
  /** Reporting harness ids of every valid, fresh snapshot, sorted and unique. */
  readonly sources: readonly string[];
  /** Newest snapshot `updatedAt` (ISO), or null when no snapshot is fresh. */
  readonly updatedAt: string | null;
  /**
   * Earliest expiry among the fresh snapshots (`updatedAt + ttlMs`, ISO), or
   * null when no snapshot is fresh. Callers age the merged frame against this
   * while keeping `updatedAt` for the "last updated" label.
   */
  readonly expiresAt: string | null;
  /** The maximum age this read accepted; callers must age snapshots against it. */
  readonly ttlMs: number;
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
  const digest = createHash("sha256")
    .update(writerId)
    .digest("hex")
    .slice(0, 12);
  const slug = writerId
    .toLowerCase()
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, "")
    .slice(0, 48);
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
  strict = false,
): RuntimeAgentSample | null {
  if (!isRecord(value)) return null;
  if (!nonEmptyString(value.agentId)) return null;
  if (typeof value.cwd !== "string") return null;
  if (value.kind !== "main" && value.kind !== "subagent") return null;
  if (value.status !== "running" && value.status !== "idle") return null;
  if (
    strict &&
    ((value.model !== null && typeof value.model !== "string") ||
      (value.project !== undefined &&
        value.project !== null &&
        typeof value.project !== "string") ||
      (value.parentId !== undefined &&
        value.parentId !== null &&
        typeof value.parentId !== "string"))
  ) {
    return null;
  }
  const snapshotTime = timestamp(snapshotUpdatedAt) ?? 0;
  const agentTime = timestamp(value.updatedAt);
  if (strict && agentTime === null) return null;
  const updatedAt =
    agentTime === null || agentTime > snapshotTime + CLOCK_SKEW_MS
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

function parseSnapshot(
  value: unknown,
  strictAgents = false,
): RuntimeAgentSnapshot | null {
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
    const agent = parseAgent(entry, updatedAt, strictAgents);
    if (strictAgents && !agent) {
      throw new TypeError("invalid runtime agent snapshot agent");
    }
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

function viewOf(agent: RuntimeAgentSample, source: string): RuntimeAgentView {
  return {
    id: agent.agentId,
    source,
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

function isManagedSnapshotName(name: string): boolean {
  // Only filenames produced by this version are safe to auto-remove. Legacy
  // unsuffixed snapshots remain readable, but an unknown JSON document that
  // happens to live in this directory is not ours to delete.
  return /^[a-z0-9][a-z0-9._-]*-[a-f0-9]{12}\.json$/u.test(name);
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Another reader may have cleaned the same expired file first.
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
    // Do not rely on Dirent.isFile(): NFS and some network filesystems report
    // d_type as unknown. Filter by suffix, then let statSync verify the type.
    names = readdirSync(runtimeDir).sort();
  } catch {
    // A missing directory is the normal "no runtime" state.
  }
  const oldestTemporaryFile =
    now.getTime() - Math.max(0, maxAgeMs) - CLOCK_SKEW_MS;
  for (const name of names) {
    if (!/^\..+\.json\.tmp-/u.test(name)) continue;
    const path = join(runtimeDir, name);
    try {
      const stat = statSync(path);
      if (stat.isFile() && stat.mtimeMs < oldestTemporaryFile) {
        removeIfPresent(path);
      }
    } catch {
      // A concurrent writer or reader already removed it.
    }
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(runtimeDir, name);
    let before: ReturnType<typeof statSync>;
    try {
      before = statSync(path);
    } catch {
      continue;
    }
    if (!before.isFile()) continue;
    const parsed = parseSnapshot(readJson(path));
    if (parsed) {
      if (isFresh(parsed.updatedAt, now, maxAgeMs)) {
        snapshots.push(parsed);
      } else if (
        isManagedSnapshotName(name) &&
        now.getTime() - (timestamp(parsed.updatedAt) ?? 0) > maxAgeMs
      ) {
        try {
          const after = statSync(path);
          // Reduce the stat→unlink race by refusing to remove a file whose
          // identity or metadata changed while we were reading it. This is a
          // best-effort guard, not a guarantee against a replacement after the
          // second stat.
          if (
            after.ino === before.ino &&
            after.mtimeMs === before.mtimeMs &&
            after.size === before.size
          ) {
            removeIfPresent(path);
          }
        } catch {
          // A concurrent writer or reader already replaced or removed it.
        }
      }
    }
  }

  const legacy = parseLegacySnapshot(
    readJson(join(dir, RUNTIME_DIR, LEGACY_FILE_NAME)),
  );
  if (legacy && isFresh(legacy.updatedAt, now, maxAgeMs)) {
    snapshots.push(legacy);
  }

  if (snapshots.length === 0) {
    return {
      state: "missing",
      agents: [],
      sources: [],
      updatedAt: null,
      expiresAt: null,
      ttlMs: maxAgeMs,
    };
  }

  const sources = [
    ...new Set(
      snapshots
        .map((snapshot) => snapshot.source.trim())
        .filter((source) => source !== ""),
    ),
  ].sort(compareText);
  let newestSnapshotAt: number | null = null;
  for (const snapshot of snapshots) {
    const at = timestamp(snapshot.updatedAt);
    if (at !== null && (newestSnapshotAt === null || at > newestSnapshotAt)) {
      newestSnapshotAt = at;
    }
  }
  const updatedAt =
    newestSnapshotAt === null ? null : new Date(newestSnapshotAt).toISOString();
  const earliestExpiry = Math.min(
    ...snapshots.map(
      (snapshot) => (timestamp(snapshot.updatedAt) ?? 0) + maxAgeMs,
    ),
  );
  const expiresAt = new Date(earliestExpiry).toISOString();

  const bySourceAndId = new Map<string, Candidate>();
  for (const snapshot of snapshots) {
    for (const agent of snapshot.agents) {
      const candidate: Candidate = {
        view: viewOf(agent, snapshot.source),
        agentUpdatedAt: timestamp(agent.updatedAt) ?? 0,
        snapshotUpdatedAt: timestamp(snapshot.updatedAt) ?? 0,
        source: snapshot.source,
        writerId: snapshot.writerId,
      };
      const key = JSON.stringify([snapshot.source, agent.agentId]);
      const current = bySourceAndId.get(key);
      if (!current || compareCandidates(candidate, current) > 0) {
        bySourceAndId.set(key, candidate);
      }
    }
  }

  const agents = [...bySourceAndId.values()]
    .map((candidate) => candidate.view)
    .sort(
      (left, right) =>
        compareText(left.source, right.source) ||
        compareText(left.id, right.id),
    );
  return {
    state: agents.length === 0 ? "empty" : "ok",
    agents,
    sources,
    updatedAt,
    expiresAt,
    ttlMs: maxAgeMs,
  };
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
  const normalized = parseSnapshot(snapshot, true);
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
