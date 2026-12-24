/**
 * Insights: the board over time.
 *
 * The event log is already the history of every column move, so the trends are
 * a fold over it rather than a second store that could drift. `buildInsights`
 * replays the log once and answers four questions at once:
 *
 *   - how much was created and finished, per day, in the caller's time zone
 *   - what the whole board looked like at the end of each day (the cumulative
 *     flow diagram)
 *   - how long the cards that finished in the window took
 *   - which cards are sitting in `doing` / `review` far longer than they should
 *
 * "Current" numbers come from the projected cards, not from the replay, so they
 * always agree with the board itself.
 *
 * Days are the viewer's days: events carry UTC timestamps, and bucketing them
 * in UTC would file an evening's work under the previous date for anyone east
 * of Greenwich. Callers pass an IANA zone.
 */

import {
  CARD_STATES,
  type Actor,
  isOpen,
  type Card,
  type CardState,
  type Event,
  type ProjectSummary,
} from "./types.js";

/** How many days the page asks for by default. */
export const DEFAULT_INSIGHT_DAYS = 30;

/** Anything longer is a different product; the server clamps to this. */
export const MAX_INSIGHT_DAYS = 365;

/** Per-state counts — the shape of the board at one instant. */
export type StateCounts = Record<CardState, number>;

/** One day of the window. `states` is the snapshot at the end of that day. */
export interface InsightsDay {
  /** `YYYY-MM-DD` in the requested time zone. */
  readonly date: string;
  /** Cards created that day. */
  readonly created: number;
  /** Cards that reached `done` that day, counted once per card. */
  readonly done: number;
  readonly states: StateCounts;
}

/**
 * How long a card may sit in a column before it counts as stuck.
 *
 * Review gets less rope than doing: a card in review is finished work waiting
 * for a person, which is the queue this board exists to keep short. The numbers
 * live here so the API, the page and any future CLI report agree on one rule.
 */
export const STUCK_DAYS = { doing: 3, review: 2 } as const;

/** How many stuck cards the ranking shows. */
export const STUCK_LIMIT = 10;

/** A card that has been sitting in `doing` or `review` past its threshold. */
export interface StuckCard {
  readonly id: number;
  readonly title: string;
  readonly project: string | null;
  readonly state: "doing" | "review";
  readonly assignee: string | null;
  /** When it entered that column, ISO — the age is measured from here. */
  readonly since: string;
  /** The same instant as a calendar day in the requested zone. */
  readonly sinceDate: string;
  /** Whole days since it entered that column. */
  readonly days: number;
}

/** How long the cards completed in the window took, in days. */
export interface CycleTime {
  readonly completed: number;
  readonly medianDays: number;
  readonly p85Days: number;
}

export interface InsightsHour {
  readonly start: string;
  readonly label: string;
  readonly created: number;
  readonly done: number;
  readonly moved: number;
}

export interface RecentWin {
  readonly id: number;
  readonly title: string;
  readonly project: string | null;
  readonly actor: string;
  readonly doneAt: string;
}

export type ModelFamily =
  "gemini" | "deepseek" | "step" | "gpt" | "claude" | "other";

export interface LiveModelCount {
  readonly family: ModelFamily;
  readonly label: string;
  readonly agents: number;
  readonly cards: number;
}

export interface LiveAgentSample {
  readonly id: string;
  readonly source?: string;
  readonly model: string | null;
  readonly cwd?: string | null;
  readonly project?: string | null;
  readonly kind?: "main" | "subagent";
  readonly status?: "running" | "idle";
  readonly parentId?: string | null;
}

export interface InsightsLive {
  readonly doing: number;
  readonly review: number;
  readonly todo: number;
  readonly activeAgents: number;
  readonly runningAgents: number;
  readonly orchestratingAgents: number;
  readonly mainAgents: number;
  readonly subagents: number;
  readonly idleAgents: number;
  readonly source: "runtime" | "board";
  readonly models: readonly LiveModelCount[];
  /** Harness ids that reported the snapshot (runtime rows only). */
  readonly sources?: readonly string[] | undefined;
  /** The newest writer snapshot time (ISO); missing when no snapshot exists. */
  readonly updatedAt?: string | null | undefined;
  /**
   * Earliest expiry across the merged fresh snapshots (ISO); missing when the
   * caller did not report one. Freshness uses this, while `updatedAt` is shown.
   */
  readonly expiresAt?: string | null | undefined;
  /** The age limit the snapshot reader used, in milliseconds. */
  readonly ttlMs?: number | undefined;
  /** A fresh writer explicitly reported zero agents ("empty"), or agents exist. */
  readonly runtimeState?: "ok" | "empty" | undefined;
}

/** Metadata from the runtime snapshot reader, kept separate from the agents. */
export interface InsightsRuntimeMeta {
  readonly state?: "ok" | "empty" | undefined;
  readonly sources?: readonly string[] | undefined;
  readonly updatedAt?: string | null | undefined;
  /** Earliest writer expiry in the merged frame (ISO); see InsightsLive. */
  readonly expiresAt?: string | null | undefined;
  readonly ttlMs?: number | undefined;
}

export type TransitionAction = "claim" | "review" | "done" | "move";

export interface TransitionPoint {
  readonly id: number;
  readonly cardId: number;
  readonly title: string;
  readonly project: string | null;
  readonly from: CardState;
  readonly to: CardState;
  readonly action: TransitionAction;
  readonly actor: string;
  readonly model: string | null;
  readonly ts: string;
}

/** How often the server records the live running-agent count. */
export const RUNTIME_AGENT_SAMPLE_INTERVAL_MS = 30_000;

/** The chart never needs more points than this; longer ranges are downsampled. */
export const RUNTIME_SERIES_MAX_POINTS = 720;

/**
 * One sample of the runtime snapshot as it existed at `ts`.
 *
 * `running` is keyed by normalized project slug, with `__none__` holding the
 * agents whose project cannot be resolved. A zero for a project is a real
 * observed zero; a missing sample (a gap between timestamps) is not.
 */
