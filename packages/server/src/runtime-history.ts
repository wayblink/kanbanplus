import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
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
 */
const HISTORY_FILE_NAME = "runtime-history.jsonl";

/** Older samples are irrelevant to a month-scale chart; bound the file there. */
export const RUNTIME_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Rewriting the log on every sample would be wasteful; once a minute is enough. */
const PRUNE_INTERVAL_MS = 60_000;

/** A crashed writer may leave its lock behind; never let that wedge sampling. */
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 2;
const APPEND_LOCK_TIMEOUT_MS = 2_000;
const PRUNE_LOCK_TIMEOUT_MS = 100;
const lockWait = new Int32Array(new SharedArrayBuffer(4));

export function runtimeHistoryPath(dir: string): string {
  return join(dir, ".ukb", HISTORY_FILE_NAME);
}

export function runtimeHistoryLockPath(dir: string): string {
  return `${runtimeHistoryPath(dir)}.lock`;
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
    return { ts: new Date(time).toISOString(), running: {}, missing: true };
  }
  if (record.missing !== undefined && record.missing !== false) return null;
  const running = validRunning(record.running);
  if (running === null) return null;
  return { ts: new Date(time).toISOString(), running };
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

/** Every valid record in the file, including explicit gaps and expired rows. */
function readAllRuntimeHistory(
  dir: string,
): readonly RuntimeAgentCountSample[] {
  const path = runtimeHistoryPath(dir);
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
  return sample.missing === true
    ? JSON.stringify({ schemaVersion: 1, ts: sample.ts, missing: true })
    : JSON.stringify({
        schemaVersion: 1,
        ts: sample.ts,
        running: sample.running,
      });
}

function sleepSync(ms: number): void {
  Atomics.wait(lockWait, 0, 0, ms);
}

/**
 * Cross-process mutual exclusion for the one rewrite operation. Appends and
 * pruning both take this lock, so a pruner can never rename a stale snapshot
 * over a sample another process appended in the meantime. The lock is
 * best-effort: a timeout returns null and the caller leaves the file alone
 * (appends throw so the sampler reports the skipped tick; pruning simply
 * retries on its next scheduled pass).
 */
function acquireHistoryLock(
  dir: string,
  timeoutMs: number,
): (() => void) | null {
  const lock = runtimeHistoryLockPath(dir);
  mkdirSync(dirname(lock), { recursive: true });
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      writeFileSync(lock, token, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A stale lock means its owner crashed mid-write. Only reclaim it when
      // its mtime is unchanged across the check, so a fresh owner that just
      // replaced it is not deleted by mistake.
      let stale = false;
      try {
        const before = statSync(lock);
        stale =
          Date.now() - before.mtimeMs > LOCK_STALE_MS &&
          statSync(lock).mtimeMs === before.mtimeMs;
      } catch {
        stale = false;
      }
      if (stale) {
        try {
          unlinkSync(lock);
          continue;
        } catch {
          // Fall through to the bounded wait below.
        }
      }
      if (Date.now() >= deadline) return null;
      sleepSync(LOCK_RETRY_MS);
      continue;
    }
    return () => {
      try {
        if (readFileSync(lock, "utf8") === token) unlinkSync(lock);
      } catch {
        // Already released, or reclaimed by another writer after going stale.
      }
    };
  }
}

/**
 * Append one record under the history lock. The schema version is explicit so
 * a future format can be rejected rather than misread by an older reader.
 */
function appendRuntimeHistoryRecord(
  dir: string,
  record: RuntimeAgentCountSample,
): void {
  const path = runtimeHistoryPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  const release = acquireHistoryLock(dir, APPEND_LOCK_TIMEOUT_MS);
  if (release === null) {
    throw new Error(
      "runtime history is locked by another writer; sample was not written",
    );
  }
  try {
    appendFileSync(path, `${historyLine(record)}\n`, "utf8");
  } finally {
    historyCache.delete(path);
    release();
  }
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
  });
}

function rewriteRuntimeHistory(
  dir: string,
  samples: readonly RuntimeAgentCountSample[],
): void {
  const path = runtimeHistoryPath(dir);
  const temp = join(
    dirname(path),
    `.${HISTORY_FILE_NAME}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  const body = samples.map((sample) => `${historyLine(sample)}\n`).join("");
  try {
    writeFileSync(temp, body, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file may never have been created; keep the original error.
    }
    throw error;
  }
  historyCache.delete(path);
}

/**
 * Drop records older than `cutoffMs`. Returns how many valid records were
 * removed. The file is re-read after taking the cross-process lock, so an
 * append that landed before the lock was acquired is merged rather than
 * overwritten. Returns 0 when another writer holds the lock; the sampler will
 * try again on its next scheduled pass.
 */
export function pruneRuntimeHistory(dir: string, cutoffMs: number): number {
  const cached = readAllRuntimeHistory(dir);
  const hasExpired = cached.some(
    (sample) => parseStrictIsoTimestamp(sample.ts)! < cutoffMs,
  );
  if (!hasExpired) return 0;

  const release = acquireHistoryLock(dir, PRUNE_LOCK_TIMEOUT_MS);
  if (release === null) return 0;
  try {
    // Locked re-read from disk: never filter a snapshot taken before the lock.
    let text: string;
    try {
      text = readFileSync(runtimeHistoryPath(dir), "utf8");
    } catch {
      return 0;
    }
    const latest = parseHistoryText(text);
    const kept = latest.filter(
      (sample) => parseStrictIsoTimestamp(sample.ts)! >= cutoffMs,
    );
    if (kept.length === latest.length) return 0;
    rewriteRuntimeHistory(dir, kept);
    return latest.length - kept.length;
  } finally {
    release();
  }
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
    running: summarizeRunningAgentsByProject(snapshot.agents, cards),
  };
  appendRuntimeHistoryRecord(dir, sample);
  return sample;
}

export interface RuntimeHistorySamplerOptions {
  readonly dir: string;
  readonly cards: () => Promise<readonly Pick<Card, "project">[]>;
  readonly intervalMs?: number | undefined;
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
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
