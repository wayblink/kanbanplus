import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  RUNTIME_AGENT_SAMPLE_INTERVAL_MS,
  summarizeRunningAgentsByProject,
  type Card,
  type LiveAgentSample,
  type RuntimeAgentCountSample,
} from "@wayblink/kanbanplus-core";
import { readRuntimeAgentsSnapshot } from "@wayblink/kanbanplus-telemetry";
import { readRuntimeHistory } from "./runtime-history.js";

const DSH_DIR = "runtime-history-dsh";
const SHARD = /^\d{4}-\d{2}-\d{2}\.jsonl$/u;
const META_NAME = /^meta-[A-Za-z0-9-]+\.json$/u;
const RETENTION_MS = 30 * 86_400_000;
const GAP_MS = RUNTIME_AGENT_SAMPLE_INTERVAL_MS * 1.5;

interface DshCacheEntry {
  readonly signature: string;
  readonly records: readonly DshRecord[];
  readonly meta: DshMeta | null;
}

const dshCache = new Map<string, DshCacheEntry>();

interface DshRecord {
  readonly sessionId: string;
  readonly seq: number;
  readonly type: "turn/start" | "turn/end" | "activity";
  readonly ts: string;
  readonly cwd: string;
}

interface DshMeta {
  readonly complete: boolean;
  readonly active: boolean;
  readonly completedAt: string;
  readonly retainedFrom: string;
  readonly stoppedAt?: string;
}

interface DshInstanceMeta extends DshMeta {
  readonly pid: number;
  readonly instanceId?: string;
  readonly disposed?: boolean;
  readonly gapEndKnown?: boolean;
}

interface Interval {
  readonly start: number;
  readonly end: number;
  readonly sessionId: string;
  readonly cwd: string;
}

interface UnknownInterval {
  readonly start: number;
  readonly end: number;
}

type SourceState =
  | {
      readonly known: true;
      readonly running: Readonly<Record<string, number>>;
      readonly fallbackRunning?: Readonly<Record<string, number>> | undefined;
    }
  | { readonly known: false };

function recordOf(value: unknown): DshRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  const row = value as Record<string, unknown>;
  if (
    row.schemaVersion !== 1 ||
    typeof row.sessionId !== "string" ||
    row.sessionId === "" ||
    typeof row.seq !== "number" ||
    !Number.isSafeInteger(row.seq) ||
    row.seq < 0 ||
    (row.type !== "turn/start" &&
      row.type !== "turn/end" &&
      row.type !== "activity") ||
    typeof row.ts !== "string" ||
    !Number.isFinite(Date.parse(row.ts)) ||
    (row.cwd !== null && typeof row.cwd !== "string")
  )
    return null;
  return {
    sessionId: row.sessionId,
    seq: row.seq,
    type: row.type,
    ts: new Date(row.ts).toISOString(),
    cwd: typeof row.cwd === "string" ? row.cwd : "",
  };
}

