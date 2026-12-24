import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  RUNTIME_AGENT_SAMPLE_INTERVAL_MS,
  parseStrictIsoTimestamp,
  summarizeRunningAgentsByProject,
  type Card,
  type RuntimeAgentCountSample,
} from "@wayblink/kanbanplus-core";
import { readRuntimeAgentsSnapshot } from "@wayblink/kanbanplus-telemetry";

/**
 * Running-agent history is a small, append-only sample log beside the live
 * snapshots. The live snapshots are overwritten in place and expire after 60s;
 * this file is what makes a line over time possible at all.
 *
 * Samples are appended to UTC-day shards under `.ukb/runtime-history/`. A
 * shard is only appended to while its day is active, and retention deletes
 * whole expired day files. No process ever rewrites a shard another writer may
 * be appending to, so a pruner cannot drop a concurrent sample and no lock (or
 * stale-lock takeover) is needed. The old single-file log is still read for
 * continuity, but never written or rewritten again.
 */
const HISTORY_FILE_NAME = "runtime-history.jsonl";
const HISTORY_DIR_NAME = "runtime-history";
const DAY_MS = 24 * 60 * 60 * 1000;
const SHARD_NAME = /^\d{4}-\d{2}-\d{2}\.jsonl$/u;

/** Older samples are irrelevant to a month-scale chart; bound the file there. */
export const RUNTIME_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Rewriting the log on every sample would be wasteful; once a minute is enough. */
const PRUNE_INTERVAL_MS = 60_000;

/** Legacy single-file log. Read-only compatibility for older boards. */
export function runtimeHistoryPath(dir: string): string {
  return join(dir, ".ukb", HISTORY_FILE_NAME);
}

/** Directory holding the UTC-day append-only shards. */
export function runtimeHistoryDir(dir: string): string {
  return join(dir, ".ukb", HISTORY_DIR_NAME);
}

/**
 * Lock path used by versions that rewrote the single legacy file. Current
 * writers never take it; the export remains for callers that clean it up.
 */
export function runtimeHistoryLockPath(dir: string): string {
  return `${runtimeHistoryPath(dir)}.lock`;
}

/** The shard a sample with this timestamp is appended to. */
export function runtimeHistoryShardPath(dir: string, ts: string): string {
  const time = parseStrictIsoTimestamp(ts);
  if (time === null) throw new TypeError("runtime history ts must be ISO-8601");
  return join(runtimeHistoryDir(dir), `${dayKey(time)}.jsonl`);
}

function dayKey(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

interface HistoryCacheEntry {
  readonly stamp: string;
  readonly samples: readonly RuntimeAgentCountSample[];
}

/** Keyed by absolute path; stat() invalidates without a second writer hook. */
const historyCache = new Map<string, HistoryCacheEntry>();

function stampOf(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  } catch {
    return null;
  }
}

function validRunning(value: unknown): Record<string, number> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  // Object.fromEntries creates own data properties, so a project literally
  // named `__proto__` or `constructor` stays ordinary data.
  const entries: Array<[string, number]> = [];
  for (const [project, count] of Object.entries(value)) {
    if (project.length === 0) return null;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      return null;
    }
    entries.push([project, count]);
  }
  return Object.fromEntries(entries);
}

/** Parse one log line; corrupt or partially written lines are simply skipped. */
function parseHistoryLine(line: string): RuntimeAgentCountSample | null {
  if (line.trim() === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1) return null;
  const time = parseStrictIsoTimestamp(record.ts);
  if (time === null) return null;
  if (record.missing === true) {
    // An explicit gap: the sampler had no valid live snapshot at this time.
    return {
      ts: new Date(time).toISOString(),
      running: {},
      missing: true,
      ...(record.source === "sampled" ? { source: "sampled" as const } : {}),
      ...(validRunning(record.dshRunning) !== null
        ? { dshRunning: validRunning(record.dshRunning)! }
        : {}),
    };
  }
  if (record.missing !== undefined && record.missing !== false) return null;
  const running = validRunning(record.running);
  if (running === null) return null;
  return {
    ts: new Date(time).toISOString(),
    running,
    ...(record.source === "sampled" ? { source: "sampled" as const } : {}),
    ...(validRunning(record.dshRunning) !== null
      ? { dshRunning: validRunning(record.dshRunning)! }
      : {}),
  };
}

function parseHistoryText(text: string): RuntimeAgentCountSample[] {
  const byTime = new Map<number, RuntimeAgentCountSample>();
  for (const line of text.split("\n")) {
    const sample = parseHistoryLine(line);
    if (sample !== null) {
      byTime.set(parseStrictIsoTimestamp(sample.ts)!, sample);
    }
  }
  return [...byTime.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, sample]) => sample);
}

