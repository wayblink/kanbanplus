import { describe, expect, it } from "vitest";
import {
  RUNTIME_AGENT_SAMPLE_INTERVAL_MS,
  RUNTIME_SERIES_MAX_POINTS,
  buildInsights,
  summarizeRunningAgentsByProject,
  type LiveAgentSample,
  type RuntimeAgentCountSample,
} from "../src/insights.js";
import type { Card } from "../src/types.js";

const NOW = new Date("2026-06-01T21:00:00.000Z");
const START_MS = Date.parse("2026-06-01T10:00:00.000Z");
const RANGE_MS = 2 * 3_600_000;

function iso(offsetMs: number): string {
  return new Date(START_MS + offsetMs).toISOString();
}

function sample(
  offsetMs: number,
  running: Record<string, number>,
): RuntimeAgentCountSample {
  return { ts: iso(offsetMs), running };
}

function series(
  samples: readonly RuntimeAgentCountSample[],
  project: string | null = null,
) {
  return buildInsights({
    events: [],
    cards: [],
    now: NOW,
    pulseFrom: iso(0),
    pulseTo: iso(RANGE_MS),
    project,
    runtimeSamples: samples,
  }).runtimeSeries;
}

/** The selected window's counts, flattened for compact assertions. */
function shape(input: ReturnType<typeof series>) {
  return input.segments.map((segment) => segment.map((p) => p.running));
}