function readDshCache(dir: string): {
  records: readonly DshRecord[];
  meta: DshMeta | null;
} {
  const root = join(dir, ".ukb", DSH_DIR);
  let names: string[] = [];
  try {
    names = readdirSync(root).sort();
  } catch {
    dshCache.delete(root);
    return { records: [], meta: null };
  }
  const signatureParts: string[] = [];
  for (const name of [...names, "meta.json"]) {
    try {
      const stat = statSync(join(root, name), { bigint: true });
      signatureParts.push(`${name}:${stat.ino}:${stat.mtimeNs}:${stat.size}`);
    } catch {
      signatureParts.push(`${name}:missing`);
    }
  }
  const signature = signatureParts.join("\n");
  const cached = dshCache.get(root);
  if (cached !== undefined && cached.signature === signature) return cached;
  const metas: DshInstanceMeta[] = [];
  let metaInvalid = false;
  for (const name of names) {
    if (name !== "meta.json" && !META_NAME.test(name)) continue;
    try {
      const parsed = instanceMetaOf(
        JSON.parse(readFileSync(join(root, name), "utf8")),
      );
      if (parsed === null) metaInvalid = true;
      else metas.push(parsed);
    } catch {
      // A partial/corrupt host marker makes exact DSH history untrustworthy.
      metaInvalid = true;
    }
  }
  const meta = metaInvalid ? null : aggregateMeta(metas);
  const byKey = new Map<string, DshRecord>();
  let shardReadFailed = false;
  for (const name of names) {
    if (!SHARD.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(join(root, name), "utf8");
    } catch {
      shardReadFailed = true;
      continue;
    }
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const row = recordOf(JSON.parse(line) as unknown);
        if (row !== null) byKey.set(`${row.sessionId}:${row.seq}`, row);
      } catch {
        // A torn append is isolated to its own line.
      }
    }
  }
  // Shards are already retention-bounded by the writer. Keep an older
  // turn/start when a recent activity/end still refers to it.
  const records = [...byKey.values()];
  if (shardReadFailed) {
    // Do not cache a transient whole-file read failure as an empty history.
    return { records: [], meta: null };
  }
  const entry = { signature, records, meta: shardReadFailed ? null : meta };
  if (dshCache.size >= 32) dshCache.delete(dshCache.keys().next().value!);
  dshCache.set(root, entry);
  return entry;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function instanceMetaOf(value: unknown): DshInstanceMeta | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  if (
    row.schemaVersion !== 1 ||
    typeof row.complete !== "boolean" ||
    typeof row.active !== "boolean" ||
    typeof row.pid !== "number" ||
    !Number.isSafeInteger(row.pid) ||
    typeof row.completedAt !== "string" ||
    !Number.isFinite(Date.parse(row.completedAt)) ||
    typeof row.retainedFrom !== "string" ||
    !Number.isFinite(Date.parse(row.retainedFrom))
  ) {
    return null;
  }
  return {
    complete: row.complete,
    active: row.active,
    pid: row.pid,
    completedAt: row.completedAt,
    retainedFrom: row.retainedFrom,
    ...(typeof row.disposed === "boolean" ? { disposed: row.disposed } : {}),
    ...(typeof row.gapEndKnown === "boolean"
      ? { gapEndKnown: row.gapEndKnown }
      : {}),
    ...(typeof row.instanceId === "string"
      ? { instanceId: row.instanceId }
      : {}),
    ...(typeof row.stoppedAt === "string" &&
    Number.isFinite(Date.parse(row.stoppedAt))
      ? { stoppedAt: row.stoppedAt }
      : {}),
  };
}

/**
 * Multiple DSH Hosts write independent meta files. Exact history is trusted
 * only when every known instance completed its backfill and no instance is
 * actively dropping events. Any live complete host covers the whole corpus,
 * so an older inactive host cannot truncate a newer host's coverage.
 */
function aggregateMeta(values: readonly DshInstanceMeta[]): DshMeta | null {
  if (values.length === 0) return null;
  const incomplete = values.filter(
    (value) =>
      !value.complete ||
      (!value.active && !value.disposed && pidAlive(value.pid)),
  );
  // A live instance that failed to capture events makes exact history
  // unavailable until it is disposed. A later complete backfill supersedes an
  // inactive/crashed incomplete instance only after completing past its last
  // uncertainty point.
  if (incomplete.some((value) => !value.disposed && pidAlive(value.pid))) {
    return null;
  }
  if (incomplete.some((value) => value.gapEndKnown !== true)) {
    // A crashed incomplete host has no trustworthy gap end. An earlier
    // backfill cannot prove it covered the missing interval.
    return null;
  }
  const incompleteEnd = incomplete.reduce(
    (latest, value) =>
      Math.max(latest, Date.parse(value.stoppedAt ?? value.completedAt)),
    Number.NEGATIVE_INFINITY,
  );
  const complete = values.filter(
    (value) =>
      value.complete &&
      (incomplete.length === 0 ||
        Date.parse(value.completedAt) > incompleteEnd),
  );
  if (complete.length === 0) return null;
  const active = complete.some((value) => value.active && pidAlive(value.pid));
  const completedAt = Math.max(
    ...complete.map((value) => Date.parse(value.completedAt)),
  );
  const retainedFrom = Math.min(
    ...complete.map((value) => Date.parse(value.retainedFrom)),
  );
  const stoppedAt = complete
    .map((value) => value.stoppedAt)
    .filter((value): value is string => value !== undefined)
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  return {
    complete: true,
    active,
    completedAt: new Date(completedAt).toISOString(),
    retainedFrom: new Date(retainedFrom).toISOString(),
    ...(stoppedAt.length === 0
      ? {}
      : { stoppedAt: new Date(Math.max(...stoppedAt)).toISOString() }),
  };
}

