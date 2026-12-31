import { describe, expect, it } from "vitest";
import {
  addDays,
  buildInsights,
  dateInZone,
  parseStrictIsoTimestamp,
  percentile,
} from "../src/insights.js";
import type { Actor, Card, Event, EventType } from "../src/types.js";

const human: Actor = { type: "human", name: "jyxc" };
const NOW = new Date("2026-10-19T12:00:00.000Z");

let nextId = 1;

function event(
  ts: string,
  type: EventType,
  cardId: number,
  payload: Record<string, unknown> = {},
): Event {
  const id = nextId;
  nextId += 1;
  return { id, ts, actor: human, source: "cli", type, cardId, payload };
}

function created(ts: string, cardId: number): Event {
  return event(ts, "card.created", cardId, { title: `card ${cardId}` });
}

function moved(ts: string, cardId: number, from: string, to: string): Event {
  return event(ts, "card.moved", cardId, { from, to, action: "move" });
}

function card(overrides: Partial<Card> & { id: number }): Card {
  return {
    title: `card ${overrides.id}`,
    body: null,
    state: "todo",
    assignee: null,
    reviewer: null,
    project: null,
    subproject: null,
    priority: "normal",
    blockedBy: [],
    blocks: [],
    parent: null,
    children: [],
    mergedInto: null,
    notes: [],
    createdBy: "jyxc",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    revision: 1,
    ...overrides,
  };
}

function at<T>(values: readonly T[], index: number): T {
  return values[index] as T;
}