export interface RuntimeAgentCountSample {
  readonly ts: string;
  readonly running: Readonly<Record<string, number>>;
  /**
   * New snapshot samples exclude DSH (whose history is derived from Session
   * events). Legacy samples have no source and remain all-harness totals.
   */
  readonly source?: "sampled" | undefined;
  /** DSH snapshot counts kept only as a fallback when event history is unavailable. */
  readonly dshRunning?: Readonly<Record<string, number>> | undefined;
  /**
   * An explicit gap marker written when the sampler had no valid snapshot.
   * It is not a zero sample: the series must break at this timestamp.
   */
  readonly missing?: boolean | undefined;
}

export interface RuntimeAgentSeriesPoint {
  readonly ts: string;
  readonly running: number;
}

/**
 * Running-agent counts for the same period and project as `last24h`.
 *
 * `segments` are contiguous runs of samples. A break between runs means the
 * sampler saw no live telemetry (or the server was not running); it is never
 * an interpolation across missing time.
 */
export interface RuntimeAgentSeries {
  readonly segments: readonly (readonly RuntimeAgentSeriesPoint[])[];
  readonly intervalMs: number;
}

/** A rolling, elapsed 24-hour snapshot — independent of the day window. */
export interface InsightsLast24h {
  readonly from: string;
  readonly to: string;
  readonly done: number;
  readonly created: number;
  readonly net: number;
  readonly transitions: number;
  readonly activeCards: number;
  readonly previous: { readonly done: number; readonly created: number };
  readonly actors: { readonly humans: number; readonly agents: number };
  readonly peakHour: { readonly label: string; readonly done: number } | null;
  readonly hourly: readonly InsightsHour[];
  readonly projects: readonly {
    readonly project: string | null;
    readonly done: number;
    readonly active: number;
  }[];
  readonly recentWins: readonly RecentWin[];
  /** Chronological state transitions in the rolling 24h window (capped at 400). */
  readonly transitionsList: readonly TransitionPoint[];
}

export interface Insights {
  readonly days: number;
  readonly timeZone: string;
  /** Active project filter for `live` and `last24h`, or null for every project. */
  readonly project: string | null;
  /** First and last day of the window, inclusive. */
  readonly from: string;
  readonly to: string;
  /** One entry per day — empty days are present, with zeroes. */
  readonly series: readonly InsightsDay[];
  /** The board right now. */
  readonly states: StateCounts;
  /** The board right now, by project, most active first. */
  readonly projects: readonly ProjectSummary[];
  /** The same-length window immediately before this one, for the delta. */
  readonly previous: {
    readonly from: string;
    readonly to: string;
    readonly created: number;
    readonly done: number;
  };
  /**
   * The cards that have been sitting in `doing` / `review` longest.
   *
   * A snapshot of the board right now, not of the window: the ranking does not
   * move when the reader switches 7 / 30 / 90 days. `cards` is already sorted
   * (days descending, id ascending) and capped at `STUCK_LIMIT`, so every
   * client renders the same order rather than re-sorting its own slice.
   */
  readonly aging: {
    readonly cards: readonly StuckCard[];
    /** Open cards whose upstream dependency is not finished. */
    readonly blocked: number;
    /** Every card in the column, stuck or not. */
    readonly counts: { readonly doing: number; readonly review: number };
    /** Cards past `STUCK_DAYS` per column — what the ranking is drawn from. */
    readonly stale: { readonly doing: number; readonly review: number };
    /** The rule `stale` was counted with, so clients do not re-declare it. */
    readonly thresholds: { readonly doing: number; readonly review: number };
  };
  /** Null when nothing was completed in the window. */
  readonly cycle: CycleTime | null;
  /** Real-time execution status (doing/review/todo + model-grouped active agents). */
  readonly live: InsightsLive;
  /** The rolling last 24 hours, unchanged by the 7/30/90-day switch. */
  readonly last24h: InsightsLast24h;
  /** Sampled running-agent counts for the same period/project as last24h. */
  readonly runtimeSeries: RuntimeAgentSeries;
}

export interface BuildInsightsOptions {
  readonly events: readonly Event[];
  readonly cards: readonly Card[];
  readonly days?: number | undefined;
  /** IANA zone, e.g. `Asia/Shanghai`. Defaults to UTC. */
  readonly timeZone?: string | undefined;
  /** Optional project slug (or `__none__` for untagged) scoping `live` and `last24h`. */
  readonly project?: string | null | undefined;
  /** Optional live runtime agent snapshot (main conversations + subagents). */
  readonly liveAgents?: readonly LiveAgentSample[] | undefined;
  /**
   * Optional freshness metadata from the snapshot reader. Older callers omit
   * it; `sources` is then derived from `liveAgents`.
   */
  readonly runtimeMeta?: InsightsRuntimeMeta | undefined;
  /** Optional ISO bounds for the historical pulse; defaults to the last 24h. */
  readonly pulseFrom?: string | undefined;
  readonly pulseTo?: string | undefined;
  /** Injectable clock — tests should not depend on today. */
  readonly now?: Date | undefined;
  /** Runtime running-agent history; omitted callers get an empty series. */
  readonly runtimeSamples?: readonly RuntimeAgentCountSample[] | undefined;
}

/** Name kept for callers that describe the options as an input object. */
export type BuildInsightsInput = BuildInsightsOptions;

const DAY_MS = 86_400_000;

/**
 * The only timestamp spellings the historical pulse accepts: a full calendar
 * date, a wall-clock time, an optional seconds/fraction part, and an explicit
 * `Z` or `±HH:mm` zone. `Date.parse` is deliberately not used as the gate: it
 * accepts `"0"`, silently rolls `2026-02-30` into March, and reads a missing
 * zone as the server's local time.
 */
const STRICT_ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parse one strict ISO-8601 timestamp with an explicit zone into UTC
 * milliseconds. Returns `null` for anything else, including impossible dates
 * that `Date` would silently normalise.
 */