function foldDsh(
  records: readonly DshRecord[],
  meta: DshMeta | null,
  liveAgents: readonly LiveAgentSample[],
  now: number,
  retainedFrom: number,
): {
  intervals: Interval[];
  unknown: UnknownInterval[];
  coverageEnd: number | null;
} {
  if (meta === null) return { intervals: [], unknown: [], coverageEnd: null };
  const bySession = new Map<string, DshRecord[]>();
  for (const row of records) {
    const list = bySession.get(row.sessionId) ?? [];
    list.push(row);
    bySession.set(row.sessionId, list);
  }
  const live = new Set(
    liveAgents
      .filter((agent) => agent.source === "dsh" && agent.status === "running")
      .map((agent) => agent.id),
  );
  const intervals: Interval[] = [];
  const unknown: UnknownInterval[] = [];
  let lastEvent = Math.min(now, Date.parse(meta.completedAt));
  for (const [sessionId, rows] of bySession) {
    rows.sort((a, b) => a.seq - b.seq);
    let open: { start: number; lastActivity: number; cwd: string } | null =
      null;
    let orphanUnknownStart: number | null = null;
    for (const row of rows) {
      const time = Date.parse(row.ts);
      lastEvent = Math.max(lastEvent, time);
      if (row.type === "turn/start") {
        if (orphanUnknownStart !== null) {
          unknown.push({ start: orphanUnknownStart, end: time });
          orphanUnknownStart = null;
        }
        if (open !== null) {
          intervals.push({
            start: open.start,
            end: Math.max(open.start, open.lastActivity),
            sessionId,
            cwd: open.cwd,
          });
          unknown.push({ start: open.lastActivity + 1, end: time });
        }
        open = { start: time, lastActivity: time, cwd: row.cwd };
      } else if (row.type === "turn/end") {
        if (open === null) {
          // The start may have aged out or failed to append. We know the turn
          // ended, but not its running extent; do not invent a retained prefix.
          if (time > retainedFrom) {
            unknown.push({
              start: orphanUnknownStart ?? retainedFrom,
              end: time,
            });
          }
          orphanUnknownStart = null;
        } else {
          intervals.push({
            start: open.start,
            end: time,
            sessionId,
            cwd: open.cwd,
          });
          open = null;
        }
      } else if (row.type === "activity") {
        if (open !== null) {
          open = {
            start: open.start,
            lastActivity: Math.max(open.lastActivity, time),
            cwd: open.cwd,
          };
        } else if (orphanUnknownStart === null) {
          // The start aged out or was lost; later activity proves the session
          // existed but not whether it was running throughout the retained gap.
          orphanUnknownStart = retainedFrom;
        }
      }
    }
    if (orphanUnknownStart !== null) {
      unknown.push({ start: orphanUnknownStart, end: now + 1 });
    }
    if (open !== null) {
      if (live.has(sessionId)) {
        // Include the request instant in the still-running interval.
        intervals.push({
          start: open.start,
          end: now + 1,
          sessionId,
          cwd: open.cwd,
        });
      } else {
        intervals.push({
          start: open.start,
          end: Math.max(open.start, open.lastActivity),
          sessionId,
          cwd: open.cwd,
        });
        unknown.push({ start: open.lastActivity + 1, end: now + 1 });
      }
    }
  }
  const stopped =
    meta.stoppedAt === undefined ? NaN : Date.parse(meta.stoppedAt);
  const coverageEnd = meta.active
    ? now
    : Math.min(now, Number.isFinite(stopped) ? stopped : lastEvent);
  return { intervals, unknown, coverageEnd };
}