describe("runtime agent series", () => {
  it("is empty without samples instead of inventing zeroes", () => {
    expect(series([])).toEqual({
      segments: [],
      intervalMs: RUNTIME_AGENT_SAMPLE_INTERVAL_MS,
    });
  });

  it("keeps only samples inside the pulse window and scopes them by project", () => {
    const samples = [
      sample(-30_000, { web: 99 }),
      sample(0, { web: 2, api: 1, __none__: 1 }),
      sample(30_000, { web: 3, api: 1, __none__: 1 }),
      sample(RANGE_MS, { web: 1 }),
      sample(RANGE_MS + 30_000, { web: 99 }),
    ];
    // The 2h hole is a gap, not a straight line between 10:00:30 and 12:00.
    expect(shape(series(samples))).toEqual([[4, 5], [1]]);
    expect(shape(series(samples, "web"))).toEqual([[2, 3], [1]]);
    expect(shape(series(samples, "api"))).toEqual([[1, 1], [0]]);
    expect(shape(series(samples, "__none__"))).toEqual([[1, 1], [0]]);
    // A sampled project that has no running agents at an instant is a real
    // zero; it is not the same state as having no sample at all.
    expect(shape(series(samples, "ghost"))).toEqual([[0, 0], [0]]);
  });

  it("breaks the line where sampling stopped, and tolerates cadence jitter", () => {
    const samples = [
      sample(0, { web: 1 }),
      sample(30_000, { web: 2 }),
      sample(60_000, { web: 3 }),
      // Up to half a cadence of jitter (45s) still belongs to the run.
      sample(105_000, { web: 4 }),
      sample(135_000, { web: 5 }),
      // One missed 30s tick is a 60s hole: never a straight line across it.
      sample(195_000, { web: 6 }),
      sample(225_000, { web: 7 }),
    ];
    expect(shape(series(samples))).toEqual([
      [1, 2, 3, 4, 5],
      [6, 7],
    ]);
    for (const segment of series(samples).segments) {
      const times = segment.map((p) => Date.parse(p.ts));
      expect(times).toEqual([...times].sort((a, b) => a - b));
    }
  });

  it("breaks on an explicit gap marker even when timestamps are close", () => {
    const samples: RuntimeAgentCountSample[] = [
      sample(0, { web: 1 }),
      { ts: iso(30_000), running: {}, missing: true },
      sample(45_000, { web: 2 }),
    ];
    // Without the marker 45s is within the jitter tolerance; the marker is
    // authoritative and must split the run.
    expect(shape(series(samples))).toEqual([[1], [2]]);
  });

  it("lets the same timestamp appear once, with the later sample winning", () => {
    const result = series([
      sample(0, { web: 1 }),
      sample(0, { web: 7 }),
      sample(30_000, { web: 8 }),
    ]);
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]?.map((p) => p.running)).toEqual([7, 8]);
  });

  it("downsamples long ranges while keeping endpoints and valid values", () => {
    const samples: RuntimeAgentCountSample[] = [];
    for (let index = 0; index < 1000; index += 1) {
      samples.push(sample(index * 30_000, { web: index }));
    }
    const result = buildInsights({
      events: [],
      cards: [],
      now: NOW,
      pulseFrom: iso(0),
      pulseTo: iso(999 * 30_000),
      runtimeSamples: samples,
    }).runtimeSeries;
    expect(result.segments).toHaveLength(1);
    const points = result.segments[0] ?? [];
    expect(points.length).toBeLessThanOrEqual(RUNTIME_SERIES_MAX_POINTS);
    expect(points.length).toBeGreaterThan(2);
    expect(points[0]?.ts).toBe(samples[0]?.ts);
    expect(points[points.length - 1]?.ts).toBe(samples[samples.length - 1]?.ts);
    const times = points.map((p) => Date.parse(p.ts));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    for (const point of points) {
      expect(Number.isInteger(point.running)).toBe(true);
      expect(point.running).toBeGreaterThanOrEqual(0);
      expect(point.running).toBeLessThan(1000);
    }
  });

  it("still stays under the point budget with hundreds of tiny runs", () => {
    const count = 800;
    const startMs = NOW.getTime() - count * 100_000;
    // 100s apart is beyond the 45s gap tolerance, so every sample is its own
    // run. The chart must thin whole runs, never join them with a line.
    const samples = Array.from({ length: count }, (_, index) => ({
      ts: new Date(startMs + index * 100_000).toISOString(),
      running: { web: index % 4 },
    }));
    const result = buildInsights({
      events: [],
      cards: [],
      now: NOW,
      pulseFrom: new Date(startMs).toISOString(),
      pulseTo: new Date(startMs + (count - 1) * 100_000).toISOString(),
      runtimeSamples: samples,
    }).runtimeSeries;
    const points = result.segments.flat();
    expect(points.length).toBeLessThanOrEqual(RUNTIME_SERIES_MAX_POINTS);
    expect(points.length).toBeGreaterThan(0);
    expect(result.segments.every((segment) => segment.length === 1)).toBe(true);
    expect(points[points.length - 1]?.ts).toBe(samples[samples.length - 1]?.ts);
  });

  it("summarizes running agents by project with the same live counts", () => {
    const cards: Array<Pick<Card, "project">> = [{ project: "using-kanban" }];
    const agents: LiveAgentSample[] = [
      {
        id: "a",
        source: "dsh",
        model: null,
        cwd: "/work/foo",
        project: "Web",
        kind: "main",
        status: "running",
      },
      {
        id: "b",
        source: "dsh",
        model: null,
        cwd: "/work/using-kanban-wt/1",
        project: null,
        kind: "subagent",
        status: "running",
        parentId: "c",
      },
      {
        id: "c",
        source: "dsh",
        model: null,
        cwd: "/work/using-kanban-wt/1",
        project: null,
        kind: "main",
        status: "idle",
      },
      {
        id: "d",
        source: "pi",
        model: null,
        cwd: "/work/elsewhere",
        project: null,
        kind: "main",
        status: "running",
      },
      // A duplicated (source, id) must only be counted once, like buildInsights.
      {
        id: "a",
        source: "dsh",
        model: null,
        cwd: "/work/foo",
        project: "Web",
        kind: "main",
        status: "running",
      },
    ];
    expect(summarizeRunningAgentsByProject(agents, cards)).toEqual({
      web: 1,
      "using-kanban": 1,
      __none__: 1,
    });
    const card: Card = {
      id: 1,
      title: "card 1",
      body: null,
      state: "todo",
      assignee: null,
      reviewer: null,
      project: "using-kanban",
      subproject: null,
      priority: "normal",
      blockedBy: [],
      blocks: [],
      parent: null,
      children: [],
      mergedInto: null,
      notes: [],
      createdBy: "jyxc",
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T10:00:00.000Z",
      revision: 1,
    };
    const live = buildInsights({
      events: [],
      cards: [card],
      liveAgents: agents,
      now: NOW,
    }).live;
    expect(live.runningAgents).toBe(3);
    expect(live.orchestratingAgents).toBe(1);
    expect(
      Object.values(summarizeRunningAgentsByProject(agents, cards)).reduce(
        (sum, count) => sum + count,
        0,
      ),
    ).toBe(live.runningAgents);
  });

  it("buckets projects with prototype-like names without dropping samples", () => {
    const cards: Array<Pick<Card, "project">> = [{ project: "constructor" }];
    const agents: LiveAgentSample[] = [
      {
        id: "a",
        source: "dsh",
        model: null,
        cwd: "/work/constructor",
        project: null,
        kind: "main",
        status: "running",
      },
      {
        id: "b",
        source: "dsh",
        model: null,
        cwd: "/work/misc",
        project: "constructor",
        kind: "main",
        status: "running",
      },
    ];
    const running = summarizeRunningAgentsByProject(agents, cards);
    expect(Object.prototype.hasOwnProperty.call(running, "constructor")).toBe(
      true,
    );
    expect(running).toEqual({ constructor: 2 });
    const result = series(
      [sample(0, { constructor: 2 }), sample(30_000, { constructor: 1 })],
      "constructor",
    );
    expect(shape(result)).toEqual([[2, 1]]);
  });

  it("maps the using-kanban checkout alias to kanbanplus", () => {
    const cards: Array<Pick<Card, "project">> = [{ project: "kanbanplus" }];
    const agents: LiveAgentSample[] = [
      {
        id: "a",
        source: "dsh",
        model: null,
        cwd: "/work/using-kanban",
        project: null,
        kind: "main",
        status: "running",
      },
      {
        id: "b",
        source: "dsh",
        model: null,
        cwd: "/work/using-kanban-wt/3937",
        project: null,
        kind: "main",
        status: "running",
      },
      {
        id: "c",
        source: "dsh",
        model: null,
        cwd: "/work/misc",
        project: "using-kanban",
        kind: "main",
        status: "running",
      },
    ];
    expect(summarizeRunningAgentsByProject(agents, cards)).toEqual({
      kanbanplus: 3,
    });
    // When the old slug still exists it wins exactly; the alias does not
    // steal worktrees from a project that kept its old name.
    expect(
      summarizeRunningAgentsByProject(agents, [
        { project: "using-kanban" },
        { project: "kanbanplus" },
      ]),
    ).toEqual({ "using-kanban": 3 });
  });
});