export function parseStrictIsoTimestamp(value: unknown): number | null {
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

  // `Date.UTC` maps years 0–99 to 1900–1999, so build the probe on an existing
  // epoch and set the full year explicitly. Then prove nothing was normalised.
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

/** The same shape as `InsightsDay`, without the readonly modifiers. */
interface MutableDay {
  date: string;
  created: number;
  done: number;
  states: StateCounts;
}

function zeroCounts(): StateCounts {
  return { someday: 0, todo: 0, doing: 0, review: 0, done: 0 };
}

const STATES = new Set<string>(CARD_STATES);

/** A formatter per zone, because constructing one is the expensive part. */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  // Throws a RangeError for an unknown zone — callers validate before asking.
  const created = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  formatters.set(timeZone, created);
  return created;
}

/** `YYYY-MM-DD` for an instant, in `timeZone`. */
export function dateInZone(instant: Date | string, timeZone = "UTC"): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) return "";
  const parts = formatterFor(timeZone).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value ?? "0000";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  const day = parts.find((part) => part.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/** Calendar arithmetic on a `YYYY-MM-DD`, with no zone in sight. */
export function addDays(date: string, delta: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + delta);
  return parsed.toISOString().slice(0, 10);
}

/**
 * Linear-interpolated percentile of an ascending array. Nearest-rank would be
 * defensible too, but with a dozen samples interpolation gives a steadier
 * number from week to week.
 */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0] as number;
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const lowValue = sorted[low] as number;
  const highValue = sorted[high] as number;
  return lowValue + (highValue - lowValue) * (rank - low);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Replays the log and derives the windowed view.
 *
 * The replay is deliberately one pass over the whole log — not just the window
 * — because the counts at the start of the window need everything before it.
 * A day with no events carries the previous day's snapshot forward, which is
 * what makes the flow chart a step function instead of a dotted line.
 */
export function buildInsights(options: BuildInsightsOptions): Insights {
  const timeZone = options.timeZone ?? "UTC";
  formatterFor(timeZone); // validate early, with a RangeError for a bad zone
  const requested = options.days ?? DEFAULT_INSIGHT_DAYS;
  const days = Number.isFinite(requested)
    ? Math.max(1, Math.min(MAX_INSIGHT_DAYS, Math.trunc(requested)))
    : DEFAULT_INSIGHT_DAYS;
  const now = options.now ?? new Date();

  const to = dateInZone(now, timeZone);
  const from = addDays(to, -(days - 1));
  const previousTo = addDays(from, -1);
  const previousFrom = addDays(previousTo, -(days - 1));

  const dates: string[] = [];
  for (let index = 0; index < days; index += 1) {
    dates.push(addDays(from, index));
  }
  const indexByDate = new Map(dates.map((date, index) => [date, index]));

  const counts = zeroCounts();
  const stateByCard = new Map<number, CardState>();
  const createdTs = new Map<number, string>();
  const lastMove = new Map<number, { state: CardState; ts: string }>();
  const createdByDate = new Map<string, number>();
  const doneByDate = new Map<string, Set<number>>();
  /** The earliest completion inside the window, per card — cycle time's start. */
  const doneInWindow = new Map<number, string>();

  // Mutable while the replay fills it; the public type is readonly.
  const series: MutableDay[] = dates.map((date) => ({
    date,
    created: 0,
    done: 0,
    states: zeroCounts(),
  }));

  // Ids are the log's order; timestamps are how a day is chosen. Sorting by id
  // keeps replay correct even if two events share a millisecond.
  const events = [...options.events].sort((a, b) => a.id - b.id);
  // The last series index whose day is complete. Days before the first
  // in-window event are filled in one go when that event arrives.
  let filledThrough = -1;

  for (const event of events) {
    const date = dateInZone(event.ts, timeZone);
    const index = indexByDate.get(date);

    if (index !== undefined && index > filledThrough) {
      // Days with no events take the last known shape.
      for (let gap = filledThrough + 1; gap < index; gap += 1) {
        series[gap]!.states = { ...counts };
      }
      filledThrough = index - 1;
    }

    const payload = event.payload;
    switch (event.type) {
      case "card.created": {
        counts.todo += 1;
        stateByCard.set(event.cardId, "todo");
        createdTs.set(event.cardId, event.ts);
        if (date >= previousFrom && date <= to) {
          createdByDate.set(date, (createdByDate.get(date) ?? 0) + 1);
        }
        break;
      }
      case "card.moved": {
        const destination = payload.to;
        if (typeof destination !== "string" || !STATES.has(destination)) break;
        const toState = destination as CardState;
        const previous = stateByCard.get(event.cardId);
        // A move for a card the replay never saw created cannot be placed.
        if (previous === undefined) break;
        if (previous !== toState) {
          counts[previous] -= 1;
          counts[toState] += 1;
        }
        stateByCard.set(event.cardId, toState);
        lastMove.set(event.cardId, { state: toState, ts: event.ts });
        if (toState === "done" && date >= previousFrom && date <= to) {
          const done = doneByDate.get(date) ?? new Set<number>();
          done.add(event.cardId);
          doneByDate.set(date, done);
          if (index !== undefined && !doneInWindow.has(event.cardId)) {
            doneInWindow.set(event.cardId, event.ts);
          }
        }
        break;
      }
      case "card.deleted": {
        const previous = stateByCard.get(event.cardId);
        if (previous !== undefined) {
          counts[previous] -= 1;
          stateByCard.delete(event.cardId);
        }
        break;
      }
      default:
        break;
    }

    if (index !== undefined) {
      // Provisional end-of-day: a later event on the same date overwrites it.
      series[index]!.states = { ...counts };
    }
  }

  for (let index = filledThrough + 1; index < series.length; index += 1) {
    series[index]!.states = { ...counts };
  }
  for (const day of series) {
    day.created = createdByDate.get(day.date) ?? 0;
    day.done = doneByDate.get(day.date)?.size ?? 0;
  }

  let previousCreated = 0;
  let previousDone = 0;
  for (const [date, created] of createdByDate) {
    if (date >= previousFrom && date <= previousTo) previousCreated += created;
  }
  for (const [date, done] of doneByDate) {
    if (date >= previousFrom && date <= previousTo) previousDone += done.size;
  }

  const projectFilter = normalizeProjectFilter(options.project);
  const pulseRange = resolvePulseRange(options, now);
  return {
    days,
    timeZone,
    project: projectFilter,
    from,
    to,
    series,
    states: countsOf(options.cards),
    projects: projectSummaries(options.cards),
    previous: {
      from: previousFrom,
      to: previousTo,
      created: previousCreated,
      done: previousDone,
    },
    aging: ageCards(options.cards, lastMove, now, timeZone),
    cycle: cycleTime(doneInWindow, createdTs),
    live: buildLiveStatus(
      options.events,
      options.cards,
      projectFilter,
      options.liveAgents,
      options.runtimeMeta,
    ),
    last24h: rolling24h(
      options.events,
      options.cards,
      timeZone,
      projectFilter,
      pulseRange.start,
      pulseRange.end,
    ),
    runtimeSeries: runtimeSeriesOf(
      options.runtimeSamples ?? [],
      pulseRange.start,
      pulseRange.end,
      projectFilter,
    ),
  };
}