/** Parsed records for one file, cached until its stat stamp changes. */
function readParsedHistoryFile(
  path: string,
): readonly RuntimeAgentCountSample[] {
  const stamp = stampOf(path);
  if (stamp === null) {
    historyCache.delete(path);
    return [];
  }
  const cached = historyCache.get(path);
  if (cached !== undefined && cached.stamp === stamp) return cached.samples;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    historyCache.delete(path);
    return [];
  }
  const samples = parseHistoryText(text);
  historyCache.set(path, { stamp, samples });
  return samples;
}

function listHistoryShardPaths(dir: string): string[] {
  const shardDir = runtimeHistoryDir(dir);
  let names: string[];
  try {
    names = readdirSync(shardDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => SHARD_NAME.test(name))
    .sort()
    .map((name) => join(shardDir, name));
}

/** Every valid record, including explicit gaps and expired rows. */
function readAllRuntimeHistory(
  dir: string,
): readonly RuntimeAgentCountSample[] {
  const byTime = new Map<number, RuntimeAgentCountSample>();
  // The legacy file first, then shards oldest to newest: when two files carry
  // the same timestamp the newer shard wins, just as the later line did.
  const shardPaths = listHistoryShardPaths(dir);
  // A different process may prune a whole day shard. Drop cache entries for
  // shards this enumeration no longer sees so a long-lived server does not
  // retain parsed samples for files that are gone.
  const shardDir = runtimeHistoryDir(dir);
  const present = new Set(shardPaths);
  for (const path of historyCache.keys()) {
    if (dirname(path) === shardDir && !present.has(path)) {
      historyCache.delete(path);
    }
  }
  const files = [runtimeHistoryPath(dir), ...shardPaths];
  for (const path of files) {
    for (const sample of readParsedHistoryFile(path)) {
      byTime.set(parseStrictIsoTimestamp(sample.ts)!, sample);
    }
  }
  return [...byTime.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, sample]) => sample);
}

/**
 * Read every valid record inside the retention window. Malformed lines, wrong
 * versions and impossible counts are ignored, so a crash halfway through an
 * append cannot poison the whole chart. Duplicate timestamps keep the later
 * line; order is oldest first. Filtering here keeps a long-range API query from
 * exposing samples that the periodic pruner has not physically removed yet.
 */
export function readRuntimeHistory(
  dir: string,
  now: Date = new Date(),
): readonly RuntimeAgentCountSample[] {
  const cutoff = now.getTime() - RUNTIME_HISTORY_RETENTION_MS;
  return readAllRuntimeHistory(dir).filter(
    (sample) => parseStrictIsoTimestamp(sample.ts)! >= cutoff,
  );
}

function historyLine(sample: RuntimeAgentCountSample): string {
  return JSON.stringify({
    schemaVersion: 1,
    ts: sample.ts,
    ...(sample.missing === true
      ? { missing: true }
      : { running: sample.running }),
    ...(sample.source === "sampled" ? { source: "sampled" } : {}),
    ...(sample.dshRunning === undefined
      ? {}
      : { dshRunning: sample.dshRunning }),
  });
}

/**
 * Append one record to its UTC-day shard. The schema version is explicit so a
 * future format can be rejected rather than misread by an older reader.
 *
 * Every append starts with a newline in the same write. Even if a concurrent
 * writer leaves a partial record without its trailing newline, the next valid
 * record can never be glued to that fragment and skipped by the line reader.
 */
function appendRuntimeHistoryRecord(
  dir: string,
  record: RuntimeAgentCountSample,
): void {
  const path = runtimeHistoryShardPath(dir, record.ts);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `\n${historyLine(record)}\n`, "utf8");
  historyCache.delete(path);
}

/**
 * Append one real sample. A valid snapshot with zero agents is a real zero and
 * is recorded as such.
 */
export function appendRuntimeHistorySample(
  dir: string,
  sample: RuntimeAgentCountSample,
): void {
  const time = parseStrictIsoTimestamp(sample.ts);
  if (time === null) throw new TypeError("runtime history ts must be ISO-8601");
  if (sample.missing === true) {
    appendRuntimeHistoryRecord(dir, {
      ts: new Date(time).toISOString(),
      running: {},
      missing: true,
      ...(sample.source === "sampled" ? { source: "sampled" as const } : {}),
      ...(sample.dshRunning === undefined
        ? {}
        : { dshRunning: sample.dshRunning }),
    });
    return;
  }
  const running = validRunning(sample.running);
  if (running === null) {
    throw new TypeError(
      "runtime history running counts must be non-negative integers",
    );
  }
  appendRuntimeHistoryRecord(dir, {
    ts: new Date(time).toISOString(),
    running,
    ...(sample.source === "sampled" ? { source: "sampled" as const } : {}),
    ...(sample.dshRunning === undefined
      ? {}
      : { dshRunning: sample.dshRunning }),
  });
}