function runningAt(
  intervals: readonly Interval[],
  time: number,
  cards: readonly Pick<Card, "project">[],
): Readonly<Record<string, number>> {
  const agents: LiveAgentSample[] = intervals
    .filter((interval) => interval.start <= time && time < interval.end)
    .map((interval) => ({
      id: interval.sessionId,
      source: "dsh",
      cwd: interval.cwd,
      status: "running" as const,
      model: null,
    }));
  return summarizeRunningAgentsByProject(agents, cards);
}

function addRunning(
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = { ...left };
  for (const [project, count] of Object.entries(right)) {
    out[project] = (out[project] ?? 0) + count;
  }
  return out;
}

/**
 * Merge legacy all-harness samples, new non-DSH samples and exact DSH Session
 * turns. The first sourced sample is the upgrade cutover: before it only the
 * legacy total is trusted, otherwise DSH would be counted twice.
 */
export function readRuntimeSeries(
  dir: string,
  cards: readonly Pick<Card, "project">[],
  now: Date = new Date(),
): RuntimeAgentCountSample[] {
  const nowMs = now.getTime();
  const samples = readRuntimeHistory(dir, now);
  const cutover = samples.find((sample) => sample.source === "sampled");
  if (cutover === undefined) return [...samples];
  const cutoverMs = Date.parse(cutover.ts);
  const legacyAll = samples.filter((sample) => sample.source === undefined);
  const legacy = legacyAll.filter(
    (sample) => Date.parse(sample.ts) < cutoverMs,
  );
  const legacyAfter = legacyAll.filter(
    (sample) => Date.parse(sample.ts) >= cutoverMs,
  );
  const sourced = samples.filter(
    (sample) =>
      sample.source === "sampled" && Date.parse(sample.ts) >= cutoverMs,
  );
  const { records, meta } = readDshCache(dir);
  const runtime = readRuntimeAgentsSnapshot(dir, now);
  const retainedFrom =
    meta === null
      ? nowMs
      : Math.max(Date.parse(meta.retainedFrom), nowMs - RETENTION_MS);
  const folded = foldDsh(
    records,
    meta,
    runtime.state === "missing" ? [] : runtime.agents,
    nowMs,
    retainedFrom,
  );
  const coverageEnd = folded.coverageEnd;
  const boundaries = new Set<number>([cutoverMs, nowMs]);
  for (const sample of sourced) boundaries.add(Date.parse(sample.ts));
  for (const sample of legacyAfter) boundaries.add(Date.parse(sample.ts));
  for (let index = 0; index < sourced.length; index += 1) {
    const current = sourced[index]!;
    const next = sourced[index + 1];
    if (
      next !== undefined &&
      Date.parse(next.ts) - Date.parse(current.ts) > GAP_MS
    ) {
      boundaries.add(Date.parse(current.ts) + GAP_MS + 1);
    }
  }
  const lastSourced = sourced[sourced.length - 1];
  if (
    lastSourced !== undefined &&
    nowMs > Date.parse(lastSourced.ts) + GAP_MS
  ) {
    boundaries.add(Date.parse(lastSourced.ts) + GAP_MS + 1);
  }
  for (let index = 0; index < legacyAfter.length; index += 1) {
    const current = legacyAfter[index]!;
    const next = legacyAfter[index + 1];
    if (
      next !== undefined &&
      Date.parse(next.ts) - Date.parse(current.ts) > GAP_MS
    ) {
      boundaries.add(Date.parse(current.ts) + GAP_MS + 1);
    }
  }
  const lastLegacy = legacyAfter[legacyAfter.length - 1];
  if (lastLegacy !== undefined && nowMs > Date.parse(lastLegacy.ts) + GAP_MS) {
    boundaries.add(Date.parse(lastLegacy.ts) + GAP_MS + 1);
  }
  for (const interval of folded.intervals) {
    boundaries.add(Math.max(cutoverMs, interval.start));
    boundaries.add(Math.min(nowMs, interval.end));
  }
  for (const interval of folded.unknown) {
    boundaries.add(Math.max(cutoverMs, interval.start));
    boundaries.add(Math.min(nowMs, interval.end));
  }
  if (coverageEnd !== null) {
    boundaries.add(Math.max(cutoverMs, retainedFrom));
    boundaries.add(Math.min(nowMs, coverageEnd));
    if (coverageEnd < nowMs) boundaries.add(coverageEnd + 1);
  }

  const sampledAt = (time: number): SourceState => {
    let low = 0;
    let high = sourced.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (Date.parse(sourced[middle]!.ts) <= time) low = middle + 1;
      else high = middle;
    }
    const latest = sourced[low - 1];
    if (latest === undefined) return { known: false };
    const at = Date.parse(latest.ts);
    if (latest.missing === true) return { known: false };
    if (time > at + GAP_MS) {
      return { known: false };
    }
    return {
      known: true,
      running: latest.running,
      ...(latest.dshRunning === undefined
        ? {}
        : { fallbackRunning: addRunning(latest.running, latest.dshRunning) }),
    };
  };
  const legacyAt = (time: number): SourceState => {
    let low = 0;
    let high = legacyAfter.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (Date.parse(legacyAfter[middle]!.ts) <= time) low = middle + 1;
      else high = middle;
    }
    const latest = legacyAfter[low - 1];
    if (latest === undefined || latest.missing === true)
      return { known: false };
    if (time > Date.parse(latest.ts) + GAP_MS) return { known: false };
    return { known: true, running: latest.running };
  };
  const dshAt = (time: number): SourceState => {
    if (
      meta === null ||
      coverageEnd === null ||
      time < retainedFrom ||
      time > coverageEnd
    ) {
      return { known: false };
    }
    if (folded.unknown.some((gap) => gap.start <= time && time < gap.end)) {
      return { known: false };
    }
    return { known: true, running: runningAt(folded.intervals, time, cards) };
  };
  const dshUnknownAt = (time: number): boolean =>
    meta !== null &&
    coverageEnd !== null &&
    time >= retainedFrom &&
    time <= coverageEnd &&
    folded.unknown.some((gap) => gap.start <= time && time < gap.end);

  const merged: RuntimeAgentCountSample[] = [...legacy];
  for (const time of [...boundaries].sort((a, b) => a - b)) {
    if (time < cutoverMs || time > nowMs) continue;
    const sampled = sampledAt(time);
    const dsh = dshAt(time);
    const legacy = legacyAt(time);
    const ts = new Date(time).toISOString();
    if (!sampled.known) {
      if (legacy.known) merged.push({ ts, running: legacy.running });
      else merged.push({ ts, running: {}, missing: true });
    } else if (dsh.known)
      merged.push({ ts, running: addRunning(sampled.running, dsh.running) });
    else if (dshUnknownAt(time))
      merged.push({ ts, running: {}, missing: true });
    else if (sampled.fallbackRunning !== undefined)
      merged.push({ ts, running: sampled.fallbackRunning });
    else if (legacy.known) merged.push({ ts, running: legacy.running });
    else merged.push({ ts, running: {}, missing: true });
  }
  return merged;
}
