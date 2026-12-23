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

export function runtimeHistoryPath(dir: string): string {
  return join(dir, ".ukb", HISTORY_FILE_NAME);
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
  const running: Record<string, number> = {};
  for (const [project, count] of Object.entries(value)) {
    if (project.length === 0) return null;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      return null;
    }
    running[project] = count;
  }
  return running;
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
  const running = validRunning(record.running);
  if (running === null) return null;
  return { ts: new Date(time).toISOString(), running };
}

/**
 * Read every valid sample. Malformed lines, wrong versions and impossible
 * counts are ignored, so a crash halfway through an append cannot poison the
 * whole chart. Duplicate timestamps keep the later line; order is oldest first.
 */
export function readRuntimeHistory(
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
  const byTime = new Map<number, RuntimeAgentCountSample>();
  for (const line of text.split("\n")) {
    const sample = parseHistoryLine(line);
    if (sample !== null) {
      byTime.set(parseStrictIsoTimestamp(sample.ts)!, sample);
    }
  }
  const samples = [...byTime.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, sample]) => sample);
  historyCache.set(path, { stamp, samples });
  return samples;
}

/**
 * Append one sample. The schema version is explicit so a future format can be
 * rejected rather than misread by an older reader.
 */
export function appendRuntimeHistorySample(
  dir: string,
  sample: RuntimeAgentCountSample,
): void {
  const time = parseStrictIsoTimestamp(sample.ts);
  if (time === null) throw new TypeError("runtime history ts must be ISO-8601");
  const running = validRunning(sample.running);
  if (running === null) {
    throw new TypeError(
      "runtime history running counts must be non-negative integers",
    );
  }
  const path = runtimeHistoryPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    `${JSON.stringify({ schemaVersion: 1, ts: new Date(time).toISOString(), running })}\n`,
    "utf8",
  );
  historyCache.delete(path);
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
  const body = samples
    .map(
      (sample) =>
        `${JSON.stringify({ schemaVersion: 1, ts: sample.ts, running: sample.running })}\n`,
    )
    .join("");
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
 * Drop samples older than `cutoffMs`. Returns how many valid samples were
 * removed. This is best-effort across multiple server processes: an append
 * racing the rewrite can be lost, which costs at most one sample.
 */
export function pruneRuntimeHistory(dir: string, cutoffMs: number): number {
  const samples = readRuntimeHistory(dir);
  const kept = samples.filter(
    (sample) => parseStrictIsoTimestamp(sample.ts)! >= cutoffMs,
  );
  if (kept.length === samples.length) return 0;
  rewriteRuntimeHistory(dir, kept);
  return samples.length - kept.length;
}

/**
 * Take one sample from the live runtime snapshots and persist it by project.
 *
 * A missing (or expired) snapshot returns null and writes nothing: the chart
 * must show a gap rather than a fake zero. A valid snapshot with zero agents is
 * a real zero and is recorded as such.
 */
export function sampleRuntimeHistory(
  dir: string,
  now: Date,
  cards: readonly Pick<Card, "project">[],
): RuntimeAgentCountSample | null {
  const snapshot = readRuntimeAgentsSnapshot(dir, now);
  if (snapshot.state === "missing") return null;
  const sample: RuntimeAgentCountSample = {
    ts: now.toISOString(),
    running: summarizeRunningAgentsByProject(snapshot.agents, cards),
  };
  appendRuntimeHistorySample(dir, sample);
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
      const sample = sampleRuntimeHistory(options.dir, at, cards);
      if (sample !== null && at.getTime() - lastPruneAt >= PRUNE_INTERVAL_MS) {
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