function runtimeSeriesOf(
  samples: readonly RuntimeAgentCountSample[],
  startMs: number,
  endMs: number,
  projectFilter: string | null,
): RuntimeAgentSeries {
  // Same timestamp twice: the later record wins. This is the only dedupe the
  // store promises; old samples outside the pulse window never reach the chart.
  const byTime = new Map<number, { missing: boolean; running: number }>();
  for (const sample of samples) {
    const time = Date.parse(sample.ts);
    if (!Number.isFinite(time) || time < startMs || time > endMs) continue;
    if (sample.missing === true) {
      byTime.set(time, { missing: true, running: 0 });
      continue;
    }
    let running = 0;
    if (projectFilter === null) {
      for (const count of Object.values(sample.running)) {
        if (Number.isFinite(count) && count > 0) running += count;
      }
    } else {
      // Own properties only: a project called `constructor` must not resolve
      // to Object.prototype's constructor.
      const count = Object.prototype.hasOwnProperty.call(
        sample.running,
        projectFilter,
      )
        ? sample.running[projectFilter]
        : undefined;
      if (typeof count === "number" && Number.isFinite(count) && count > 0) {
        running = count;
      }
    }
    byTime.set(time, {
      missing: false,
      running: Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(running)),
    });
  }
  const ordered = [...byTime.entries()]
    .sort(([left], [right]) => left - right)
    .map(([time, value]) => ({
      ts: new Date(time).toISOString(),
      missing: value.missing,
      running: value.running,
    }));
  if (ordered.length === 0) {
    return { segments: [], intervalMs: RUNTIME_AGENT_SAMPLE_INTERVAL_MS };
  }
  // One missed tick is 60s, already beyond this tolerance, so a short gap
  // cannot be bridged by a line. Only ordinary cadence jitter stays joined.
  const gapMs = RUNTIME_AGENT_SAMPLE_INTERVAL_MS * 1.5;
  const runs: RuntimeAgentSeriesPoint[][] = [];
  let current: RuntimeAgentSeriesPoint[] | undefined;
  let previousAt: number | null = null;
  for (const point of ordered) {
    const at = Date.parse(point.ts);
    if (point.missing) {
      // An explicit gap always ends the current run, even if the next real
      // sample lands inside the jitter tolerance.
      current = undefined;
      previousAt = null;
      continue;
    }
    if (
      current !== undefined &&
      previousAt !== null &&
      at - previousAt <= gapMs
    ) {
      current.push({ ts: point.ts, running: point.running });
    } else {
      current = [{ ts: point.ts, running: point.running }];
      runs.push(current);
    }
    previousAt = at;
  }
  return {
    segments: downsampleRuntimeRuns(runs, RUNTIME_SERIES_MAX_POINTS),
    intervalMs: RUNTIME_AGENT_SAMPLE_INTERVAL_MS,
  };
}

/**
 * Keep the chart under its point budget without merging separate runs. Each
 * run gets one point first, then the remaining budget is shared by length.
 */
function downsampleRuntimeRuns(
  runs: readonly RuntimeAgentSeriesPoint[][],
  maxPoints: number,
): readonly (readonly RuntimeAgentSeriesPoint[])[] {
  const total = runs.reduce((sum, run) => sum + run.length, 0);
  if (total <= maxPoints) return runs;
  if (runs.length >= maxPoints) {
    // Extreme fragmentation (fewer than one point per run): thin whole runs
    // evenly rather than lying about their continuity.
    const step = runs.length / maxPoints;
    return Array.from({ length: maxPoints }, (_, index) => {
      const runIndex = Math.min(runs.length - 1, Math.round(index * step));
      const run = runs[runIndex]!;
      return [run[run.length - 1]!];
    });
  }
  const extraBudget = maxPoints - runs.length;
  const extras = runs.map((run) => run.length - 1);
  const totalExtras = extras.reduce((sum, extra) => sum + extra, 0);
  return runs.map((run, index) => {
    const extra = Math.floor(
      (extraBudget * (extras[index] ?? 0)) / Math.max(1, totalExtras),
    );
    return downsampleRuntimePoints(run, Math.min(run.length, 1 + extra));
  });
}

/** Largest-Triangle-Three-Buckets: keeps peaks and endpoints at chart scale. */
function downsampleRuntimePoints(
  points: readonly RuntimeAgentSeriesPoint[],
  threshold: number,
): readonly RuntimeAgentSeriesPoint[] {
  const length = points.length;
  if (threshold >= length || threshold <= 0) return points;
  if (threshold === 1) return [points[0]!];
  if (threshold === 2) return [points[0]!, points[length - 1]!];
  const times = points.map((point) => Date.parse(point.ts));
  const sampled: RuntimeAgentSeriesPoint[] = [points[0]!];
  const bucketSize = (length - 2) / (threshold - 2);
  let anchor = 0;
  for (let index = 0; index < threshold - 2; index += 1) {
    let averageTime = 0;
    let averageRunning = 0;
    let count = 0;
    const averageStart = Math.floor((index + 1) * bucketSize) + 1;
    const averageEnd = Math.min(
      Math.floor((index + 2) * bucketSize) + 1,
      length,
    );
    for (let cursor = averageStart; cursor < averageEnd; cursor += 1) {
      averageTime += times[cursor]!;
      averageRunning += points[cursor]!.running;
      count += 1;
    }
    if (count === 0) {
      averageTime = times[length - 1]!;
      averageRunning = points[length - 1]!.running;
      count = 1;
    }
    averageTime /= count;
    averageRunning /= count;
    const rangeStart = Math.floor(index * bucketSize) + 1;
    const rangeEnd = Math.min(
      Math.floor((index + 1) * bucketSize) + 1,
      length - 1,
    );
    let chosen = Math.min(rangeStart, length - 2);
    let largestArea = -1;
    for (let cursor = rangeStart; cursor < rangeEnd; cursor += 1) {
      const area = Math.abs(
        (times[anchor]! - averageTime) *
          (points[cursor]!.running - points[anchor]!.running) -
          (times[anchor]! - times[cursor]!) *
            (averageRunning - points[anchor]!.running),
      );
      if (area > largestArea) {
        largestArea = area;
        chosen = cursor;
      }
    }
    sampled.push(points[chosen]!);
    anchor = chosen;
  }
  sampled.push(points[length - 1]!);
  return sampled;
}

