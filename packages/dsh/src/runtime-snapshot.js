/**
 * Zero-dependency mirror of the Harness-neutral runtime writer in
 * `packages/telemetry/src/index.ts`.
 *
 * The DSH bundle is installed on its own and can be loaded outside this
 * monorepo, where the telemetry workspace package is not resolvable. The Host
 * therefore cannot rely on importing it at runtime. This module keeps the exact
 * same file naming, schema, normalization and atomic replacement, and
 * `live-agents.test.js` pins its output byte-for-byte against the shared
 * writer. Visibility (the 60-second TTL) belongs solely to the shared readers.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const RUNTIME_SNAPSHOT_SCHEMA_VERSION = 1;
const CLOCK_SKEW_MS = 60_000;

/** @param {unknown} value */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is string} */
function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** @param {unknown} value @returns {string | null} */
function nullableString(value) {
  return typeof value === "string" ? value : null;
}

/** @param {unknown} value @returns {number | null} */
function timestamp(value) {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** @param {string} writerId */
function safeWriterStem(writerId) {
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

/**
 * Deterministic path for a writer's independent snapshot file. Mirrors the
 * shared `runtimeSnapshotPath` so both implementations agree on every writer.
 *
 * @param {string} dir
 * @param {string} writerId
 * @returns {string}
 */
export function runtimeSnapshotPath(dir, writerId) {
  if (!nonEmptyString(writerId)) {
    throw new TypeError("writerId must be a non-empty string");
  }
  return join(
    dir,
    ".ukb",
    "runtime-agents",
    `${safeWriterStem(writerId)}.json`,
  );
}

/**
 * Strictly normalize one agent exactly like the shared writer. Returns null
 * when the record would be rejected by the telemetry reader/writer.
 *
 * @param {unknown} value
 * @param {string} snapshotUpdatedAt
 */
function normalizeAgent(value, snapshotUpdatedAt) {
  if (!isRecord(value)) return null;
  if (!nonEmptyString(value.agentId)) return null;
  if (typeof value.cwd !== "string") return null;
  if (value.kind !== "main" && value.kind !== "subagent") return null;
  if (value.status !== "running" && value.status !== "idle") return null;
  if (value.model !== null && typeof value.model !== "string") return null;
  if (
    value.project !== undefined &&
    value.project !== null &&
    typeof value.project !== "string"
  ) {
    return null;
  }
  if (
    value.parentId !== undefined &&
    value.parentId !== null &&
    typeof value.parentId !== "string"
  ) {
    return null;
  }
  const snapshotTime = timestamp(snapshotUpdatedAt) ?? 0;
  const agentTime = timestamp(value.updatedAt);
  if (agentTime === null) return null;
  const updatedAt =
    agentTime > snapshotTime + CLOCK_SKEW_MS
      ? snapshotUpdatedAt
      : /** @type {string} */ (value.updatedAt);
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

/**
 * Normalize and validate a snapshot exactly as `writeRuntimeAgentSnapshot`
 * does before it touches the filesystem.
 *
 * @param {unknown} value
 */
function normalizeSnapshot(value) {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== RUNTIME_SNAPSHOT_SCHEMA_VERSION) return null;
  if (!nonEmptyString(value.source) || !nonEmptyString(value.writerId)) {
    return null;
  }
  if (timestamp(value.updatedAt) === null || !Array.isArray(value.agents)) {
    return null;
  }
  const updatedAt = /** @type {string} */ (value.updatedAt);
  const agents = [];
  for (const entry of value.agents) {
    const agent = normalizeAgent(entry, updatedAt);
    if (!agent) throw new TypeError("invalid runtime agent snapshot agent");
    agents.push(agent);
  }
  return {
    schemaVersion: RUNTIME_SNAPSHOT_SCHEMA_VERSION,
    source: value.source,
    writerId: value.writerId,
    updatedAt,
    agents,
  };
}

/**
 * Atomically replace one writer's snapshot. The temporary file is unique to
 * the process and attempt, then renamed over the target so readers see either
 * the old complete document or the new complete document.
 *
 * @param {string} dir
 * @param {any} snapshot
 * @returns {string}
 */
export function writeRuntimeAgentSnapshot(dir, snapshot) {
  const normalized = normalizeSnapshot(snapshot);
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