describe("date bucketing", () => {
  it("uses the caller's zone, not UTC", () => {
    const late = "2026-10-18T23:30:00.000Z";
    expect(dateInZone(late, "UTC")).toBe("2026-10-18");
    expect(dateInZone(late, "Asia/Shanghai")).toBe("2026-10-19");
  });

  it("does calendar arithmetic across month ends", () => {
    expect(addDays("2026-10-01", -1)).toBe("2026-09-30");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

describe("parseStrictIsoTimestamp", () => {
  it("parses explicit-offset timestamps to the same instant", () => {
    expect(parseStrictIsoTimestamp("2026-10-19T12:00:00.000Z")).toBe(
      Date.UTC(2026, 9, 19, 12, 0, 0, 0),
    );
    expect(parseStrictIsoTimestamp("2026-10-19T12:00Z")).toBe(
      Date.UTC(2026, 9, 19, 12, 0, 0, 0),
    );
    expect(parseStrictIsoTimestamp("2026-10-19T20:00:00+08:00")).toBe(
      Date.UTC(2026, 9, 19, 12, 0, 0, 0),
    );
    expect(parseStrictIsoTimestamp("2026-10-19T06:30:00-05:30")).toBe(
      Date.UTC(2026, 9, 19, 12, 0, 0, 0),
    );
    expect(parseStrictIsoTimestamp("2024-02-29T12:00:00.5Z")).toBe(
      Date.UTC(2024, 1, 29, 12, 0, 0, 500),
    );
  });

  it("rejects non-ISO, timezone-less and impossible calendar values", () => {
    for (const value of [
      "0",
      "1",
      "2026-02-30T00:00:00.000Z",
      "2026-13-01T00:00:00.000Z",
      "2026-01-01T25:00:00.000Z",
      "2026-02-29T00:00:00.000Z",
      "2026-04-31T00:00:00.000Z",
      "2026-10-19T12:00:00",
      "2026-10-19",
      "2026-10-19T12:00:00+24:00",
      "2026-10-19T12:00:00+08:60",
      "Mon, 19 Oct 2026 12:00:00 GMT",
      " 2026-10-19T12:00:00.000Z",
    ]) {
      expect(parseStrictIsoTimestamp(value), value).toBeNull();
    }
    expect(parseStrictIsoTimestamp(undefined)).toBeNull();
  });
});

describe("buildInsights", () => {
  it("summarizes a rolling 24 hours with dense local-hour buckets", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-18T11:59:59.000Z", 1),
        created("2026-10-18T12:00:00.000Z", 2),
        moved("2026-10-18T12:30:00.000Z", 2, "todo", "doing"),
        moved("2026-10-18T13:00:00.000Z", 2, "doing", "done"),
        moved("2026-10-18T14:00:00.000Z", 2, "done", "todo"),
        moved("2026-10-18T15:00:00.000Z", 2, "todo", "done"),
        created("2026-10-19T11:00:00.000Z", 3),
      ],
      cards: [
        card({ id: 2, state: "done", project: "web" }),
        card({ id: 3, state: "todo", project: "api" }),
      ],
      days: 7,
      now: NOW,
    });
    expect(insights.last24h).toMatchObject({
      from: "2026-10-18T12:00:00.000Z",
      to: "2026-10-19T12:00:00.000Z",
      created: 2,
      done: 1,
      net: -1,
      transitions: 4,
      activeCards: 2,
      previous: { created: 1, done: 0 },
      actors: { humans: 1, agents: 0 },
      peakHour: { label: "15:00", done: 1 },
    });
    expect(insights.last24h.hourly).toHaveLength(24);
    expect(at(insights.last24h.hourly, 0)).toMatchObject({
      label: "12:00",
      created: 1,
      done: 0,
      moved: 1,
    });
    expect(at(insights.last24h.hourly, 3)).toMatchObject({
      label: "15:00",
      created: 0,
      done: 1,
      moved: 1,
    });
    expect(insights.last24h.recentWins).toEqual([
      expect.objectContaining({ id: 2, doneAt: "2026-10-18T15:00:00.000Z" }),
    ]);
  });

  it("keeps historical completions but excludes reopened cards from recent wins", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-18T13:00:00.000Z", 1),
        moved("2026-10-18T14:00:00.000Z", 1, "todo", "done"),
        moved("2026-10-19T10:00:00.000Z", 1, "done", "doing"),
      ],
      cards: [card({ id: 1, state: "doing" })],
      now: NOW,
    });
    expect(insights.last24h.done).toBe(1);
    expect(insights.last24h.recentWins).toEqual([]);
  });

  it("honours an explicit pulse range and compares with the preceding equal-length period", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-15T23:00:00.000Z", 1),
        created("2026-10-16T00:00:00.000Z", 2),
        moved("2026-10-17T00:00:00.000Z", 2, "todo", "done"),
        created("2026-10-18T23:59:59.000Z", 3),
      ],
      cards: [card({ id: 2, state: "done" })],
      now: NOW,
      pulseFrom: "2026-10-16T00:00:00.000Z",
      pulseTo: "2026-10-18T00:00:00.000Z",
    });
    expect(insights.last24h).toMatchObject({
      from: "2026-10-16T00:00:00.000Z",
      to: "2026-10-18T00:00:00.000Z",
      created: 1,
      done: 1,
      previous: { created: 1, done: 0 },
    });
    expect(insights.last24h.hourly).toHaveLength(48);
  });

  it("rejects invalid, reversed, future and oversized pulse ranges", () => {
    const base = { events: [], cards: [], now: NOW };
    for (const range of [
      { pulseFrom: "not-a-date", pulseTo: NOW.toISOString() },
      { pulseFrom: NOW.toISOString(), pulseTo: NOW.toISOString() },
      { pulseFrom: NOW.toISOString(), pulseTo: "2026-10-18T00:00:00.000Z" },
      { pulseFrom: "2026-10-20T00:00:00.000Z", pulseTo: NOW.toISOString() },
      { pulseFrom: "2025-01-01T00:00:00.000Z", pulseTo: NOW.toISOString() },
      { pulseFrom: NOW.toISOString() },
    ]) {
      expect(() => buildInsights({ ...base, ...range })).toThrow(RangeError);
    }
  });

  it("rejects loose Date.parse inputs, timezone-less times and impossible dates", () => {
    const base = { events: [], cards: [], now: NOW };
    for (const range of [
      { pulseFrom: "0", pulseTo: "1" },
      { pulseFrom: "1", pulseTo: "2" },
      {
        pulseFrom: "2026-02-30T00:00:00.000Z",
        pulseTo: "2026-03-02T00:00:00.000Z",
      },
      {
        pulseFrom: "2026-10-18T00:00:00",
        pulseTo: "2026-10-19T00:00:00",
      },
      {
        pulseFrom: "2026-10-18T00:00:00+24:00",
        pulseTo: "2026-10-19T00:00:00.000Z",
      },
      {
        pulseFrom: "2026-10-18T25:00:00.000Z",
        pulseTo: "2026-10-19T00:00:00.000Z",
      },
      {
        pulseFrom: "2026-13-01T00:00:00.000Z",
        pulseTo: "2026-10-19T00:00:00.000Z",
      },
    ]) {
      expect(
        () => buildInsights({ ...base, ...range }),
        JSON.stringify(range),
      ).toThrow(RangeError);
    }
  });

  it("accepts an exact 366-day empty range and rejects one millisecond more", () => {
    const to = NOW.toISOString();
    const from = new Date(NOW.getTime() - 366 * 86_400_000).toISOString();
    const insights = buildInsights({
      events: [],
      cards: [],
      now: NOW,
      pulseFrom: from,
      pulseTo: to,
    });
    expect(insights.last24h).toMatchObject({
      from,
      to,
      created: 0,
      done: 0,
      transitions: 0,
      transitionsList: [],
    });
    expect(insights.last24h.hourly).toHaveLength(366 * 24);

    const tooWide = new Date(Date.parse(from) - 1).toISOString();
    expect(() =>
      buildInsights({
        events: [],
        cards: [],
        now: NOW,
        pulseFrom: tooWide,
        pulseTo: to,
      }),
    ).toThrow(RangeError);
  });

  it("returns zeroed telemetry for a custom range with no events", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      now: NOW,
      pulseFrom: "2026-10-17T00:00:00.000Z",
      pulseTo: "2026-10-18T00:00:00.000Z",
    });
    expect(insights.last24h).toMatchObject({
      from: "2026-10-17T00:00:00.000Z",
      to: "2026-10-18T00:00:00.000Z",
      created: 0,
      done: 0,
      net: 0,
      transitions: 0,
      transitionsList: [],
      recentWins: [],
    });
    expect(insights.last24h.hourly).toHaveLength(24);
  });

  it("counts deleted-card history and separates human and agent actors", () => {
    const agent = { type: "agent", name: "dev-1" } as const;
    const events = [
      { ...created("2026-10-19T09:00:00.000Z", 1), actor: agent },
      { ...moved("2026-10-19T10:00:00.000Z", 1, "todo", "done"), actor: agent },
      event("2026-10-19T11:00:00.000Z", "card.deleted", 1),
    ];
    const insights = buildInsights({ events, cards: [], now: NOW });
    expect(insights.last24h.done).toBe(1);
    expect(insights.last24h.recentWins).toEqual([]);
    expect(insights.last24h.actors).toEqual({ humans: 0, agents: 1 });
  });

  it("computes live status with model-grouped active agents and 24h transition points", () => {
    const dev1: Actor = { type: "agent", name: "dev-1" };
    const dev2: Actor = { type: "agent", name: "dev-2" };
    const rev1: Actor = { type: "agent", name: "rev-1" };
    const events: Event[] = [
      { ...created("2026-10-19T08:00:00.000Z", 10), actor: dev1 },
      {
        ...moved("2026-10-19T08:30:00.000Z", 10, "todo", "doing"),
        actor: dev1,
        payload: {
          from: "todo",
          to: "doing",
          action: "claim",
          model: "step-sys-anthropic/deepseek-v4.1-flash-working",
        },
      },
      { ...created("2026-10-19T09:00:00.000Z", 11), actor: dev2 },
      {
        ...moved("2026-10-19T09:15:00.000Z", 11, "todo", "doing"),
        actor: dev2,
        payload: {
          from: "todo",
          to: "doing",
          action: "claim",
          model: "step-sys-gemini/gemini-4-neon-working",
        },
      },
      { ...created("2026-10-19T10:00:00.000Z", 12), actor: rev1 },
      {
        ...moved("2026-10-19T10:30:00.000Z", 12, "todo", "review"),
        actor: rev1,
        payload: {
          from: "todo",
          to: "review",
          action: "review",
          model: "step-sys-responses/gpt-6.2-sol-working",
        },
      },
      {
        ...moved("2026-10-19T11:00:00.000Z", 12, "review", "done"),
        actor: rev1,
        payload: {
          from: "review",
          to: "done",
          action: "done",
          model: "step-sys-responses/gpt-6.2-sol-working",
        },
      },
    ];
    const insights = buildInsights({
      events,
      cards: [
        card({
          id: 10,
          title: "Auth token",
          state: "doing",
          project: "web",
          assignee: "dev-1",
        }),
        card({
          id: 11,
          title: "Index tune",
          state: "doing",
          project: "api",
          assignee: "dev-2",
        }),
        card({
          id: 12,
          title: "Review fix",
          state: "done",
          project: "web",
          assignee: "rev-1",
        }),
        card({ id: 13, title: "Queued work", state: "todo", project: "web" }),
      ],
      days: 7,
      now: NOW,
    });

    expect(insights.live).toMatchObject({
      doing: 2,
      review: 0,
      todo: 1,
      activeAgents: 2,
    });
    expect(insights.live.models).toEqual([
      { family: "gemini", label: "Gemini", agents: 1, cards: 1 },
      { family: "deepseek", label: "DeepSeek", agents: 1, cards: 1 },
    ]);
    expect(insights.last24h.transitionsList).toHaveLength(4);
    expect(insights.last24h.transitionsList[3]).toMatchObject({
      cardId: 12,
      title: "Review fix",
      project: "web",
      from: "review",
      to: "done",
      action: "done",
      actor: "rev-1",
      model: "step-sys-responses/gpt-6.2-sol-working",
    });

    // Project filter narrows live + last24h while keeping full project list
    const webOnly = buildInsights({
      events,
      cards: [
        card({
          id: 10,
          title: "Auth token",
          state: "doing",
          project: "web",
          assignee: "dev-1",
        }),
        card({
          id: 11,
          title: "Index tune",
          state: "doing",
          project: "api",
          assignee: "dev-2",
        }),
        card({
          id: 12,
          title: "Review fix",
          state: "done",
          project: "web",
          assignee: "rev-1",
        }),
        card({ id: 13, title: "Queued work", state: "todo", project: "web" }),
      ],
      days: 7,
      project: "web",
      now: NOW,
    });
    expect(webOnly.project).toBe("web");
    expect(webOnly.live.doing).toBe(1);
    expect(webOnly.live.activeAgents).toBe(1);
    expect(webOnly.live.models).toEqual([
      { family: "deepseek", label: "DeepSeek", agents: 1, cards: 1 },
    ]);
    expect(webOnly.last24h.done).toBe(1);
    expect(
      webOnly.last24h.transitionsList.every((t) => t.project === "web"),
    ).toBe(true);
    expect(webOnly.projects.map((p) => p.project).sort()).toEqual([
      "api",
      "web",
    ]);
  });

  it("uses live DSH root + subagent samples when provided and scopes them by project", () => {
    const liveAgents = [
      {
        id: "root-1",
        model: "step-sys-gemini/gemini-4-neon-working",
        cwd: "/work/web",
        kind: "main" as const,
      },
      {
        id: "sub-1",
        model: "step-sys-anthropic/deepseek-v4.1-flash-working",
        cwd: "/work/web-wt/10",
        project: "web",
        kind: "subagent" as const,
      },
      {
        id: "sub-2",
        model: "step-sys-anthropic/deepseek-v4.1-flash-working",
        cwd: "/work/web",
        kind: "subagent" as const,
      },
      {
        id: "sub-3",
        model: "step-sys-responses/gpt-6.2-sol-working",
        cwd: "/work/api",
        kind: "subagent" as const,
      },
    ];
    const cards = [
      card({ id: 1, project: "web", state: "doing" }),
      card({ id: 2, project: "api", state: "doing" }),
    ];
    const all = buildInsights({ events: [], cards, liveAgents, now: NOW });
    expect(all.live).toMatchObject({
      activeAgents: 4,
      mainAgents: 1,
      subagents: 3,
      idleAgents: 0,
      source: "runtime",
    });
    expect(all.live.models).toEqual([
      { family: "deepseek", label: "DeepSeek", agents: 2, cards: 0 },
      { family: "gemini", label: "Gemini", agents: 1, cards: 0 },
      { family: "gpt", label: "GPT", agents: 1, cards: 0 },
    ]);

    const web = buildInsights({
      events: [],
      cards,
      liveAgents,
      project: "web",
      now: NOW,
    });
    expect(web.live).toMatchObject({
      activeAgents: 3,
      mainAgents: 1,
      subagents: 2,
      source: "runtime",
    });
    expect(web.live.models).toEqual([
      { family: "deepseek", label: "DeepSeek", agents: 2, cards: 0 },
      { family: "gemini", label: "Gemini", agents: 1, cards: 0 },
    ]);
  });

  it("classifies Step as its own model family instead of Other", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      liveAgents: [
        {
          id: "main-step",
          model: "step-sys-anthropic/step-5-working",
          cwd: "/work/web",
          kind: "main",
        },
      ],
      now: NOW,
    });
    expect(insights.live.models).toEqual([
      { family: "step", label: "Step", agents: 1, cards: 0 },
    ]);
  });

  it("keeps same-id agents from different sources and scopes parent links by source", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      liveAgents: [
        {
          id: "main",
          source: "codex",
          model: "openai/gpt-5",
          status: "idle",
          kind: "main",
        },
        {
          id: "worker",
          source: "codex",
          model: "openai/gpt-5",
          status: "running",
          kind: "subagent",
          parentId: "main",
        },
        {
          id: "main",
          source: "claude-code",
          model: "anthropic/claude",
          status: "running",
          kind: "main",
        },
      ],
      now: NOW,
    });
    expect(insights.live).toMatchObject({
      activeAgents: 3,
      runningAgents: 2,
      orchestratingAgents: 1,
      mainAgents: 2,
      subagents: 1,
      source: "runtime",
    });
  });

  it("counts running agents in the hero total and idle agents separately", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      liveAgents: [
        {
          id: "main-run",
          model: "step-sys-anthropic/step-5-working",
          kind: "main",
          status: "running",
        },
        {
          id: "sub-run",
          model: "step-sys-anthropic/deepseek-v4.1-flash-working",
          kind: "subagent",
          status: "running",
        },
        {
          id: "main-idle",
          model: "step-sys-gemini/gemini-4-neon-working",
          kind: "main",
          status: "idle",
        },
        {
          id: "sub-idle",
          model: "step-sys-responses/gpt-6.2-sol-working",
          kind: "subagent",
          status: "idle",
        },
      ],
      now: NOW,
    });
    expect(insights.live).toMatchObject({
      activeAgents: 2,
      runningAgents: 2,
      orchestratingAgents: 0,
      mainAgents: 1,
      subagents: 1,
      idleAgents: 2,
    });
    expect(insights.live.models).toEqual([
      { family: "deepseek", label: "DeepSeek", agents: 1, cards: 0 },
      { family: "step", label: "Step", agents: 1, cards: 0 },
    ]);
  });

  it("counts idle main ancestors of running descendants as orchestrating agents", () => {
    const liveAgents = [
      {
        id: "root",
        model: "step-sys-responses/gpt-6.2-sol-working",
        project: "web",
        kind: "main" as const,
        status: "idle" as const,
      },
      {
        id: "child",
        model: "step-sys-anthropic/deepseek-v4.1-flash-working",
        project: "web",
        parentId: "root",
        kind: "subagent" as const,
        status: "running" as const,
      },
      {
        id: "grandchild",
        model: "step-sys-anthropic/step-5-working",
        project: "web",
        parentId: "child",
        kind: "subagent" as const,
        status: "running" as const,
      },
      {
        id: "unrelated-main",
        model: "step-sys-gemini/gemini-4-neon-working",
        project: "web",
        kind: "main" as const,
        status: "idle" as const,
      },
      {
        id: "unrelated-sub",
        model: "step-sys-anthropic/deepseek-v4.1-flash-working",
        project: "api",
        kind: "subagent" as const,
        status: "idle" as const,
      },
    ];
    const cards = [card({ id: 1, project: "web", state: "doing" })];
    const all = buildInsights({ events: [], cards, liveAgents, now: NOW });
    expect(all.live).toMatchObject({
      activeAgents: 3,
      runningAgents: 2,
      orchestratingAgents: 1,
      mainAgents: 1,
      subagents: 2,
      idleAgents: 2,
      source: "runtime",
    });
    expect(all.live.models).toEqual([
      { family: "deepseek", label: "DeepSeek", agents: 1, cards: 0 },
      { family: "step", label: "Step", agents: 1, cards: 0 },
      { family: "gpt", label: "GPT", agents: 1, cards: 0 },
    ]);

    const web = buildInsights({
      events: [],
      cards,
      liveAgents,
      project: "web",
      now: NOW,
    });
    expect(web.live).toMatchObject({
      activeAgents: 3,
      runningAgents: 2,
      orchestratingAgents: 1,
      mainAgents: 1,
      subagents: 2,
      idleAgents: 1,
      source: "runtime",
    });
  });

  it("treats a running main as running rather than orchestrating", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      liveAgents: [
        {
          id: "root",
          model: "step-sys-responses/gpt-6.2-sol-working",
          kind: "main",
          status: "running",
        },
        {
          id: "child",
          model: "step-sys-anthropic/deepseek-v4.1-flash-working",
          parentId: "root",
          kind: "subagent",
          status: "running",
        },
      ],
      now: NOW,
    });
    expect(insights.live).toMatchObject({
      activeAgents: 2,
      runningAgents: 2,
      orchestratingAgents: 0,
      mainAgents: 1,
      subagents: 1,
      idleAgents: 0,
    });
  });

  it("returns one dense day per day of the window, zero-filled", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      days: 7,
      now: NOW,
    });
    expect(insights.from).toBe("2026-10-13");
    expect(insights.to).toBe("2026-10-19");
    expect(insights.series).toHaveLength(7);
    expect(insights.series.map((day) => day.date)).toEqual([
      "2026-10-13",
      "2026-10-14",
      "2026-10-15",
      "2026-10-16",
      "2026-10-17",
      "2026-10-18",
      "2026-10-19",
    ]);
    expect(at(insights.series, 0).created).toBe(0);
    expect(at(insights.series, 0).states).toEqual({
      someday: 0,
      todo: 0,
      doing: 0,
      review: 0,
      done: 0,
    });
    expect(insights.cycle).toBeNull();
  });

  it("counts creations and completions on the day they happened", () => {
    const events = [
      created("2026-10-14T09:00:00.000Z", 1),
      moved("2026-10-14T10:00:00.000Z", 1, "todo", "done"),
      // reopen and finish again: still one card completed that day
      moved("2026-10-14T11:00:00.000Z", 1, "done", "todo"),
      moved("2026-10-14T12:00:00.000Z", 1, "todo", "done"),
      created("2026-10-15T09:00:00.000Z", 2),
      moved("2026-10-15T10:00:00.000Z", 2, "todo", "done"),
      created("2026-10-19T09:00:00.000Z", 3),
    ];

    const insights = buildInsights({ events, cards: [], days: 7, now: NOW });
    expect(
      insights.series.map((day) => [day.date, day.created, day.done]),
    ).toEqual([
      ["2026-10-13", 0, 0],
      ["2026-10-14", 1, 1],
      ["2026-10-15", 1, 1],
      ["2026-10-16", 0, 0],
      ["2026-10-17", 0, 0],
      ["2026-10-18", 0, 0],
      ["2026-10-19", 1, 0],
    ]);
  });

  it("keeps an explicit empty runtime snapshot distinct from no snapshot", () => {
    const runtime = buildInsights({
      events: [],
      cards: [card({ id: 1, state: "doing", assignee: "board-agent" })],
      liveAgents: [],
      now: NOW,
    });
    expect(runtime.live).toMatchObject({
      activeAgents: 0,
      runningAgents: 0,
      source: "runtime",
      models: [],
    });

    const board = buildInsights({
      events: [],
      cards: [card({ id: 1, state: "doing", assignee: "board-agent" })],
      now: NOW,
    });
    expect(board.live).toMatchObject({
      activeAgents: 1,
      source: "board",
    });
  });

  it("derives sorted unique runtime sources from liveAgents when metadata is absent", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      liveAgents: [
        {
          id: "pi-main",
          source: "pi",
          model: "openai/gpt-5",
          kind: "main",
          status: "running",
        },
        {
          id: "codex-main",
          source: "codex",
          model: "openai/gpt-5",
          kind: "main",
          status: "running",
        },
        {
          id: "pi-sub",
          source: " pi ",
          model: "openai/gpt-5",
          kind: "subagent",
          status: "idle",
        },
      ],
      now: NOW,
    });
    expect(insights.live).toMatchObject({
      source: "runtime",
      runtimeState: "ok",
      sources: ["codex", "pi"],
    });
    expect(insights.live.updatedAt).toBeUndefined();
    expect(insights.live.ttlMs).toBeUndefined();
  });

  it("passes runtime freshness metadata through even for a valid empty snapshot", () => {
    const insights = buildInsights({
      events: [],
      cards: [card({ id: 1, state: "doing", assignee: "board-agent" })],
      liveAgents: [],
      runtimeMeta: {
        state: "empty",
        sources: ["pi", "codex", "pi"],
        updatedAt: NOW.toISOString(),
        ttlMs: 30_000,
      },
      now: NOW,
    });
    expect(insights.live).toMatchObject({
      source: "runtime",
      activeAgents: 0,
      idleAgents: 0,
      runtimeState: "empty",
      sources: ["codex", "pi"],
      updatedAt: NOW.toISOString(),
      ttlMs: 30_000,
    });
  });

  it("passes the earliest writer expiry through alongside the newest update", () => {
    const expiresAt = new Date(NOW.getTime() + 1_000).toISOString();
    const insights = buildInsights({
      events: [],
      cards: [],
      liveAgents: [
        {
          id: "main",
          source: "codex",
          model: "openai/gpt-5",
          kind: "main",
          status: "running",
        },
      ],
      runtimeMeta: {
        state: "ok",
        sources: ["pi", "codex"],
        updatedAt: NOW.toISOString(),
        expiresAt,
        ttlMs: 60_000,
      },
      now: NOW,
    });
    expect(insights.live).toMatchObject({
      source: "runtime",
      updatedAt: NOW.toISOString(),
      expiresAt,
      ttlMs: 60_000,
    });
  });

  it("preserves an explicit null snapshot time from runtime metadata", () => {
    const insights = buildInsights({
      events: [],
      cards: [],
      liveAgents: [],
      runtimeMeta: {
        state: "empty",
        sources: [],
        updatedAt: null,
        ttlMs: 60_000,
      },
      now: NOW,
    });
    expect(insights.live.updatedAt).toBeNull();
    expect(insights.live.expiresAt).toBeUndefined();
    expect(insights.live.ttlMs).toBe(60_000);
    expect(insights.live.sources).toEqual([]);
  });

  it("carries the end-of-day shape across silent days", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-14T09:00:00.000Z", 1),
        moved("2026-10-15T09:00:00.000Z", 1, "todo", "done"),
        created("2026-10-19T09:00:00.000Z", 2),
      ],
      cards: [],
      days: 7,
      now: NOW,
    });
    // Nothing happened on the 16th, so the 15th's shape stands.
    expect(at(insights.series, 3).states).toEqual({
      someday: 0,
      todo: 0,
      doing: 0,
      review: 0,
      done: 1,
    });
    expect(at(insights.series, 6).states).toEqual({
      someday: 0,
      todo: 1,
      doing: 0,
      review: 0,
      done: 1,
    });
  });

  it("counts a day in the zone it was worked in", () => {
    const events = [created("2026-10-18T23:30:00.000Z", 1)];
    const shanghai = buildInsights({
      events,
      cards: [],
      days: 2,
      now: NOW,
      timeZone: "Asia/Shanghai",
    });
    expect(at(shanghai.series, 1).date).toBe("2026-10-19");
    expect(at(shanghai.series, 1).created).toBe(1);

    const utc = buildInsights({
      events,
      cards: [],
      days: 2,
      now: NOW,
      timeZone: "UTC",
    });
    expect(at(utc.series, 0).date).toBe("2026-10-18");
    expect(at(utc.series, 0).created).toBe(1);
  });

  it("removes a deleted card from later snapshots but keeps its history", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-14T09:00:00.000Z", 1),
        event("2026-10-14T10:00:00.000Z", "card.deleted", 1),
        created("2026-10-16T09:00:00.000Z", 2),
      ],
      cards: [],
      days: 7,
      now: NOW,
    });
    expect(at(insights.series, 1).created).toBe(1);
    expect(at(insights.series, 1).states.todo).toBe(0);
    expect(at(insights.series, 6).states.todo).toBe(1);
  });

  it("reports cycle time for cards finished inside the window", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-10T09:00:00.000Z", 1),
        created("2026-10-12T09:00:00.000Z", 2),
        moved("2026-10-14T09:00:00.000Z", 1, "todo", "done"),
        moved("2026-10-14T09:00:00.000Z", 2, "todo", "done"),
      ],
      cards: [],
      days: 7,
      now: NOW,
    });
    expect(insights.cycle?.completed).toBe(2);
    expect(insights.cycle?.medianDays).toBe(3);
    expect(insights.cycle?.p85Days).toBe(3.7);
  });

  it("keeps the previous window's totals for the delta", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-07T09:00:00.000Z", 1),
        moved("2026-10-08T09:00:00.000Z", 1, "todo", "done"),
        created("2026-10-14T09:00:00.000Z", 2),
      ],
      cards: [],
      days: 7,
      now: NOW,
    });
    expect(insights.previous).toEqual({
      from: "2026-10-06",
      to: "2026-10-12",
      created: 1,
      done: 1,
    });
  });

  it("shapes the current board from the projected cards", () => {
    const insights = buildInsights({
      events: [],
      cards: [
        card({ id: 1, project: "web", state: "todo" }),
        card({ id: 2, project: "web", state: "done" }),
        card({ id: 3, project: "api", state: "doing" }),
        card({ id: 4, project: "api", state: "review" }),
        card({ id: 5, project: null, state: "someday" }),
      ],
      days: 7,
      now: NOW,
    });
    expect(insights.states).toEqual({
      someday: 1,
      todo: 1,
      doing: 1,
      review: 1,
      done: 1,
    });
    // Most open work first; the no-project bucket sorts last.
    expect(insights.projects.map((project) => project.project)).toEqual([
      "api",
      "web",
      null,
    ]);
  });

  it("ages the cards sitting in doing and review", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-10T09:00:00.000Z", 1),
        moved("2026-10-10T10:00:00.000Z", 1, "todo", "doing"),
        created("2026-10-17T09:00:00.000Z", 2),
        moved("2026-10-17T10:00:00.000Z", 2, "todo", "review"),
      ],
      cards: [
        card({ id: 1, state: "doing" }),
        card({ id: 2, state: "review" }),
        // waits on a card that is not even on the board any more
        card({ id: 3, state: "todo", blockedBy: [999] }),
      ],
      days: 7,
      now: NOW,
    });
    expect(insights.aging.cards.map((entry) => entry.id)).toEqual([1, 2]);
    expect(at(insights.aging.cards, 0)).toMatchObject({
      state: "doing",
      days: 9,
      assignee: null,
      since: "2026-10-10T10:00:00.000Z",
      sinceDate: "2026-10-10",
    });
    expect(at(insights.aging.cards, 1)).toMatchObject({
      state: "review",
      days: 2,
    });
    expect(insights.aging.counts).toEqual({ doing: 1, review: 1 });
    expect(insights.aging.stale).toEqual({ doing: 1, review: 1 });
    expect(insights.aging.thresholds).toEqual({ doing: 3, review: 2 });
    expect(insights.aging.blocked).toBe(1);
  });

  it("leaves cards under the threshold out of the ranking", () => {
    const insights = buildInsights({
      events: [
        created("2026-10-16T09:00:00.000Z", 1),
        moved("2026-10-17T10:00:00.000Z", 1, "todo", "doing"),
        created("2026-10-17T09:00:00.000Z", 2),
        moved("2026-10-18T10:00:00.000Z", 2, "todo", "review"),
      ],
      cards: [
        card({ id: 1, state: "doing" }),
        card({ id: 2, state: "review" }),
      ],
      days: 7,
      now: NOW,
    });
    // Doing has a 2-day rope, review 1: both are still within theirs.
    expect(insights.aging.cards).toEqual([]);
    expect(insights.aging.counts).toEqual({ doing: 1, review: 1 });
    expect(insights.aging.stale).toEqual({ doing: 0, review: 0 });
  });

  it("caps the ranking at ten but counts every stale card", () => {
    const events = [];
    const cards = [];
    for (let index = 0; index < 12; index += 1) {
      const id = index + 1;
      events.push(created("2026-10-10T09:00:00.000Z", id));
      events.push(moved("2026-10-12T10:00:00.000Z", id, "todo", "doing"));
      cards.push(card({ id, state: "doing", assignee: "claude-code" }));
    }
    const insights = buildInsights({
      events,
      cards,
      days: 7,
      now: NOW,
    });
    expect(insights.aging.cards).toHaveLength(10);
    expect(insights.aging.stale.doing).toBe(12);
    // Newest id last in the tie-break, so the order is stable.
    expect(at(insights.aging.cards, 0).id).toBe(1);
  });
});

describe("percentile", () => {
  it("interpolates between neighbours", () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2.5);
    expect(percentile([1, 2, 3, 4], 0)).toBe(1);
    expect(percentile([1, 2, 3, 4], 100)).toBe(4);
    expect(percentile([], 50)).toBe(0);
  });
});