function resolvePulseRange(
  options: BuildInsightsOptions,
  now: Date,
): { start: number; end: number } {
  const hasFrom = options.pulseFrom !== undefined;
  const hasTo = options.pulseTo !== undefined;
  if (hasFrom !== hasTo) {
    throw new RangeError("pulseFrom and pulseTo must be supplied together");
  }
  const parsedFrom = hasFrom
    ? parseStrictIsoTimestamp(options.pulseFrom)
    : undefined;
  const parsedTo = hasTo ? parseStrictIsoTimestamp(options.pulseTo) : undefined;
  if ((hasFrom && parsedFrom === null) || (hasTo && parsedTo === null)) {
    throw new RangeError("pulse range must contain valid ISO timestamps");
  }
  const end = parsedTo ?? now.getTime();
  const start = parsedFrom ?? end - DAY_MS;
  if (start >= end) throw new RangeError("pulseFrom must be before pulseTo");
  if (end > now.getTime()) {
    throw new RangeError("pulseTo cannot be in the future");
  }
  if (end - start > 366 * DAY_MS) {
    throw new RangeError("pulse range cannot exceed 366 days");
  }
  return { start, end };
}

const MODEL_LABELS: Record<ModelFamily, string> = {
  gemini: "Gemini",
  deepseek: "DeepSeek",
  step: "Step",
  gpt: "GPT",
  claude: "Claude",
  other: "Other",
};

const MODEL_ORDER: readonly ModelFamily[] = [
  "gemini",
  "deepseek",
  "step",
  "gpt",
  "claude",
  "other",
];

export function classifyModelFamily(
  model: string | null | undefined,
  actorName?: string | null,
): ModelFamily {
  const probe = `${model ?? ""} ${actorName ?? ""}`.toLowerCase();
  if (probe.includes("gemini")) return "gemini";
  if (/(?:^|[/\s_-])step[-_ ]?\d/u.test(probe)) return "step";
  if (probe.includes("deepseek")) return "deepseek";
  if (
    probe.includes("gpt") ||
    probe.includes("codex") ||
    /\bo[134](-|\b)/u.test(probe)
  ) {
    return "gpt";
  }
  if (probe.includes("claude")) return "claude";
  return "other";
}

function normalizeProjectFilter(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? null : trimmed;
}

function matchesProject(
  cardProject: string | null,
  filter: string | null,
): boolean {
  if (filter === null) return true;
  if (filter === "__none__") return cardProject === null;
  return cardProject === filter;
}

function eventModelOf(event: Event): string | null {
  const fromPayload = event.payload.model;
  if (typeof fromPayload === "string" && fromPayload.trim() !== "") {
    return fromPayload.trim();
  }
  const fromActor = event.actor.model;
  if (typeof fromActor === "string" && fromActor.trim() !== "") {
    return fromActor.trim();
  }
  return null;
}

function projectFromPath(
  cwd: string | null | undefined,
  knownProjects: ReadonlySet<string>,
): string | null {
  if (!cwd || knownProjects.size === 0) return null;
  const segments = cwd.split(/[\\/]+/);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]?.trim().toLowerCase();
    if (!seg) continue;
    if (knownProjects.has(seg)) return seg;
    const base = seg.endsWith("-wt") ? seg.slice(0, -3) : seg;
    if (base !== seg && knownProjects.has(base)) return base;
    const alias = PROJECT_ALIASES.get(base);
    // An exact project always wins; the old checkout name only maps when the
    // board has moved to the new one and no longer has the old slug.
    if (
      alias !== undefined &&
      knownProjects.has(alias) &&
      !knownProjects.has(base)
    ) {
      return alias;
    }
  }
  return null;
}

/** Old checkout names that belong to a project after it was renamed. */
const PROJECT_ALIASES: ReadonlyMap<string, string> = new Map([
  ["using-kanban", "kanbanplus"],
]);

function knownProjectsOf(cards: readonly Pick<Card, "project">[]): Set<string> {
  const knownProjects = new Set<string>();
  for (const card of cards) {
    if (card.project) knownProjects.add(card.project.toLowerCase());
  }
  return knownProjects;
}

function runtimeAgentProject(
  agent: LiveAgentSample,
  knownProjects: ReadonlySet<string>,
): string | null {
  const explicit = agent.project?.trim().toLowerCase();
  if (explicit) {
    const alias = PROJECT_ALIASES.get(explicit);
    if (
      alias !== undefined &&
      knownProjects.has(alias) &&
      !knownProjects.has(explicit)
    ) {
      return alias;
    }
    return explicit;
  }
  return projectFromPath(agent.cwd, knownProjects);
}

/**
 * Running agents grouped the same way `buildLiveStatus` scopes them.
 *
 * This is the sampling side of the runtime history: it deliberately excludes
 * idle orchestrators (runningAgents does too) and counts each (source, id)
 * once. The server calls it at every sample; tests pin it to live.runningAgents.
 */