/** Append an explicit gap marker for a tick that had no valid snapshot. */
export function appendRuntimeHistoryGap(dir: string, ts: string): void {
  const time = parseStrictIsoTimestamp(ts);
  if (time === null) throw new TypeError("runtime history ts must be ISO-8601");
  appendRuntimeHistoryRecord(dir, {
    ts: new Date(time).toISOString(),
    running: {},
    missing: true,
    source: "sampled",
  });
}

/**
 * Remove whole UTC-day shards whose every sample is older than `cutoffMs`.
 * Returns how many valid records were removed. Shards are append-only and are
 * never rewritten, so pruning cannot overwrite a concurrent append to an
 * active day. A partially expired day stays on disk until its last instant is
 * past the cutoff; reads still filter its old samples by age. The legacy
 * single-file log is deliberately left untouched: readers filter its samples,
 * and an older writer still appending to it cannot lose records to us.
 */
export function pruneRuntimeHistory(dir: string, cutoffMs: number): number {
  let removed = 0;
  for (const path of listHistoryShardPaths(dir)) {
    const dayStart = Date.parse(`${basename(path).slice(0, 10)}T00:00:00.000Z`);
    if (!Number.isFinite(dayStart) || dayStart + DAY_MS > cutoffMs) continue;
    const samples = readParsedHistoryFile(path);
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    historyCache.delete(path);
    removed += samples.length;
  }
  return removed;
}

/**
 * Take one sample from the live runtime snapshots and persist it by project.
 *
 * A missing (or expired) snapshot returns null but still writes an explicit
 * gap marker: the chart must show a gap rather than a fake zero, even when the
 * server was running. A valid snapshot with zero agents is a real zero and is
 * recorded as such.
 */
export function sampleRuntimeHistory(
  dir: string,
  now: Date,
  cards: readonly Pick<Card, "project">[],
): RuntimeAgentCountSample | null {
  const snapshot = readRuntimeAgentsSnapshot(dir, now);
  if (snapshot.state === "missing") {
    appendRuntimeHistoryGap(dir, now.toISOString());
    return null;
  }
  const sample: RuntimeAgentCountSample = {
    ts: now.toISOString(),
    // DSH history is exact and event-derived. Sampling it here would double
    // count every DSH turn when the two sources are merged.
    running: summarizeRunningAgentsByProject(
      snapshot.agents.filter((agent) => agent.source !== "dsh"),
      cards,
    ),
    source: "sampled",
    dshRunning: summarizeRunningAgentsByProject(
      snapshot.agents.filter((agent) => agent.source === "dsh"),
      cards,
    ),
  };
  appendRuntimeHistoryRecord(dir, sample);
  return sample;
}

export interface RuntimeHistorySamplerOptions {
  readonly dir: string;
  readonly cards: () => Promise<readonly Pick<Card, "project">[]>;
  readonly intervalMs?: number | undefined;
  /** Servers unref the timer; the CLI sampler must keep its process alive. */
  readonly unref?: boolean | undefined;
  readonly now?: (() => Date) | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
}

/**
 * Record the runtime count on our own clock, independent of browser requests.
 * The timer is unref'ed so it never keeps a short-lived server process alive.
 */
export function startRuntimeHistorySampler(
  options: RuntimeHistorySamplerOptions,
): () => void {
  const intervalMs = options.intervalMs ?? RUNTIME_AGENT_SAMPLE_INTERVAL_MS;
  const now = options.now ?? (() => new Date());
  let stopped = false;
  let inFlight = false;
  let lastPruneAt = Number.NEGATIVE_INFINITY;

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const at = now();
      const cards = await options.cards();
      // The store may have closed while cards() was pending; never write a
      // sample (or prune) after stop() has been requested.
      if (stopped) return;
      sampleRuntimeHistory(options.dir, at, cards);
      // Retention is a clock-driven concern, not a side effect of a valid
      // snapshot: a board with no telemetry must still drop month-old history.
      if (at.getTime() - lastPruneAt >= PRUNE_INTERVAL_MS) {
        lastPruneAt = at.getTime();
        pruneRuntimeHistory(
          options.dir,
          at.getTime() - RUNTIME_HISTORY_RETENTION_MS,
        );
      }
    } catch (error) {
      options.onError?.(error);
    } finally {
      inFlight = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  if (options.unref !== false) timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