export function summarizeRunningAgentsByProject(
  agents: readonly LiveAgentSample[],
  cards: readonly Pick<Card, "project">[],
): Record<string, number> {
  const knownProjects = knownProjectsOf(cards);
  const unique = new Map<string, LiveAgentSample>();
  for (const agent of agents) {
    const key = JSON.stringify([agent.source ?? "", agent.id]);
    if (!unique.has(key)) unique.set(key, agent);
  }
  // A Map avoids prototype-key hazards (a project named `constructor`); the
  // final Object.fromEntries only creates own properties.
  const counts = new Map<string, number>();
  for (const agent of unique.values()) {
    if (agent.status === "idle") continue;
    const project = runtimeAgentProject(agent, knownProjects) ?? "__none__";
    counts.set(project, (counts.get(project) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

function buildLiveStatus(
  sourceEvents: readonly Event[],
  cards: readonly Card[],
  projectFilter: string | null,
  liveAgents?: readonly LiveAgentSample[],
  runtimeMeta?: InsightsRuntimeMeta,
): InsightsLive {
  const scoped = cards.filter((card) =>
    matchesProject(card.project, projectFilter),
  );
  let doing = 0;
  let review = 0;
  let todo = 0;
  for (const card of scoped) {
    if (card.state === "doing") doing += 1;
    else if (card.state === "review") review += 1;
    else if (card.state === "todo") todo += 1;
  }

  if (liveAgents !== undefined) {
    const knownProjects = knownProjectsOf(cards);
    const byFamily = new Map<ModelFamily, number>();
    const bySourceAndId = new Map<string, LiveAgentSample>();
    const childrenByParent = new Map<string, string[]>();
    const keyOf = (agent: LiveAgentSample) =>
      JSON.stringify([agent.source ?? "", agent.id]);
    const parentKeyFor = (parentId: string, source: string | undefined) =>
      JSON.stringify([source ?? "", parentId]);
    for (const agent of liveAgents) {
      const key = keyOf(agent);
      if (bySourceAndId.has(key)) continue;
      bySourceAndId.set(key, agent);
    }
    // Parent links are ordered arbitrarily in snapshots, so index all ids first.
    for (const agent of bySourceAndId.values()) {
      if (!agent.parentId) continue;
      const parentKey = parentKeyFor(agent.parentId, agent.source);
      if (!bySourceAndId.has(parentKey)) continue;
      const siblings = childrenByParent.get(parentKey) ?? [];
      siblings.push(keyOf(agent));
      childrenByParent.set(parentKey, siblings);
    }
    const hasRunningDescendant = new Set<string>();
    for (const agent of bySourceAndId.values()) {
      if (agent.status === "idle") continue;
      const visited = new Set<string>([keyOf(agent)]);
      let parentId = agent.parentId;
      while (parentId) {
        const parentKey = parentKeyFor(parentId, agent.source);
        if (visited.has(parentKey) || !childrenByParent.has(parentKey)) break;
        visited.add(parentKey);
        hasRunningDescendant.add(parentKey);
        parentId = bySourceAndId.get(parentKey)?.parentId;
      }
    }
    let mainAgents = 0;
    let subagents = 0;
    let idleAgents = 0;
    let runningAgents = 0;
    let orchestratingAgents = 0;
    for (const agent of bySourceAndId.values()) {
      const agentProject = runtimeAgentProject(agent, knownProjects);
      if (!matchesProject(agentProject, projectFilter)) continue;
      const idle = agent.status === "idle";
      if (
        idle &&
        !(agent.kind === "main" && hasRunningDescendant.has(keyOf(agent)))
      ) {
        idleAgents += 1;
        continue;
      }
      if (idle) orchestratingAgents += 1;
      else runningAgents += 1;
      if (agent.kind === "subagent") subagents += 1;
      else mainAgents += 1;
      const family = classifyModelFamily(agent.model, agent.id);
      byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
    }
    const models: LiveModelCount[] = [...byFamily.entries()]
      .map(([family, count]) => ({
        family,
        label: MODEL_LABELS[family],
        agents: count,
        cards: 0,
      }))
      .sort(
        (a, b) =>
          b.agents - a.agents ||
          MODEL_ORDER.indexOf(a.family) - MODEL_ORDER.indexOf(b.family),
      );
    const runtimeSources =
      runtimeMeta?.sources !== undefined
        ? [
            ...new Set(
              runtimeMeta.sources
                .map((source) => source.trim())
                .filter(
                  (source) =>
                    source !== "" && source !== "runtime" && source !== "board",
                ),
            ),
          ].sort()
        : [
            ...new Set(
              liveAgents
                .map((agent) =>
                  typeof agent.source === "string" ? agent.source.trim() : "",
                )
                .filter(
                  (source) =>
                    source !== "" && source !== "runtime" && source !== "board",
                ),
            ),
          ].sort();
    const runtimeState =
      runtimeMeta?.state ?? (liveAgents.length === 0 ? "empty" : "ok");
    return {
      doing,
      review,
      todo,
      activeAgents: runningAgents + orchestratingAgents,
      runningAgents,
      orchestratingAgents,
      mainAgents,
      subagents,
      idleAgents,
      source: "runtime",
      models,
      sources: runtimeSources,
      runtimeState,
      ...(runtimeMeta?.updatedAt !== undefined
        ? { updatedAt: runtimeMeta.updatedAt }
        : {}),
      ...(runtimeMeta?.expiresAt !== undefined
        ? { expiresAt: runtimeMeta.expiresAt }
        : {}),
      ...(runtimeMeta?.ttlMs !== undefined ? { ttlMs: runtimeMeta.ttlMs } : {}),
    };
  }

  // Track the latest model and actor seen per card so active Doing cards
  // report real model families when recorded by CLI / /kb-loop / DSH.
  const latestByCard = new Map<
    number,
    { actor: Actor; model: string | null }
  >();
  const sorted = [...sourceEvents].sort((a, b) => a.id - b.id);
  for (const event of sorted) {
    const model = eventModelOf(event);
    const prev = latestByCard.get(event.cardId);
    latestByCard.set(event.cardId, {
      actor: event.actor,
      model: model ?? prev?.model ?? null,
    });
  }

  const agentsByFamily = new Map<ModelFamily, Set<string>>();
  const cardsByFamily = new Map<ModelFamily, number>();
  const activeSet = new Set<string>();

  for (const card of scoped) {
    if (card.state !== "doing") continue;
    const latest = latestByCard.get(card.id);
    const identity = card.assignee ?? latest?.actor.name ?? `card-${card.id}`;
    const family = classifyModelFamily(latest?.model, identity);
    activeSet.add(`${family}:${identity}`);
    const set = agentsByFamily.get(family) ?? new Set<string>();
    set.add(identity);
    agentsByFamily.set(family, set);
    cardsByFamily.set(family, (cardsByFamily.get(family) ?? 0) + 1);
  }

  const models: LiveModelCount[] = [...agentsByFamily.entries()]
    .map(([family, set]) => ({
      family,
      label: MODEL_LABELS[family],
      agents: set.size,
      cards: cardsByFamily.get(family) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.agents - a.agents ||
        MODEL_ORDER.indexOf(a.family) - MODEL_ORDER.indexOf(b.family),
    );

  return {
    doing,
    review,
    todo,
    activeAgents: activeSet.size,
    runningAgents: activeSet.size,
    orchestratingAgents: 0,
    mainAgents: 0,
    subagents: activeSet.size,
    idleAgents: 0,
    source: "board",
    models,
  };
}

function classifyTransitionAction(
  from: CardState,
  to: CardState,
  rawAction: unknown,
): TransitionAction {
  if (to === "done" || rawAction === "done") return "done";
  if (to === "review" || rawAction === "review") return "review";
  if (rawAction === "claim" || (from !== "doing" && to === "doing")) {
    return "claim";
  }
  return "move";
}

function rolling24h(
  sourceEvents: readonly Event[],
  cards: readonly Card[],
  timeZone: string,
  projectFilter: string | null = null,
  start: number,
  end: number,
): InsightsLast24h {
  const hourMs = 3_600_000;
  const previousStart = start - (end - start);
  const hourFormatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const hourly: Array<{
    start: string;
    label: string;
    created: number;
    done: number;
    moved: number;
  }> = Array.from(
    { length: Math.max(1, Math.ceil((end - start) / hourMs)) },
    (_, index) => {
      const instant = new Date(start + index * hourMs);
      return {
        start: instant.toISOString(),
        label: hourFormatter.format(instant),
        created: 0,
        done: 0,
        moved: 0,
      };
    },
  );
  const currentCards = new Map(cards.map((card) => [card.id, card]));
  const active = new Set<number>();
  const done = new Map<number, { ts: string; actor: string }>();
  const previousDone = new Map<number, string>();
  const humans = new Set<string>();
  const agents = new Set<string>();
  let created = 0;
  let previousCreated = 0;
  let transitions = 0;
  const projectActive = new Map<string | null, Set<number>>();
  const projectDone = new Map<string | null, Set<number>>();
  const transitionsList: TransitionPoint[] = [];

  // Fold card project & title across the log so deleted cards keep attribution.
  const titleByCard = new Map<number, string>();
  const projectByCard = new Map<number, string | null>();
  for (const card of cards) {
    titleByCard.set(card.id, card.title);
    projectByCard.set(card.id, card.project);
  }
  for (const event of sourceEvents) {
    if (event.type === "card.created") {
      if (
        !titleByCard.has(event.cardId) &&
        typeof event.payload.title === "string"
      ) {
        titleByCard.set(event.cardId, event.payload.title);
      }
      if (!projectByCard.has(event.cardId)) {
        projectByCard.set(
          event.cardId,
          typeof event.payload.project === "string"
            ? event.payload.project
            : null,
        );
      }
    }
  }

  // The daily replay above needs the whole log; this second linear fold is
  // deliberately limited to the 48 hours that can affect this snapshot.
  const events = sourceEvents
    .filter((event) => {
      const ts = Date.parse(event.ts);
      return ts >= previousStart && ts <= end;
    })
    .sort((a, b) => a.id - b.id);
  for (const event of events) {
    const ts = Date.parse(event.ts);
    const inWindow = ts >= start;
    const bucket = inWindow
      ? hourly[Math.min(hourly.length - 1, Math.floor((ts - start) / hourMs))]
      : undefined;
    const project =
      currentCards.get(event.cardId)?.project ??
      projectByCard.get(event.cardId) ??
      null;
    const matches = matchesProject(project, projectFilter);
    if (event.type === "card.created") {
      if (inWindow) {
        addProject(projectActive, project, event.cardId);
        if (matches) {
          created += 1;
          active.add(event.cardId);
          if (bucket) bucket.created += 1;
          addActor(event.actor, humans, agents);
        }
      } else if (matches) {
        previousCreated += 1;
      }
    } else if (event.type === "card.moved") {
      const from = event.payload.from;
      const to = event.payload.to;
      if (from === to) continue;
      if (inWindow) {
        addProject(projectActive, project, event.cardId);
        if (to === "done") {
          addProject(projectDone, project, event.cardId);
        }
        if (matches) {
          transitions += 1;
          active.add(event.cardId);
          if (bucket) bucket.moved += 1;
          addActor(event.actor, humans, agents);
          if (to === "done") {
            done.set(event.cardId, { ts: event.ts, actor: event.actor.name });
          }
          if (
            typeof from === "string" &&
            typeof to === "string" &&
            STATES.has(from) &&
            STATES.has(to)
          ) {
            transitionsList.push({
              id: event.id,
              cardId: event.cardId,
              title:
                currentCards.get(event.cardId)?.title ??
                titleByCard.get(event.cardId) ??
                `#${event.cardId}`,
              project,
              from: from as CardState,
              to: to as CardState,
              action: classifyTransitionAction(
                from as CardState,
                to as CardState,
                event.payload.action,
              ),
              actor: event.actor.name,
              model: eventModelOf(event),
              ts: event.ts,
            });
          }
        }
      } else if (matches) {
        if (to === "done") previousDone.set(event.cardId, event.ts);
      }
    }
  }
  // A reopened card's latest completion wins both the total's hour and the
  // recent-wins timestamp, while a currently open card is excluded from wins.
  for (const completion of done.values()) {
    const index = Math.min(
      hourly.length - 1,
      Math.floor((Date.parse(completion.ts) - start) / hourMs),
    );
    const bucket = hourly[index];
    if (bucket) bucket.done += 1;
  }
  const peak = hourly.reduce(
    (best, hour) => (hour.done > (best?.done ?? 0) ? hour : best),
    null as (typeof hourly)[number] | null,
  );
  const projects = [
    ...new Set([...projectActive.keys(), ...projectDone.keys()]),
  ]
    .map((project) => ({
      project,
      done: projectDone.get(project)?.size ?? 0,
      active: projectActive.get(project)?.size ?? 0,
    }))
    .sort(
      (a, b) =>
        b.done - a.done ||
        b.active - a.active ||
        (a.project ?? "").localeCompare(b.project ?? ""),
    )
    .slice(0, 6);
  const recentWins = [...done.entries()]
    .filter(([cardId]) => currentCards.get(cardId)?.state === "done")
    .map(([cardId, completion]) => {
      const card = currentCards.get(cardId)!;
      return {
        id: cardId,
        title: card.title,
        project: card.project,
        actor: completion.actor,
        doneAt: completion.ts,
      };
    })
    .sort((a, b) => Date.parse(b.doneAt) - Date.parse(a.doneAt) || b.id - a.id)
    .slice(0, 8);
  return {
    from: new Date(start).toISOString(),
    to: new Date(end).toISOString(),
    done: done.size,
    created,
    net: done.size - created,
    transitions,
    activeCards: active.size,
    previous: {
      done: previousDone.size,
      created: previousCreated,
    },
    actors: { humans: humans.size, agents: agents.size },
    peakHour:
      peak && peak.done > 0 ? { label: peak.label, done: peak.done } : null,
    hourly,
    projects,
    recentWins,
    transitionsList: transitionsList.slice(-400),
  };
}

function addProject(
  target: Map<string | null, Set<number>>,
  project: string | null,
  cardId: number,
): void {
  const ids = target.get(project) ?? new Set<number>();
  ids.add(cardId);
  target.set(project, ids);
}

function addActor(
  actor: Actor,
  humans: Set<string>,
  agents: Set<string>,
): void {
  (actor.type === "agent" ? agents : humans).add(actor.name);
}

function countsOf(cards: readonly Card[]): StateCounts {
  const counts = zeroCounts();
  for (const card of cards) counts[card.state] += 1;
  return counts;
}

/**
 * Per-project counts, most active first.
 *
 * The no-project bucket is included when it is non-empty — a card without a
 * project is invisible to every project filter, and an operator needs to see
 * that bucket before wondering where the missing cards went.
 */
function projectSummaries(cards: readonly Card[]): ProjectSummary[] {
  const summaries = new Map<string | null, ProjectSummary>();
  for (const card of cards) {
    const key = card.project ?? null;
    const current =
      summaries.get(key) ??
      ({
        project: key,
        someday: 0,
        todo: 0,
        doing: 0,
        review: 0,
        done: 0,
      } satisfies ProjectSummary);
    summaries.set(key, { ...current, [card.state]: current[card.state] + 1 });
  }
  const open = (summary: ProjectSummary): number =>
    summary.someday + summary.todo + summary.doing + summary.review;
  return [...summaries.values()].sort((a, b) => {
    const diff = open(b) - open(a);
    if (diff !== 0) return diff;
    if (a.done !== b.done) return b.done - a.done;
    // Named projects before the no-project bucket, then alphabetically.
    if (a.project === null) return 1;
    if (b.project === null) return -1;
    return a.project.localeCompare(b.project);
  });
}

function ageCards(
  cards: readonly Card[],
  lastMove: ReadonlyMap<number, { state: CardState; ts: string }>,
  now: Date,
  timeZone: string,
): Insights["aging"] {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const counts = { doing: 0, review: 0 };
  const stale = { doing: 0, review: 0 };
  const entries: StuckCard[] = [];

  for (const card of cards) {
    if (card.state !== "doing" && card.state !== "review") continue;
    const moved = lastMove.get(card.id);
    const since = moved?.state === card.state ? moved.ts : card.createdAt;
    const elapsed = (now.getTime() - Date.parse(since)) / DAY_MS;
    const days = Number.isFinite(elapsed)
      ? Math.max(0, Math.floor(elapsed))
      : 0;
    counts[card.state] += 1;
    if (days < STUCK_DAYS[card.state]) continue;
    stale[card.state] += 1;
    entries.push({
      id: card.id,
      title: card.title,
      project: card.project,
      state: card.state,
      assignee: card.assignee,
      since,
      sinceDate: dateInZone(since, timeZone),
      // The age itself is elapsed time, not a calendar fact — the date beside
      // it is the zone-aware half.
      days,
    });
  }

  entries.sort((a, b) => b.days - a.days || a.id - b.id);

  let blocked = 0;
  for (const card of cards) {
    if (!isOpen(card.state)) continue;
    // The same rule the board uses: an upstream that is missing or unfinished
    // is a real blocker; a finished one is just history on the card.
    const waiting = card.blockedBy.some((id) => {
      const upstream = byId.get(id);
      return upstream === undefined || upstream.state !== "done";
    });
    if (waiting) blocked += 1;
  }

  return {
    cards: entries.slice(0, STUCK_LIMIT),
    blocked,
    counts,
    stale,
    thresholds: STUCK_DAYS,
  };
}

function cycleTime(
  doneInWindow: ReadonlyMap<number, string>,
  createdTs: ReadonlyMap<number, string>,
): CycleTime | null {
  const samples: number[] = [];
  for (const [cardId, doneTs] of doneInWindow) {
    const created = createdTs.get(cardId);
    if (created === undefined) continue;
    const start = Date.parse(created);
    const end = Date.parse(doneTs);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    // A clock that went backwards is not a negative cycle time.
    samples.push(Math.max(0, (end - start) / DAY_MS));
  }
  if (samples.length === 0) return null;
  samples.sort((a, b) => a - b);
  return {
    completed: samples.length,
    medianDays: round2(percentile(samples, 50)),
    p85Days: round2(percentile(samples, 85)),
  };
}
