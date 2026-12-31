import { describe, expect, it, vi } from "vitest";
import {
  CHART_STATES,
  COLUMNS,
  DOCS,
  DOCS_SECTIONS,
  DONE_PREVIEW,
  EVENT_MAX_PAGE_SIZE,
  EVENT_MIN_PAGE_SIZE,
  I18N,
  INSIGHTS_REQUEST_TIMEOUT_MS,
  LIVE_STALE_AFTER_MS,
  LANGUAGES,
  MODEL_LOGOS,
  actionForColumn,
  actorOptions,
  axisTicks,
  boardFilterHash,
  cardDeleteReturnHash,
  cardHistoryState,
  cardIdFromHash,
  cardPath,
  cardReturnHashFromHistory,
  blockedCardIds,
  bodyExcerpt,
  cardScope,
  describeEvent,
  docKindOf,
  escapeHtml,
  filterCards,
  filterSelectView,
  fitPageSize,
  formatRelativeTime,
  insightsResponseSettlesReconnect,
  isRuntimeLiveSource,
  liveCockpitCopy,
  liveCockpitStatus,
  markdownToHtml,
  matchesEvent,
  mergeEvents,
  movingAverage,
  niceMax,
  nextThemeMode,
  normaliseThemeMode,
  normaliseDocPath,
  parseActor,
  polylinePath,
  previewCards,
  pulseAxisEndShowsNow,
  quietInsightsRefreshIsRedundant,
  resolveDocRef,
  resolveTheme,
  runtimeSeriesChart,
  runtimeSeriesNotice,
  runtimeSeriesSegments,
  runtimeSourceChipProps,
  rewriteDocRefs,
  sortCards,
  searchQuery,
  shortDate,
  stackedTotals,
  startInsightsRequestTimeout,
  subprojectOptions,
  tickIndices,
} from "../src/app.js";

const card = (overrides = {}) => ({
  id: 1,
  title: "card",
  body: null,
  state: "todo",
  assignee: null,
  reviewer: null,
  blockedBy: [],
  blocks: [],
  notes: [],
  createdBy: "jyxc",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  revision: 1,
  ...overrides,
});

describe("live source compatibility", () => {
  it("treats runtime and legacy dsh sources as runtime telemetry", () => {
    expect(isRuntimeLiveSource("runtime")).toBe(true);
    expect(isRuntimeLiveSource("dsh")).toBe(true);
    expect(isRuntimeLiveSource("board")).toBe(false);
    expect(isRuntimeLiveSource(undefined)).toBe(false);
  });

  it("renders legacy dsh telemetry with the runtime source chip", () => {
    expect(runtimeSourceChipProps("dsh")).toEqual({
      className: "cockpit-source-chip runtime",
      labelKey: "insights.liveSourceRuntime",
    });
    expect(runtimeSourceChipProps("board")).toEqual({
      className: "cockpit-source-chip board",
      labelKey: "insights.liveSourceBoard",
    });
  });
});

describe("live cockpit status", () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);

  it("shows fresh runtime telemetry with its harness sources and timestamps", () => {
    const view = liveCockpitStatus({
      live: {
        source: "runtime",
        activeAgents: 3,
        mainAgents: 2,
        subagents: 1,
        orchestratingAgents: 0,
        idleAgents: 0,
        sources: ["pi", "codex"],
        updatedAt: new Date(now).toISOString(),
        ttlMs: 60_000,
        runtimeState: "ok",
        models: [
          { family: "deepseek", label: "DeepSeek", agents: 2, cards: 0 },
          { family: "gemini", label: "Gemini", agents: 1, cards: 0 },
        ],
      },
      receivedAt: now,
      now,
    });
    expect(view.state).toBe("runtime");
    expect(view.titleKey).toBe("insights.liveAgentsRuntime");
    expect(view.badgeKey).toBe("insights.liveSourceRuntime");
    expect(view.modelsLabelKey).toBeNull();
    expect(view.sources).toEqual(["pi", "codex"]);
    expect(view.updatedAt).toBe(now);
    expect(view.updatedAtKind).toBe("snapshot");
    const en = liveCockpitCopy(view, "en");
    const zh = liveCockpitCopy(view, "zh");
    expect(en.title).toBe("Active Agents · Runtime");
    expect(zh.title).toBe("活跃 Agent · Runtime");
    expect(en.badge).toBe("Runtime live");
    expect(zh.badge).toBe("实时");
    expect(en.sources).toBe("Harness sources: pi, codex");
    expect(zh.sources).toBe("来源 Harness：pi, codex");
    expect(en.updated).toMatch(/^Updated \d{2}:\d{2}:\d{2}$/);
    expect(zh.updated).toMatch(/^更新于 \d{2}:\d{2}:\d{2}$/);
  });

  it("falls back to the fetch time only when the server sends no snapshot time", () => {
    const view = liveCockpitStatus({
      live: { source: "runtime", activeAgents: 1, models: [] },
      receivedAt: now,
      now,
    });
    expect(view.state).toBe("runtime");
    expect(view.updatedAtKind).toBe("fetched");
    expect(liveCockpitCopy(view, "en").updated).toMatch(
      /^Fetched \d{2}:\d{2}:\d{2}$/,
    );
    expect(liveCockpitCopy(view, "zh").updated).toMatch(
      /^获取于 \d{2}:\d{2}:\d{2}$/,
    );

    const board = liveCockpitStatus({
      live: { source: "board", activeAgents: 2, models: [] },
      receivedAt: now,
      now,
    });
    expect(board.updatedAtKind).toBe("fetched");
    expect(liveCockpitCopy(board, "en").updated).toMatch(/^Fetched /);
  });

  it("ages a runtime snapshot by live.updatedAt, not by when it arrived", () => {
    // Five minutes old but just received: still stale, never Runtime live.
    const oldSnapshotButFreshReceipt = liveCockpitStatus({
      live: {
        source: "runtime",
        activeAgents: 2,
        models: [],
        updatedAt: new Date(now - 5 * 60_000).toISOString(),
        ttlMs: 60_000,
      },
      receivedAt: now,
      now,
    });
    expect(oldSnapshotButFreshReceipt.state).toBe("stale");
    expect(oldSnapshotButFreshReceipt.staleReason).toBe("age");
    expect(oldSnapshotButFreshReceipt.badgeKey).toBe(
      "insights.liveStatusStale",
    );
    expect(liveCockpitCopy(oldSnapshotButFreshReceipt, "en").badge).toBe(
      "Stale",
    );

    // The reader's TTL wins over the 60s default.
    const shortTtl = liveCockpitStatus({
      live: {
        source: "runtime",
        activeAgents: 2,
        models: [],
        updatedAt: new Date(now - 3_000).toISOString(),
        ttlMs: 1_000,
      },
      receivedAt: now,
      now,
    });
    expect(shortTtl.state).toBe("stale");
  });

  it("ages by the earliest writer expiry while still showing live.updatedAt", () => {
    const updatedAt = new Date(now).toISOString();
    const live = {
      source: "runtime",
      activeAgents: 2,
      models: [],
      updatedAt,
      ttlMs: 60_000,
      expiresAt: new Date(now + 1_000).toISOString(),
    };
    const alive = liveCockpitStatus({
      live,
      receivedAt: now,
      now: now + 1_000,
    });
    expect(alive.state).toBe("runtime");
    expect(alive.updatedAt).toBe(now);

    const expired = liveCockpitStatus({
      live,
      receivedAt: now,
      now: now + 1_001,
    });
    expect(expired.state).toBe("stale");
    expect(expired.staleReason).toBe("age");
    expect(expired.updatedAt).toBe(now);
    expect(liveCockpitCopy(expired, "en").badge).toBe("Stale");
    expect(liveCockpitCopy(expired, "en").updated).toMatch(/^Updated /);
  });

  it("prefers expiresAt over updatedAt + ttlMs when both disagree", () => {
    // The telemetry reader accepted this frame; the browser must not reject it
    // early using the newest writer's clock.
    const extended = liveCockpitStatus({
      live: {
        source: "runtime",
        activeAgents: 1,
        models: [],
        updatedAt: new Date(now - 120_000).toISOString(),
        ttlMs: 60_000,
        expiresAt: new Date(now + 5_000).toISOString(),
      },
      receivedAt: now,
      now,
    });
    expect(extended.state).toBe("runtime");

    // And it must not extend an early writer's deadline using updatedAt.
    const cutShort = liveCockpitStatus({
      live: {
        source: "runtime",
        activeAgents: 1,
        models: [],
        updatedAt: new Date(now).toISOString(),
        ttlMs: 60_000,
        expiresAt: new Date(now - 1).toISOString(),
      },
      receivedAt: now,
      now,
    });
    expect(cutShort.state).toBe("stale");
    expect(cutShort.staleReason).toBe("age");
  });

  it("names a legacy dsh source without pretending every harness is DSH", () => {
    const view = liveCockpitStatus({
      live: {
        source: "dsh",
        activeAgents: 1,
        mainAgents: 1,
        models: [],
      },
      receivedAt: now,
      now,
    });
    expect(view.state).toBe("runtime");
    expect(view.sources).toEqual(["dsh"]);
    expect(liveCockpitCopy(view, "en").sources).toBe("Harness sources: dsh");
    const generic = liveCockpitStatus({
      live: { source: "runtime", activeAgents: 1, models: [] },
      receivedAt: now,
      now,
    });
    expect(generic.sources).toEqual([]);
    expect(liveCockpitCopy(generic, "en").sources).toBe("");
  });

  it("labels board fallback as estimated owners and inferred models", () => {
    const view = liveCockpitStatus({
      live: {
        source: "board",
        activeAgents: 2,
        runningAgents: 2,
        models: [
          { family: "deepseek", label: "DeepSeek", agents: 2, cards: 2 },
        ],
      },
      receivedAt: now,
      now,
    });
    expect(view.state).toBe("board");
    expect(view.titleKey).toBe("insights.liveAgentsBoard");
    expect(view.badgeKey).toBe("insights.liveSourceBoard");
    expect(view.modelsLabelKey).toBe("insights.liveBoardModels");
    const en = liveCockpitCopy(view, "en");
    const zh = liveCockpitCopy(view, "zh");
    expect(en.title).toBe("Doing owners (estimated)");
    expect(zh.title).toBe("执行中卡片负责人（估算）");
    expect(en.title).not.toContain("Active Agents");
    expect(en.badge).toBe("Board estimated");
    expect(zh.badge).toBe("看板推断");
    expect(en.modelsLabel).toBe("Inferred from events / owners");
    expect(zh.modelsLabel).toBe("事件/负责人推断");
    expect(en.rowTag).toBe("Board estimate · NOW");
    expect(en.note).toBe(
      "Inferred from Doing cards and each card's latest recorded event",
    );
    expect(zh.note).toBe("由 Doing 卡片与卡片最近一次记录的事件推断");
  });

  it("renders a clear no-data state when no owners or agents exist", () => {
    const boardEmpty = liveCockpitStatus({
      live: { source: "board", activeAgents: 0, models: [] },
      receivedAt: now,
      now,
    });
    expect(boardEmpty.state).toBe("empty");
    expect(boardEmpty.badgeKey).toBe("insights.liveStatusEmpty");
    const en = liveCockpitCopy(boardEmpty, "en");
    const zh = liveCockpitCopy(boardEmpty, "zh");
    expect(en.title).toBe("Doing owners (estimated)");
    expect(en.badge).toBe("No data");
    expect(zh.badge).toBe("无数据");
    expect(en.note).toBe("No runtime snapshot and no Doing cards to estimate.");
    expect(zh.note).toBe("无运行时快照，也没有可推断的 Doing 卡片。");
    expect(en.rowTag).toBe("No data · NOW");

    const runtimeEmpty = liveCockpitStatus({
      live: {
        source: "runtime",
        activeAgents: 0,
        idleAgents: 4,
        mainAgents: 0,
        subagents: 0,
        orchestratingAgents: 0,
        models: [],
        sources: ["pi"],
        updatedAt: new Date(now).toISOString(),
        ttlMs: 60_000,
        runtimeState: "empty",
      },
      receivedAt: now,
      now,
    });
    expect(runtimeEmpty.state).toBe("runtime");
    expect(runtimeEmpty.stale).toBe(false);
    expect(runtimeEmpty.badgeKey).toBe("insights.liveSourceRuntime");
    expect(liveCockpitCopy(runtimeEmpty, "en").title).toBe(
      "Active Agents · Runtime",
    );
    expect(liveCockpitCopy(runtimeEmpty, "en").note).toBe(
      "0 main · 0 sub-agents · 0 orchestrating · 4 idle",
    );
    expect(liveCockpitCopy(runtimeEmpty, "en").badge).toBe("Runtime live");
    expect(liveCockpitCopy(runtimeEmpty, "en").sources).toBe(
      "Harness sources: pi",
    );
    expect(runtimeEmpty.updatedAtKind).toBe("snapshot");

    const missing = liveCockpitStatus({ live: null, now });
    expect(missing.state).toBe("empty");
    expect(missing.hasLive).toBe(false);
    expect(liveCockpitCopy(missing, "en").title).toBe("Agent activity");
    expect(liveCockpitCopy(missing, "en").badge).toBe("No data");
    expect(liveCockpitCopy(missing, "en").note).toBe(
      "No live telemetry or Doing cards yet.",
    );
  });

  it("marks retained data stale when a refresh fails", () => {
    const view = liveCockpitStatus({
      live: { source: "runtime", activeAgents: 2, models: [] },
      error: "backend down",
      receivedAt: now,
      now,
    });
    expect(view.state).toBe("stale");
    expect(view.staleReason).toBe("error");
    expect(view.badgeKey).toBe("insights.liveStatusStale");
    const en = liveCockpitCopy(view, "en");
    const zh = liveCockpitCopy(view, "zh");
    expect(en.badge).toBe("Stale");
    expect(zh.badge).toBe("陈旧");
    expect(en.note).toBe(
      "Last successful update; refresh failed: backend down. Data may be out of date.",
    );
    expect(zh.note).toBe(
      "显示上次成功的数据；刷新失败：backend down。数据可能已过时。",
    );
    expect(en.rowTag).toBe("Stale · last known");
  });

  it("marks an expired runtime snapshot stale but never a board estimate", () => {
    const marked = liveCockpitStatus({
      live: {
        source: "runtime",
        activeAgents: 2,
        models: [],
        freshness: "stale",
      },
      receivedAt: now,
      now,
    });
    expect(marked.state).toBe("stale");
    expect(marked.staleReason).toBe("freshness");

    const oldRuntime = liveCockpitStatus({
      live: { source: "runtime", activeAgents: 2, models: [] },
      receivedAt: now - LIVE_STALE_AFTER_MS - 1,
      now,
    });
    expect(oldRuntime.state).toBe("stale");
    expect(oldRuntime.staleReason).toBe("age");
    expect(liveCockpitCopy(oldRuntime, "en").note).toBe(
      "Snapshot no longer fresh; data may be out of date.",
    );

    const oldBoard = liveCockpitStatus({
      live: { source: "board", activeAgents: 2, models: [] },
      receivedAt: now - LIVE_STALE_AFTER_MS - 1,
      now,
    });
    expect(oldBoard.state).toBe("board");
  });

  it("distinguishes refreshing and reconnecting from live and stale", () => {
    const refreshing = liveCockpitStatus({
      live: { source: "runtime", activeAgents: 2, models: [] },
      loading: true,
      receivedAt: now,
      now,
    });
    expect(refreshing.state).toBe("refreshing");
    expect(liveCockpitCopy(refreshing, "en").badge).toBe("Refreshing…");
    expect(liveCockpitCopy(refreshing, "zh").badge).toBe("刷新中…");
    expect(liveCockpitCopy(refreshing, "en").title).toBe(
      "Active Agents · Runtime",
    );

    const reconnecting = liveCockpitStatus({
      live: { source: "runtime", activeAgents: 2, models: [] },
      reconnecting: true,
      receivedAt: now,
      now,
    });
    expect(reconnecting.state).toBe("reconnecting");
    expect(liveCockpitCopy(reconnecting, "en").badge).toBe("Reconnecting…");
    expect(liveCockpitCopy(reconnecting, "zh").badge).toBe("重连中…");
    expect(liveCockpitCopy(reconnecting, "en").note).toBe(
      "Live stream reconnecting; showing the last data.",
    );

    const loadingEmpty = liveCockpitStatus({ live: null, loading: true, now });
    expect(loadingEmpty.state).toBe("refreshing");
    expect(liveCockpitCopy(loadingEmpty, "en").badge).toBe("Loading…");
    expect(liveCockpitCopy(loadingEmpty, "en").title).toBe("Agent activity");
  });
});

describe("insights quiet refresh coalescing", () => {
  it("skips a quiet refresh only while the same scope is already in flight", () => {
    expect(quietInsightsRefreshIsRedundant(true, "same", "same")).toBe(true);
    expect(
      quietInsightsRefreshIsRedundant(true, "same", "same", {
        reconnectSync: true,
      }),
    ).toBe(false);
    expect(quietInsightsRefreshIsRedundant(true, "new", "old")).toBe(false);
    expect(quietInsightsRefreshIsRedundant(true, "same", null)).toBe(false);
    // A manual load or scope switch always preempts the in-flight request.
    expect(quietInsightsRefreshIsRedundant(false, "same", "same")).toBe(false);
  });
});

describe("insights reconnect sync generation", () => {
  it("only lets an answer requested after the latest reconnect end the wait", () => {
    expect(insightsResponseSettlesReconnect(0, 0)).toBe(true);
    expect(insightsResponseSettlesReconnect(0, 1)).toBe(false);
    expect(insightsResponseSettlesReconnect(1, 1)).toBe(true);
    expect(insightsResponseSettlesReconnect(1, 2)).toBe(false);
  });
});

describe("insights request timeout", () => {
  it("aborts a single-flight request before it can lock the scope forever", () => {
    vi.useFakeTimers();
    try {
      expect(INSIGHTS_REQUEST_TIMEOUT_MS).toBeGreaterThan(12_000);
      const watchdog = startInsightsRequestTimeout();
      expect(watchdog.signal.aborted).toBe(false);
      vi.advanceTimersByTime(INSIGHTS_REQUEST_TIMEOUT_MS - 1);
      expect(watchdog.signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(watchdog.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts an explicit deadline and clears it when the answer lands", () => {
    vi.useFakeTimers();
    try {
      const watchdog = startInsightsRequestTimeout(1_000);
      watchdog.cancel();
      vi.advanceTimersByTime(5_000);
      expect(watchdog.signal.aborted).toBe(false);
      const custom = startInsightsRequestTimeout(50);
      vi.advanceTimersByTime(50);
      expect(custom.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("drag and drop maps to intent verbs", () => {
  it("resolves each column to its semantic action", () => {
    expect(actionForColumn("todo")).toBe("reopen");
    expect(actionForColumn("doing")).toBe("claim");
    expect(actionForColumn("review")).toBe("review");
    expect(actionForColumn("done")).toBe("done");
    // The shelf has no intent verb, so it is a move with an explicit target.
    expect(actionForColumn("someday")).toBe("move");
  });

  it("rejects unknown columns", () => {
    expect(() => actionForColumn("backlog")).toThrowError(/unknown column/);
  });

  it("covers every board column", () => {
    for (const column of COLUMNS) {
      expect(() => actionForColumn(column.id)).not.toThrow();
    }
  });
});

describe("filterCards", () => {
  it("matches note text and note links too", () => {
    const withNote = card({
      id: 2,
      notes: [{ id: 9, text: "design doc", url: "docs/design.md" }],
    });
    expect(filterCards([withNote], { q: "design" })).toHaveLength(1);
    expect(filterCards([withNote], { q: "docs/design.md" })).toHaveLength(1);
    expect(filterCards([withNote], { q: "nothing" })).toHaveLength(0);
  });

  const cards = [
    card({
      id: 1,
      title: "Fix login",
      body: "auth flow",
      assignee: "codex",
      reviewer: "jyxc",
    }),
    card({
      id: 2,
      title: "Write docs",
      assignee: "claude-code",
      state: "doing",
    }),
  ];

  it("matches on title and body, case-insensitively", () => {
    expect(filterCards(cards, { q: "LOGIN" }).map((c) => c.id)).toEqual([1]);
    expect(filterCards(cards, { q: "auth flow" }).map((c) => c.id)).toEqual([
      1,
    ]);
    expect(filterCards(cards, { q: "nothing" })).toHaveLength(0);
  });

  it("filters by assignee and reviewer", () => {
    expect(filterCards(cards, { assignee: "codex" }).map((c) => c.id)).toEqual([
      1,
    ]);
    expect(filterCards(cards, { reviewer: "jyxc" }).map((c) => c.id)).toEqual([
      1,
    ]);
  });

  it("treats empty filters as no-ops", () => {
    expect(filterCards(cards, {})).toHaveLength(2);
    expect(filterCards(cards, { q: "   " })).toHaveLength(2);
  });

  it("searches by id, with or without the # people see on the card", () => {
    expect(filterCards(cards, { q: "2" }).map((c) => c.id)).toEqual([2]);
    expect(filterCards(cards, { q: "#2" }).map((c) => c.id)).toEqual([2]);
    expect(filterCards(cards, { q: "  #2  " }).map((c) => c.id)).toEqual([2]);
    expect(filterCards(cards, { q: "#9" })).toHaveLength(0);
  });

  it("treats an id search as a substring match, like any other", () => {
    // Searching 10 finds card 10 by id and card 11 by its title — the same
    // rule a text search has always had. The id is one more haystack, not a
    // privileged exact-match field.
    const digits = [
      card({ id: 10, title: "SIFT1M benchmark" }),
      card({ id: 11, title: "SIFT10M benchmark" }),
    ];
    expect(filterCards(digits, { q: "10" }).map((c) => c.id)).toEqual([10, 11]);
    expect(filterCards(digits, { q: "SIFT1M" }).map((c) => c.id)).toEqual([10]);
  });
});

describe("searchQuery", () => {
  it("strips the # people copy off a card id", () => {
    expect(searchQuery("#983")).toBe("983");
    expect(searchQuery("  ##983 ")).toBe("983");
    expect(searchQuery("983")).toBe("983");
  });

  it("leaves anything that is not an id alone", () => {
    expect(searchQuery("Fix #login")).toBe("fix #login");
    expect(searchQuery(null)).toBe("");
  });
});

describe("sortCards", () => {
  it("puts the most recently updated first", () => {
    const cards = [
      card({ id: 1, updatedAt: "2026-01-01T00:00:00.000Z" }),
      card({ id: 2, updatedAt: "2026-01-02T00:00:00.000Z" }),
      card({ id: 3, updatedAt: "2026-01-03T00:00:00.000Z" }),
    ];
    expect(sortCards(cards).map((c) => c.id)).toEqual([3, 2, 1]);
  });

  it("breaks ties by descending id", () => {
    const cards = [card({ id: 1 }), card({ id: 2 })];
    expect(sortCards(cards).map((c) => c.id)).toEqual([2, 1]);
  });

  it("does not mutate the input", () => {
    const cards = [card({ id: 1 }), card({ id: 2 })];
    sortCards(cards);
    expect(cards.map((c) => c.id)).toEqual([1, 2]);
  });

  it("orders by priority before recency", () => {
    // The regression: recency alone put a minor card above live work just
    // because someone touched it last week.
    const cards = [
      card({ id: 1, updatedAt: "2026-01-01T00:00:00.000Z", priority: "high" }),
      card({ id: 2, updatedAt: "2026-01-09T00:00:00.000Z" }),
      card({ id: 3, updatedAt: "2026-01-08T00:00:00.000Z", priority: "low" }),
      card({ id: 4, updatedAt: "2026-01-07T00:00:00.000Z", priority: "low" }),
    ];
    expect(sortCards(cards).map((c) => c.id)).toEqual([1, 2, 3, 4]);
  });

  it("keeps recency as the tiebreak inside one priority band", () => {
    const cards = [
      card({ id: 1, updatedAt: "2026-01-01T00:00:00.000Z", priority: "low" }),
      card({ id: 2, updatedAt: "2026-01-05T00:00:00.000Z", priority: "low" }),
    ];
    expect(sortCards(cards).map((c) => c.id)).toEqual([2, 1]);
  });

  it("treats a card with no priority as normal", () => {
    const cards = [
      card({ id: 1, priority: "low" }),
      { ...card({ id: 2 }), priority: undefined },
    ];
    expect(sortCards(cards).map((c) => c.id)).toEqual([2, 1]);
  });
});

describe("blockedCardIds", () => {
  it("flags cards whose blockers are not done", () => {
    const cards = [
      card({ id: 1, state: "doing" }),
      card({ id: 2, blockedBy: [1] }),
      card({ id: 3, blockedBy: [1] }),
    ];
    expect([...blockedCardIds(cards)]).toEqual([2, 3]);
  });

  it("clears the flag once the blocker is done", () => {
    const cards = [
      card({ id: 1, state: "done" }),
      card({ id: 2, blockedBy: [1] }),
    ];
    expect([...blockedCardIds(cards)]).toEqual([]);
  });

  it("treats a missing blocker as blocking (defensive)", () => {
    const cards = [card({ id: 2, blockedBy: [99] })];
    expect([...blockedCardIds(cards)]).toEqual([2]);
  });
});

describe("bodyExcerpt", () => {
  it("collapses hard-wrapped prose onto one line", () => {
    expect(bodyExcerpt("场景：\n1. 建索引后 INSERT\n2. refresh 后再查")).toBe(
      "场景： 1. 建索引后 INSERT 2. refresh 后再查",
    );
  });

  it("strips markdown noise so the gist reads as prose", () => {
    expect(bodyExcerpt("## 决策 · 先做 B\n- **一行日志**，见 `ukb show`")).toBe(
      "决策 · 先做 B 一行日志，见 ukb show",
    );
    expect(bodyExcerpt("见 [设计文档](https://example.com/a)")).toBe(
      "见 设计文档",
    );
  });

  it("drops fenced code, which is never a gist", () => {
    expect(bodyExcerpt("跑这个：\n```bash\nukb claim 1\n```\n然后看结果")).toBe(
      "跑这个： 然后看结果",
    );
  });

  it("cuts on a word boundary and marks the cut", () => {
    const body = "alpha bravo charlie delta echo foxtrot golf hotel india";
    const excerpt = bodyExcerpt(body, 30);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(31);
    // No half word at the tail: the char before the ellipsis is a letter of a
    // word that exists in the body.
    expect(body).toContain(excerpt.slice(0, -1));
  });

  it("keeps text that already fits, and returns empty for no body", () => {
    expect(bodyExcerpt("短句")).toBe("短句");
    expect(bodyExcerpt(null)).toBe("");
    expect(bodyExcerpt("   \n\n  ")).toBe("");
  });
});

describe("formatRelativeTime", () => {
  const now = new Date("2026-01-01T12:00:00.000Z").getTime();

  it("renders coarse buckets", () => {
    expect(formatRelativeTime("2026-01-01T11:59:50.000Z", now)).toBe(
      "just now",
    );
    expect(formatRelativeTime("2026-01-01T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatRelativeTime("2026-01-01T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelativeTime("2025-12-30T12:00:00.000Z", now)).toBe("2d ago");
  });

  it("never renders negative time for clock skew", () => {
    expect(formatRelativeTime("2026-01-01T12:05:00.000Z", now)).toBe(
      "just now",
    );
  });

  it("returns empty for garbage input", () => {
    expect(formatRelativeTime("not-a-date", now)).toBe("");
  });
});

describe("escapeHtml", () => {
  it("neutralises markup in user content", () => {
    expect(escapeHtml("<img src=x onerror=alert(1)>")).toBe(
      "&lt;img src=x onerror=alert(1)&gt;",
    );
    expect(escapeHtml("\"quoted\" & 'single'")).toBe(
      "&quot;quoted&quot; &amp; &#39;single&#39;",
    );
  });

  it("passes through plain text and nullish values", () => {
    expect(escapeHtml("plain")).toBe("plain");
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
  });
});

describe("parseActor", () => {
  const fallback = { name: "me", type: "human" };

  it("accepts a valid stored identity", () => {
    expect(
      parseActor('{"name":"claude-code","type":"agent"}', fallback),
    ).toEqual({
      name: "claude-code",
      type: "agent",
    });
  });

  it("falls back on invalid or missing data", () => {
    expect(parseActor("not json", fallback)).toEqual(fallback);
    expect(parseActor('{"name":"","type":"human"}', fallback)).toEqual(
      fallback,
    );
    expect(parseActor('{"name":"x","type":"robot"}', fallback)).toEqual(
      fallback,
    );
    expect(parseActor(null, fallback)).toEqual(fallback);
  });

  it("trims the name", () => {
    expect(parseActor('{"name":"  jyxc  ","type":"human"}', fallback)).toEqual({
      name: "jyxc",
      type: "human",
    });
  });
});

describe("actorOptions", () => {
  it("lists distinct, sorted names for a role", () => {
    const cards = [
      card({ id: 1, assignee: "codex", reviewer: "jyxc" }),
      card({ id: 2, assignee: "claude-code", reviewer: "jyxc" }),
      card({ id: 3, assignee: "codex", reviewer: null }),
    ];
    expect(actorOptions(cards, "assignee")).toEqual(["claude-code", "codex"]);
    expect(actorOptions(cards, "reviewer")).toEqual(["jyxc"]);
  });
});

describe("document links", () => {
  it("tells a hosted link from a local document", () => {
    expect(docKindOf("https://example.com/design.md")).toBe("link");
    expect(docKindOf("docs/design.md")).toBe("markdown");
    expect(docKindOf("docs/design.markdown")).toBe("markdown");
    expect(docKindOf("~/notes/page.html")).toBe("html");
    expect(docKindOf("file:///tmp/page.htm")).toBe("html");
    expect(docKindOf("notes.txt")).toBe("text");
    expect(docKindOf("")).toBeNull();
    expect(docKindOf(null)).toBeNull();
  });

  it("resolves a relative reference against the document's directory", () => {
    expect(resolveDocRef("./diagram.png", "/repo/docs/design.md")).toBe(
      "/api/doc?raw=1&path=%2Frepo%2Fdocs%2Fdiagram.png",
    );
    expect(resolveDocRef("../other/page.md", "/repo/docs/design.md")).toBe(
      "/api/doc?raw=1&path=%2Frepo%2Fother%2Fpage.md",
    );
  });

  it("leaves absolute and remote references alone", () => {
    expect(resolveDocRef("https://example.com/x", "/repo/docs/design.md")).toBe(
      "https://example.com/x",
    );
    expect(resolveDocRef("#section", "/repo/docs/design.md")).toBe("#section");
    expect(resolveDocRef("mailto:a@b.c", "/repo/docs/design.md")).toBe(
      "mailto:a@b.c",
    );
    expect(resolveDocRef("/abs/page.md", "/repo/docs/design.md")).toBe(
      "/api/doc?raw=1&path=%2Fabs%2Fpage.md",
    );
  });

  it("collapses . and .. without touching the filesystem", () => {
    expect(normaliseDocPath("/a/b/../c/./d.md")).toBe("/a/c/d.md");
    expect(normaliseDocPath("a/b")).toBe("/a/b");
  });

  it("rewrites relative refs in an HTML document", () => {
    const html =
      '<img src="./a.png"><a href="/abs/page.html">x</a><a href="https://e.com">y</a>';
    expect(rewriteDocRefs(html, "/repo/docs/page.html")).toBe(
      '<img src="/api/doc?raw=1&path=%2Frepo%2Fdocs%2Fa.png">' +
        '<a href="/api/doc?raw=1&path=%2Fabs%2Fpage.html">x</a>' +
        '<a href="https://e.com">y</a>',
    );
  });
});

describe("markdownToHtml", () => {
  const options = {
    resolveHref: (href) => resolveDocRef(href, "/repo/docs/design.md"),
    resolveSrc: (src) => resolveDocRef(src, "/repo/docs/design.md"),
  };

  it("renders the blocks a design doc uses", () => {
    const html = markdownToHtml(
      [
        "# Title",
        "",
        "A paragraph with **bold**, *italic* and `code`.",
        "",
        "- one",
        "- two",
        "",
        "> quoted",
        "",
        "```js",
        'const x = "<b>";',
        "```",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "",
        "---",
      ].join("\n"),
      options,
    );
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<li>one</li>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<pre><code>");
    expect(html).toContain("<th>A</th>");
    expect(html).toContain("<td>2</td>");
    expect(html).toContain("<hr />");
  });

  it("nests a list inside its parent item", () => {
    const html = markdownToHtml("- one\n  - nested\n- two", options);
    expect(html).toBe(
      "<ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul>",
    );
  });

  it("escapes markup instead of trusting it", () => {
    const html = markdownToHtml(
      '<script>alert(1)</script> and <img src=x onerror="alert(1)">',
      options,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    // escaped, so it is text in the document rather than markup in the page
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("onerror=&quot;");
  });

  it("drops a dangerous link scheme and keeps the label", () => {
    const html = markdownToHtml("[click](javascript:alert(1))", options);
    expect(html).not.toContain("javascript:");
    expect(html).toContain(">click</a>");
  });

  it("resolves links and images through the doc endpoint", () => {
    const html = markdownToHtml(
      "[page](./page.md) ![diagram](./diagram.png)",
      options,
    );
    expect(html).toContain(
      'href="/api/doc?raw=1&amp;path=%2Frepo%2Fdocs%2Fpage.md"',
    );
    expect(html).toContain(
      'src="/api/doc?raw=1&amp;path=%2Frepo%2Fdocs%2Fdiagram.png"',
    );
  });

  it("linkifies a bare url and leaves code spans alone", () => {
    const html = markdownToHtml(
      "see https://example.com/x and `a_b_c`",
      options,
    );
    expect(html).toContain('href="https://example.com/x"');
    expect(html).toContain("<code>a_b_c</code>");
  });

  it("keeps underscores inside identifiers literal", () => {
    const html = markdownToHtml(
      "turn_cache_key snake_case_name foo__bar__baz 中文_变量_名",
      options,
    );
    expect(html).toBe(
      "<p>turn_cache_key snake_case_name foo__bar__baz 中文_变量_名</p>",
    );
  });

  it("renders standalone underscore emphasis and leaves code spans alone", () => {
    const html = markdownToHtml(
      "an _em_, a __strong__, (_paren_) and `turn_cache_key`",
      options,
    );
    expect(html).toContain("<em>em</em>");
    expect(html).toContain("<strong>strong</strong>");
    expect(html).toContain("<em>paren</em>");
    expect(html).toContain("<code>turn_cache_key</code>");
  });

  it("keeps an intraword underscore literal inside outer emphasis", () => {
    const html = markdownToHtml("_foo_bar_", options);
    expect(html).toContain("<em>foo_bar</em>");
  });

  it("opens external links safely and keeps relative resolution", () => {
    const html = markdownToHtml(
      "[ext](https://example.com/x) [doc](./page.md)",
      options,
    );
    expect(html).toContain(
      '<a href="https://example.com/x" target="_blank" rel="noopener noreferrer">ext</a>',
    );
    expect(html).toContain(
      'href="/api/doc?raw=1&amp;path=%2Frepo%2Fdocs%2Fpage.md"',
    );
  });
});
describe("documentation content", () => {
  it("has unique section ids and non-empty content", () => {
    const ids = DOCS_SECTIONS.map((section) => section.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of DOCS_SECTIONS) {
      expect(section.title.length).toBeGreaterThan(0);
      expect(section.lead.length).toBeGreaterThan(0);
      expect(section.blocks.length).toBeGreaterThan(0);
    }
  });

  it("covers the whole product", () => {
    const titles = DOCS_SECTIONS.map((section) => section.title);
    for (const expected of [
      "What is KanbanPlus?",
      "The workflow",
      "Using this UI",
      "The kb CLI",
      "Connecting an agent",
      "Local and shared boards",
      "Concepts",
      "Troubleshooting",
    ]) {
      expect(titles).toContain(expected);
    }
  });

  it("teaches the one rule — claim before working", () => {
    const workflow = DOCS_SECTIONS.find((section) => section.id === "workflow");
    const text = JSON.stringify(workflow);
    expect(text).toContain("claim");
    expect(text.toLowerCase()).toContain("before starting work");
  });

  it("documents every transition verb and the drag semantics", () => {
    const ui = JSON.stringify(
      DOCS_SECTIONS.find((section) => section.id === "web-ui"),
    );
    for (const verb of ["claim", "review", "done", "reopen"]) {
      expect(ui).toContain(verb);
    }
    // and the workflow states must match the board's columns
    const workflow = JSON.stringify(
      DOCS_SECTIONS.find((section) => section.id === "workflow"),
    );
    for (const column of COLUMNS) {
      expect(workflow).toContain(column.id);
    }
  });

  it("uses only block types the renderer understands", () => {
    const known = new Set(["p", "h", "code", "ul", "table"]);
    for (const section of DOCS_SECTIONS) {
      for (const block of section.blocks) {
        expect(known.has(block.t)).toBe(true);
        if (block.t === "table") {
          expect(block.head.length).toBeGreaterThan(0);
          for (const row of block.rows) {
            expect(row).toHaveLength(block.head.length);
          }
        }
        if (block.t === "ul") {
          for (const item of block.items) {
            expect(item).toHaveLength(2);
          }
        }
      }
    }
  });

  it("explains every error code the API can return", () => {
    const troubleshooting = JSON.stringify(
      DOCS_SECTIONS.find((section) => section.id === "troubleshooting"),
    );
    for (const code of [
      "claim_conflict",
      "forbidden",
      "card_not_found",
      "revision_conflict",
      "invalid_state",
      "unauthorized",
    ]) {
      expect(troubleshooting).toContain(code);
    }
  });
});

describe("internationalisation", () => {
  it("exposes the two supported languages", () => {
    expect(LANGUAGES.map((language) => language.code).sort()).toEqual([
      "en",
      "zh",
    ]);
  });

  it("has the same keys in both languages", () => {
    const en = Object.keys(I18N.en).sort();
    const zh = Object.keys(I18N.zh).sort();
    expect(zh).toEqual(en);
  });

  it("keeps the card delete action to one word", () => {
    expect(I18N.en["drawer.delete"]).toBe("Delete");
    expect(I18N.zh["drawer.delete"]).toBe("删除");
  });

  it("uses the DSH Tasks Panel names for the Insights cockpit", () => {
    expect(I18N.en["insights.pulseTitle"]).toBe("Tasks Panel");
    expect(I18N.en["insights.row24h"]).toBe("Task Events");
    expect(I18N.en["insights.pulseChart"]).toBe("Agent & Task Trace");
    expect(I18N.zh["insights.pulseTitle"]).toBe("任务面板");
    expect(I18N.zh["insights.row24h"]).toBe("任务事件");
    expect(I18N.zh["insights.pulseChart"]).toBe("Agent 与任务轨迹");
  });

  it("has no empty or untranslated strings", () => {
    for (const [code, table] of Object.entries(I18N)) {
      for (const [key, value] of Object.entries(table)) {
        expect(value.trim().length, `${code}.${key} is empty`).toBeGreaterThan(
          0,
        );
      }
    }
    // Chinese must actually be Chinese, not a copy of English — except for
    // values that are language-neutral symbols.
    const neutral = new Set(["drawer.none"]);
    const identical = Object.keys(I18N.en).filter(
      (key) => !neutral.has(key) && I18N.zh[key] === I18N.en[key],
    );
    expect(identical).toEqual([]);
  });

  it("keeps interpolation placeholders in both languages", () => {
    for (const key of Object.keys(I18N.en)) {
      const en = (I18N.en[key].match(/\{(\w+)\}/g) ?? []).sort();
      const zh = (I18N.zh[key].match(/\{(\w+)\}/g) ?? []).sort();
      expect(zh, `placeholders differ for ${key}`).toEqual(en);
    }
  });

  it("has every board state and error code translated", () => {
    for (const column of COLUMNS) {
      expect(I18N.en[`column.${column.id}`]).toBeTruthy();
      expect(I18N.zh[`column.${column.id}`]).toBeTruthy();
    }
    for (const code of [
      "claim_conflict",
      "forbidden",
      "card_not_found",
      "revision_conflict",
      "invalid_state",
      "unauthorized",
      "invalid_input",
      "internal_error",
    ]) {
      expect(I18N.en[`error.${code}`], `en error.${code}`).toBeTruthy();
      expect(I18N.zh[`error.${code}`], `zh error.${code}`).toBeTruthy();
    }
  });

  it("translates every relative-time bucket", () => {
    for (const bucket of [
      "justNow",
      "minutes",
      "hours",
      "days",
      "months",
      "years",
    ]) {
      expect(I18N.en[`time.${bucket}`]).toBeTruthy();
      expect(I18N.zh[`time.${bucket}`]).toBeTruthy();
    }
  });
});

describe("documentation in both languages", () => {
  const sectionIds = (sections) => sections.map((section) => section.id);

  it("has the same sections in both languages", () => {
    const en = sectionIds(DOCS_SECTIONS);
    const zh = sectionIds(DOCS.zh);
    expect(zh).toEqual(en);
    expect(en.length).toBeGreaterThanOrEqual(8);
  });

  it("translates titles and leads", () => {
    for (const section of DOCS_SECTIONS) {
      const zh = DOCS.zh.find((entry) => entry.id === section.id);
      expect(zh, `missing zh section ${section.id}`).toBeDefined();
      expect(zh?.title).not.toBe(section.title);
      expect(zh?.lead).not.toBe(section.lead);
      expect(zh?.blocks.length).toBe(section.blocks.length);
    }
  });

  it("keeps table shapes identical across languages", () => {
    for (const section of DOCS_SECTIONS) {
      const zh = DOCS.zh.find((entry) => entry.id === section.id);
      if (!zh) continue;
      section.blocks.forEach((block, index) => {
        const zhBlock = zh.blocks[index];
        expect(zhBlock?.t).toBe(block.t);
        if (block.t === "table") {
          // headers are translated, but the shape must match exactly
          expect(zhBlock.head.length).toBe(block.head.length);
          expect(zhBlock.rows.length).toBe(block.rows.length);
          for (const [rowIndex, row] of block.rows.entries()) {
            expect(
              zhBlock.rows[rowIndex]?.length,
              `row ${rowIndex} width`,
            ).toBe(row.length);
          }
        }
      });
    }
  });

  it("documents the single auth switch and marks --open-access as legacy", () => {
    for (const docs of [DOCS.en, DOCS.zh]) {
      const section = docs.find((entry) => entry.id === "shared-board");
      expect(section).toBeDefined();
      const text = JSON.stringify(section);
      expect(text).toContain("--auth on|off");
      expect(text).toContain("--open-access");
      expect(text).toMatch(/legacy|旧/);
    }
  });

  it("explains runtime telemetry and the estimated board fallback", () => {
    for (const [lang, docs] of [
      ["en", DOCS.en],
      ["zh", DOCS.zh],
    ] as const) {
      const section = docs.find((entry) => entry.id === "insights");
      expect(section, `${lang} insights docs`).toBeDefined();
      const text = JSON.stringify(section);
      if (lang === "en") {
        for (const expected of [
          "Runtime live",
          "Doing owners (estimated)",
          "Inferred from events",
          "Stale",
          "No data",
          "harness",
        ]) {
          expect(text).toContain(expected);
        }
        expect(text).not.toMatch(/must (install|have) DSH/i);
      } else {
        for (const expected of [
          "实时",
          "看板推断",
          "执行中卡片负责人（估算）",
          "事件/负责人推断",
          "陈旧",
          "无数据",
          "Harness",
        ]) {
          expect(text).toContain(expected);
        }
        expect(text).not.toContain("必须先装");
      }
    }
  });
});

describe("card scope", () => {
  it("prints project, or project/direction", () => {
    expect(cardScope(card({ project: null }))).toBeNull();
    expect(cardScope(card({ project: "web" }))).toBe("web");
    expect(cardScope(card({ project: "web", subproject: "auth" }))).toBe(
      "web/auth",
    );
  });
});

describe("project filtering", () => {
  it("narrows by direction inside a project", () => {
    const cards = [
      card({ id: 1, project: "web", subproject: "auth" }),
      card({ id: 2, project: "web", subproject: "billing" }),
      card({ id: 3, project: "api", subproject: "auth" }),
    ];
    expect(filterCards(cards, { project: "web" }).map((c) => c.id)).toEqual([
      1, 2,
    ]);
    expect(
      filterCards(cards, { project: "web", subproject: "auth" }).map(
        (c) => c.id,
      ),
    ).toEqual([1]);
    expect(filterCards(cards, { subproject: "auth" }).map((c) => c.id)).toEqual(
      [1, 3],
    );
  });

  const cards = [
    {
      id: 1,
      title: "web one",
      project: "web",
      state: "todo",
      assignee: "jyxc",
    },
    {
      id: 2,
      title: "api one",
      project: "api",
      state: "todo",
      assignee: "jyxc",
    },
    { id: 3, title: "untagged", project: null, state: "todo", assignee: null },
  ].map((card) => ({
    ...card,
    body: null,
    reviewer: null,
    blockedBy: [],
    createdBy: "jyxc",
    createdAt: "",
    updatedAt: "",
    revision: 1,
  }));

  it("passes only the selected project's cards", () => {
    const web = filterCards(cards, { project: "web" });
    expect(web.map((card) => card.title)).toEqual(["web one"]);
  });

  it("shows every project when the filter is empty", () => {
    expect(filterCards(cards, { project: "" })).toHaveLength(3);
    expect(filterCards(cards, {})).toHaveLength(3);
  });

  it("is a partition: untagged cards are not in any project", () => {
    for (const project of ["web", "api"]) {
      const titles = filterCards(cards, { project }).map((c) => c.title);
      expect(titles).not.toContain("untagged");
    }
  });

  it("composes with the other filters", () => {
    expect(
      filterCards(cards, { project: "web", assignee: "jyxc" }),
    ).toHaveLength(1);
    expect(
      filterCards(cards, { project: "web", assignee: "codex" }),
    ).toHaveLength(0);
  });
});

describe("column preview and expansion", () => {
  const doneCards = (count) =>
    Array.from({ length: count }, (_, index) => ({
      id: index + 1,
      title: `finished ${index + 1}`,
      state: "done",
    }));

  it("previews the done column instead of rendering all of it", () => {
    // The constant is exported so the UI and the test agree on the preview size.
    // previewCards takes the column's own cards — renderBoard filters by state
    // first — so only done cards are passed here.
    const cards = doneCards(DONE_PREVIEW + 20).map((card) => ({
      ...card,
      project: null,
      body: null,
      assignee: null,
      reviewer: null,
      blockedBy: [],
      createdBy: "jyxc",
      createdAt: "",
      updatedAt: "",
      revision: 1,
    }));

    const preview = previewCards(cards, "done", false);
    expect(preview.shown).toBe(DONE_PREVIEW);
    expect(preview.hidden).toBe(20);
    expect(preview.collapsed).toBe(true);
  });

  it("shows everything once the column is expanded", () => {
    const cards = doneCards(DONE_PREVIEW + 5).map((card) => ({
      ...card,
      project: null,
      body: null,
      assignee: null,
      reviewer: null,
      blockedBy: [],
      createdBy: "jyxc",
      createdAt: "",
      updatedAt: "",
      revision: 1,
    }));

    const all = previewCards(cards, "done", true);
    expect(all.shown).toBe(DONE_PREVIEW + 5);
    expect(all.hidden).toBe(0);
    expect(all.collapsed).toBe(false);
  });

  it("never collapses a column that fits in the preview", () => {
    const cards = doneCards(3).map((card) => ({
      ...card,
      project: null,
      body: null,
      assignee: null,
      reviewer: null,
      blockedBy: [],
      createdBy: "jyxc",
      createdAt: "",
      updatedAt: "",
      revision: 1,
    }));

    const result = previewCards(cards, "done", false);
    expect(result.shown).toBe(3);
    expect(result.collapsed).toBe(false);
  });

  it("leaves the live columns alone", () => {
    const cards = Array.from({ length: 40 }, (_, index) => ({
      id: index + 1,
      title: `card ${index}`,
      state: "review",
      project: null,
      body: null,
      assignee: null,
      reviewer: null,
      blockedBy: [],
      createdBy: "jyxc",
      createdAt: "",
      updatedAt: "",
      revision: 1,
    }));

    // review is a live column: 40 cards must all render, preview or not
    expect(previewCards(cards, "review", false).shown).toBe(40);
    expect(previewCards(cards, "review", false).collapsed).toBe(false);
  });

  it("previews the someday shelf, like done", () => {
    const cards = Array.from({ length: DONE_PREVIEW + 3 }, (_, index) => ({
      id: index + 1,
      title: `parked ${index}`,
      state: "someday",
      project: null,
      body: null,
      assignee: null,
      reviewer: null,
      blockedBy: [],
      createdBy: "jyxc",
      createdAt: "",
      updatedAt: "",
      revision: 1,
    }));

    const preview = previewCards(cards, "someday", false);
    expect(preview.collapsed).toBe(true);
    expect(preview.hidden).toBe(3);
  });
});

const event = (type, payload = {}, over = {}) => ({
  id: 1,
  ts: "2026-01-01T00:00:00.000Z",
  actor: { type: "agent", name: "pi" },
  source: "cli",
  type,
  cardId: 3,
  payload,
  ...over,
});

describe("describeEvent", () => {
  it("names every event type the log can hold", () => {
    expect(describeEvent(event("card.created"))).toBe("created");
    expect(describeEvent(event("card.merged", { into: 7 }))).toBe(
      "merged into #7",
    );
    expect(describeEvent(event("card.updated"))).toBe("edited");
    expect(
      describeEvent(
        event("card.moved", { action: "claim", from: "todo", to: "doing" }),
      ),
    ).toBe("claim todo→doing");
    expect(describeEvent(event("card.deleted"))).toBe("deleted");
    expect(
      describeEvent(event("card.dependency_added", { blockedBy: 7 })),
    ).toBe("blocked on #7");
    expect(
      describeEvent(event("card.dependency_removed", { blockedBy: 7 })),
    ).toBe("unblocked from #7");
    expect(describeEvent(event("card.parent_set", { parent: 38 }))).toBe(
      "child of #38",
    );
    expect(describeEvent(event("card.parent_cleared"))).toBe(
      "detached from its parent",
    );
    expect(describeEvent(event("card.note_added"))).toBe("added a note");
    expect(describeEvent(event("card.note_updated", { note: 9 }))).toBe(
      "edited note #9",
    );
    expect(describeEvent(event("card.note_removed", { note: 9 }))).toBe(
      "removed note #9",
    );
  });

  it("falls back to the raw type for something it does not know", () => {
    expect(describeEvent(event("card.teleported"))).toBe("card.teleported");
  });
});

describe("mergeEvents", () => {
  const at = (id) => ({ id });

  it("dedupes by id, newest first, capped at the limit", () => {
    expect(
      mergeEvents([at(3), at(1)], [at(2), at(1)], 2).map((e) => e.id),
    ).toEqual([3, 2]);
  });

  it("ignores anything without an id", () => {
    expect(
      mergeEvents([at(1)], [{ nope: true }, null]).map((e) => e.id),
    ).toEqual([1]);
  });
});

describe("matchesEvent", () => {
  const moved = event("card.moved", {
    action: "claim",
    from: "todo",
    to: "doing",
  });
  const byId = new Map([[3, { id: 3, title: "Ship v2", project: "gala" }]]);

  it("matches everything when the query is empty", () => {
    expect(matchesEvent(moved, "", byId)).toBe(true);
  });

  it("matches the actor, the action, the id, the project and the card title", () => {
    expect(matchesEvent(moved, "pi", byId)).toBe(true);
    expect(matchesEvent(moved, "claim", byId)).toBe(true);
    expect(matchesEvent(moved, "#3", byId)).toBe(true);
    expect(matchesEvent(moved, "ship v2", byId)).toBe(true);
    // The project column is part of the page, so it is part of the search.
    expect(matchesEvent(moved, "gala", byId)).toBe(true);
    expect(matchesEvent(moved, "nothing", byId)).toBe(false);
  });

  it("finds the project of a row whose card is gone", () => {
    // The server attributes the project to every event it returns, so a
    // deleted card's rows still answer to its slug — and no board lookup can
    // answer that one.
    const orphaned = event("card.deleted", {}, { project: "gala" });
    expect(matchesEvent(orphaned, "gala", new Map())).toBe(true);
  });
});

describe("fitPageSize", () => {
  it("asks for the rows that fit, not a round number", () => {
    expect(fitPageSize(700, 42)).toBe(16);
    expect(fitPageSize(420, 42)).toBe(10);
  });

  it("never goes below the floor, however short the window", () => {
    expect(fitPageSize(0, 42)).toBe(EVENT_MIN_PAGE_SIZE);
    expect(fitPageSize(-200, 42)).toBe(EVENT_MIN_PAGE_SIZE);
    expect(fitPageSize(10, 42)).toBe(EVENT_MIN_PAGE_SIZE);
  });

  it("never goes above the ceiling, however tall the window", () => {
    expect(fitPageSize(100_000, 42)).toBe(EVENT_MAX_PAGE_SIZE);
  });

  it("falls back to the floor when the layout cannot be measured", () => {
    // A hidden page measures as NaN or zero; the caller re-measures once the
    // page is on screen, so the floor is the safe answer meanwhile.
    expect(fitPageSize(Number.NaN, 42)).toBe(EVENT_MIN_PAGE_SIZE);
    expect(fitPageSize(600, 0)).toBe(EVENT_MIN_PAGE_SIZE);
  });
});

describe("insight charts", () => {
  it("uses the official StepFun matrix mark in the model pill", () => {
    expect(MODEL_LOGOS.step).toContain(
      'd="M12 0C5.372 0 0 5.372 0 12s5.372 12 12 12 12-5.372 12-12S18.628 0 12 0zM8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z"',
    );
    expect(MODEL_LOGOS.step).toContain('fill="#00A9FF"');
    expect(MODEL_LOGOS.step).toContain('fill-rule="evenodd"');
    expect(MODEL_LOGOS.step).not.toContain("M4 18h5v-5h5V8h6V4");
  });

  it("stacks bands bottom-up, in workflow order", () => {
    const rows = [
      { someday: 1, todo: 2, doing: 3, review: 4, done: 5 },
      { someday: 0, todo: 1, doing: 0, review: 2, done: 9 },
    ];
    const totals = stackedTotals(rows, CHART_STATES);
    expect(totals).toHaveLength(CHART_STATES.length);
    // The bottom band is the first state alone...
    expect(totals[0]).toEqual([1, 0]);
    // ...and the top band is the whole board.
    expect(totals[CHART_STATES.length - 1]).toEqual([15, 12]);
    expect(totals[1]).toEqual([3, 1]);
  });

  it("averages a trailing window, starting on day one", () => {
    expect(movingAverage([1, 2, 3, 4, 5, 6, 7, 8], 7)).toEqual([
      1, 1.5, 2, 2.5, 3, 3.5, 4, 5,
    ]);
    expect(movingAverage([], 7)).toEqual([]);
  });

  it("rounds the value axis up to a human step", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(1)).toBe(1);
    expect(niceMax(3)).toBe(3);
    expect(niceMax(7)).toBe(8);
    expect(niceMax(23)).toBe(24);
    expect(niceMax(100)).toBe(100);
  });

  it("ticks a count axis on whole numbers", () => {
    expect(axisTicks(1)).toEqual([0, 1]);
    expect(axisTicks(3)).toEqual([0, 1, 2, 3]);
    expect(axisTicks(8)).toEqual([0, 2, 4, 6, 8]);
    expect(axisTicks(16)).toEqual([0, 4, 8, 12, 16]);
    expect(axisTicks(24)).toEqual([0, 6, 12, 18, 24]);
  });

  it("builds a polyline path with one decimal", () => {
    expect(
      polylinePath([
        [1, 2],
        [3.14, 4.56],
      ]),
    ).toBe("M1.0 2.0 L3.1 4.6");
    expect(polylinePath([])).toBe("");
  });

  it("spaces x labels so 90 days do not collide", () => {
    expect(tickIndices(7)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(tickIndices(30)).toEqual([0, 5, 10, 15, 20, 25, 29]);
    expect(tickIndices(90)).toEqual([0, 15, 30, 45, 60, 75, 89]);
    expect(tickIndices(1)).toEqual([0]);
  });

  it("shortens a date to month and day", () => {
    expect(shortDate("2026-10-19")).toBe("10-19");
    expect(shortDate("")).toBe("");
  });
});

describe("card links", () => {
  it("parses #/card/<id>, with or without a query", () => {
    expect(cardIdFromHash("#/card/42")).toBe(42);
    expect(cardIdFromHash("#/card/42?from=board")).toBe(42);
    expect(cardIdFromHash("card/7")).toBe(7);
  });

  it("returns null for anything that is not a card", () => {
    expect(cardIdFromHash("#/board")).toBeNull();
    expect(cardIdFromHash("#/card/")).toBeNull();
    expect(cardIdFromHash("#/card/abc")).toBeNull();
    expect(cardIdFromHash("")).toBeNull();
    expect(cardIdFromHash(undefined)).toBeNull();
  });

  it("builds the shareable path", () => {
    expect(cardPath(42)).toBe("#/card/42");
  });

  it("carries every active board filter on a board link", () => {
    expect(boardFilterHash({})).toBe("#/board");
    expect(boardFilterHash({ project: "web" })).toBe("#/board?project=web");
    expect(
      boardFilterHash({
        q: "auth flow",
        project: "web",
        subproject: "checkout",
        assignee: "anne",
        reviewer: "bob",
      }),
    ).toBe(
      "#/board?q=auth+flow&project=web&subproject=checkout&assignee=anne&reviewer=bob",
    );
  });

  it("leaves empty filters out of the board link", () => {
    expect(boardFilterHash({ project: "", reviewer: "" })).toBe("#/board");
    expect(boardFilterHash({ project: "", subproject: "checkout" })).toBe(
      "#/board",
    );
    expect(boardFilterHash({ subproject: "checkout" })).toBe("#/board");
    expect(boardFilterHash({ project: "web", subproject: "checkout" })).toBe(
      "#/board?project=web&subproject=checkout",
    );
  });
});

describe("card return origins in history", () => {
  it("writes the origin onto the card entry and keeps the state already there", () => {
    const previous = { scrollY: 120, tab: "activity" };
    const next = cardHistoryState(previous, "#/insights");

    expect(next).toEqual({
      scrollY: 120,
      tab: "activity",
      cardReturnHash: "#/insights",
    });
    expect(previous).toEqual({ scrollY: 120, tab: "activity" });
    expect(cardHistoryState(null, "#/board")).toEqual({
      cardReturnHash: "#/board",
    });
  });

  it("restores the Insights origin on Forward after Back cleared live state", () => {
    // Open from Insights: the origin is recorded on the card's entry. Back
    // leaves the card and clears the page-level origin; Forward enters the
    // card without openCard(), so only the entry state can explain the way out.
    const cardEntry = cardHistoryState({}, "#/insights");
    expect(cardReturnHashFromHistory(cardEntry, "#/board?project=web")).toBe(
      "#/insights",
    );
  });

  it("returns to the filtered board when the entry has no recorded origin", () => {
    const fallback = "#/board?project=web&subproject=checkout";

    expect(cardReturnHashFromHistory(null, fallback)).toBe(fallback);
    expect(cardReturnHashFromHistory({}, fallback)).toBe(fallback);
    expect(cardReturnHashFromHistory({ cardReturnHash: "" }, fallback)).toBe(
      fallback,
    );
    expect(cardReturnHashFromHistory({ cardReturnHash: 42 }, fallback)).toBe(
      fallback,
    );
    expect(
      cardReturnHashFromHistory(
        { cardReturnHash: "#/board?project=api" },
        fallback,
      ),
    ).toBe("#/board?project=api");
  });
});

describe("card delete return landing", () => {
  it("keeps the recorded board filters after a reload emptied live state", () => {
    const recorded =
      "#/board?q=auth&project=web&subproject=checkout&assignee=alice";

    expect(cardDeleteReturnHash(recorded, {})).toBe(recorded);
  });

  it("returns non-board origins to the live filtered board", () => {
    const filter = { q: "auth", project: "web", subproject: "checkout" };

    expect(cardDeleteReturnHash("#/insights", filter)).toBe(
      boardFilterHash(filter),
    );
  });

  it("falls back to the live board when no usable origin was recorded", () => {
    const filter = { project: "web" };
    const fallback = boardFilterHash(filter);

    expect(cardDeleteReturnHash("", filter)).toBe(fallback);
    expect(cardDeleteReturnHash(null, filter)).toBe(fallback);
    expect(cardDeleteReturnHash(42, filter)).toBe(fallback);
    expect(cardDeleteReturnHash(undefined, filter)).toBe(fallback);
  });
});

describe("filterSelectView", () => {
  it("keeps deep-linked selections while the option lists are still empty", () => {
    // A cold board render happens before cards/projects arrive. Building the
    // select must neither clear nor otherwise rewrite the filter that the URL
    // owns; unavailable values stay selectable as a temporary option.
    const filter = Object.freeze({
      q: "auth",
      project: "web",
      subproject: "checkout",
      assignee: "alice",
      reviewer: "bob",
    });
    for (const key of ["project", "subproject", "assignee", "reviewer"]) {
      const view = filterSelectView([], filter, key);
      expect(view.selected).toBe(filter[key]);
      expect(view.options).toEqual([filter[key]]);
    }
    expect(filter.project).toBe("web");
  });

  it("does not duplicate an option that the fresh list already offers", () => {
    expect(
      filterSelectView(["web", "api"], { project: "web" }, "project"),
    ).toEqual({ options: ["web", "api"], selected: "web" });
    expect(filterSelectView(["web"], { project: "" }, "project")).toEqual({
      options: ["web"],
      selected: "",
    });
  });
});

describe("subprojectOptions", () => {
  const cards = [
    card({ id: 1, project: "web", subproject: "checkout" }),
    card({ id: 2, project: "web", subproject: "billing" }),
    card({ id: 3, project: "web", subproject: "checkout" }),
    card({ id: 4, project: "api", subproject: "auth" }),
    card({ id: 5, project: "api" }),
    card({ id: 6, project: "web" }),
  ];

  it("offers no directions until a project is chosen", () => {
    expect(subprojectOptions(cards, "")).toEqual([]);
    expect(subprojectOptions(cards)).toEqual([]);
  });

  it("offers only the chosen project's directions, sorted and unique", () => {
    expect(subprojectOptions(cards, "web")).toEqual(["billing", "checkout"]);
    expect(subprojectOptions(cards, "api")).toEqual(["auth"]);
    expect(subprojectOptions(cards, "missing")).toEqual([]);
  });
});

describe("markdown inline emphasis and URL safety edge cases", () => {
  const options = {
    resolveHref: (href) => resolveDocRef(href, "/repo/docs/design.md"),
    resolveSrc: (src) => resolveDocRef(src, "/repo/docs/design.md"),
  };

  it("nests emphasis with star and underscore delimiters", () => {
    expect(markdownToHtml("___foo___", options)).toBe(
      "<p><em><strong>foo</strong></em></p>",
    );
    expect(markdownToHtml("__foo _bar_ baz__", options)).toBe(
      "<p><strong>foo <em>bar</em> baz</strong></p>",
    );
    expect(markdownToHtml("_before **after_ end**", options)).toBe(
      "<p><em>before **after</em> end**</p>",
    );
    expect(markdownToHtml("💡_idea_💡", options)).toBe(
      "<p>💡<em>idea</em>💡</p>",
    );
    expect(markdownToHtml("*foo **bar** baz*", options)).toBe(
      "<p><em>foo <strong>bar</strong> baz</em></p>",
    );
    expect(markdownToHtml("_a *b_ c*", options)).toBe(
      "<p><em>a *b</em> c*</p>",
    );
  });

  it("protects inline code and bare URL underscores", () => {
    expect(markdownToHtml("_read `name_` now_", options)).toBe(
      "<p><em>read <code>name_</code> now</em></p>",
    );
    const url = "https://example.com/a/_b_/c";
    const html = markdownToHtml(url, options);
    expect(html).toContain(`href="${url}"`);
    expect(html).toContain(`>${url}</a>`);
    expect(html).not.toContain("<em>");
  });

  it("rejects control-character and scheme-obfuscated links", () => {
    for (const href of [
      "\u0001javascript:alert(1)",
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
    ]) {
      const html = markdownToHtml(`[x](${href})`);
      expect(html).not.toContain("<a ");
      expect(html.toLowerCase()).not.toMatch(/javascript:|data:|vbscript:/);
      expect(html).toContain("x");
    }
    expect(
      markdownToHtml("[x](\u0001javascript:alert(1))", options),
    ).not.toContain("<a ");
    expect(
      markdownToHtml("[x](data:text/html,<script>alert(1)</script>)", options),
    ).not.toContain("<a ");
  });

  it("keeps legitimate external and relative document links", () => {
    expect(markdownToHtml("[x](https://example.com/a)", options)).toContain(
      'href="https://example.com/a"',
    );
    expect(markdownToHtml("[doc](docs/design.md)", options)).toContain(
      'href="/api/doc?raw=1&amp;path=%2Frepo%2Fdocs%2Fdocs%2Fdesign.md"',
    );
    expect(markdownToHtml("[doc](docs/design.md)")).toContain(
      'href="docs/design.md"',
    );
    expect(markdownToHtml("[mail](mailto:dev@example.com)")).toContain(
      'href="mailto:dev@example.com"',
    );
  });

  it("keeps unclosed emphasis linear and verbatim", () => {
    for (const body of [
      "_a ".repeat(2000),
      "_a ".repeat(6667),
      "*a ".repeat(6667),
    ]) {
      const started = performance.now();
      const html = markdownToHtml(body, options);
      const elapsed = performance.now() - started;
      expect(html).toBe(`<p>${body}</p>`);
      expect(elapsed).toBeLessThan(100);
    }
  });

  it("escapes ampersands in href and src so entities cannot become a URL", () => {
    const external = markdownToHtml("[label](https&#58;//example.test/a)");
    expect(external).not.toContain("&#58;");
    expect(external).toContain("&amp;#58;//example.test/a");
    expect(external).not.toContain('target="_blank"');

    const scheme = markdownToHtml("[x](javascript&#58;alert(1))");
    expect(scheme).not.toContain("javascript:");
    expect(scheme).not.toContain("&#58;");
    expect(scheme).toContain("javascript&amp;#58;alert(1");

    const image = markdownToHtml("![a](./p.png?x=1&y=2)", options);
    expect(image).toContain('src="/api/doc?raw=1&amp;path=');
    expect(image).not.toContain("raw=1&path=");
  });

  it("renders deeply nested closed emphasis without a stack overflow", () => {
    for (const marker of ["*", "_"]) {
      const depth = 20000;
      const body = marker.repeat(depth) + "x" + marker.repeat(depth);
      const started = performance.now();
      const html = markdownToHtml(body, options);
      const elapsed = performance.now() - started;
      expect(html).toBe(
        `<p>${"<strong>".repeat(depth / 2)}x${"</strong>".repeat(depth / 2)}</p>`,
      );
      expect(elapsed).toBeLessThan(1000);
    }
  });

  it("returns URL trailing delimiters to the emphasis that wraps them", () => {
    expect(markdownToHtml("_see https://example.com/a_b_c_", options)).toBe(
      '<p><em>see <a href="https://example.com/a_b_c" target="_blank" rel="noopener noreferrer">https://example.com/a_b_c</a></em></p>',
    );
    expect(markdownToHtml("**see https://example.com/a_b_c**", options)).toBe(
      '<p><strong>see <a href="https://example.com/a_b_c" target="_blank" rel="noopener noreferrer">https://example.com/a_b_c</a></strong></p>',
    );
    expect(markdownToHtml("_see https://example.com/a_b_c__", options)).toBe(
      '<p><em>see <a href="https://example.com/a_b_c" target="_blank" rel="noopener noreferrer">https://example.com/a_b_c</a></em>_</p>',
    );
    expect(markdownToHtml("**see https://example.com/a_b_c***", options)).toBe(
      '<p><strong>see <a href="https://example.com/a_b_c" target="_blank" rel="noopener noreferrer">https://example.com/a_b_c</a></strong>*</p>',
    );
    for (const url of [
      "https://example.com/a/_b_/c",
      "https://example.com/path_",
      "https://example.com/a_*_",
    ]) {
      const html = markdownToHtml(url, options);
      expect(html).toContain(`href="${url}"`);
      expect(html).toContain(`>${url}</a>`);
    }
  });

  it("closes mixed emphasis runs around a bare URL without polluting href", () => {
    expect(
      markdownToHtml(" **_see https://example.com/a_b_c_** ", options),
    ).toBe(
      '<p> <strong><em>see <a href="https://example.com/a_b_c" target="_blank" rel="noopener noreferrer">https://example.com/a_b_c</a></em></strong> </p>',
    );
    expect(
      markdownToHtml(" _**see https://example.com/a_b_c**_ ", options),
    ).toBe(
      '<p> <em><strong>see <a href="https://example.com/a_b_c" target="_blank" rel="noopener noreferrer">https://example.com/a_b_c</a></strong></em> </p>',
    );
    const standalone = markdownToHtml("https://example.com/a_*_", options);
    expect(standalone).toContain('href="https://example.com/a_*_"');
    expect(standalone).toContain(">https://example.com/a_*_</a>");
  });

  it("stays linear on repeated unclosed link openers", () => {
    const body = "[a ".repeat(4000);
    const started = performance.now();
    const html = markdownToHtml(body, options);
    expect(html).toBe(`<p>${body}</p>`);
    expect(performance.now() - started).toBeLessThan(100);

    const large = "[a ".repeat(100000);
    const largeStarted = performance.now();
    expect(markdownToHtml(large, options)).toBe(`<p>${large}</p>`);
    expect(performance.now() - largeStarted).toBeLessThan(200);
  });

  it("folds back repeated trailing URL delimiters in linear time", () => {
    const body = "https://e.test/x_ ".repeat(24000);
    markdownToHtml("https://e.test/x_ ".repeat(200), options);
    let html = "";
    let elapsed = Infinity;
    for (let sample = 0; sample < 5; sample += 1) {
      const started = performance.now();
      html = markdownToHtml(body, options);
      elapsed = Math.min(elapsed, performance.now() - started);
    }
    expect(html.startsWith('<p><a href="https://e.test/x_"')).toBe(true);
    expect(html.endsWith(">https://e.test/x_</a> </p>")).toBe(true);
    expect(html.match(/<a /g)?.length).toBe(24000);
    expect(elapsed).toBeLessThan(300);
  });

  it("caches bracket close lookups before a trailing link", () => {
    for (const count of [4000, 200000]) {
      const body = `${"[a ".repeat(count)}] stray [ok](https://example.test/a)`;
      const started = performance.now();
      const html = markdownToHtml(body, options);
      const elapsed = performance.now() - started;
      expect(html).toContain(
        '<a href="https://example.test/a" target="_blank" rel="noopener noreferrer">ok</a>',
      );
      expect(html.match(/<a /g)?.length).toBe(1);
      expect(elapsed).toBeLessThan(300);
    }
  });
});
describe("runtime series payloads", () => {
  it("keeps separate sample runs separate and drops malformed points", () => {
    expect(runtimeSeriesSegments(undefined)).toEqual([]);
    expect(runtimeSeriesSegments({ segments: "nope" })).toEqual([]);
    expect(
      runtimeSeriesSegments({
        segments: [
          [
            { ts: "2026-06-01T10:00:00.000Z", running: 2 },
            { ts: "not-a-date", running: 9 },
            { ts: "2026-06-01T10:00:30.000Z", running: "3" },
            { ts: "2026-06-01T10:01:00.000Z", running: 4 },
          ],
          [
            { ts: "2026-06-01T10:02:00.000Z", running: 0 },
            { ts: "2026-06-01T10:02:30.000Z", running: -1 },
          ],
          [],
        ],
      }),
    ).toEqual([
      [
        { ts: "2026-06-01T10:00:00.000Z", running: 2 },
        { ts: "2026-06-01T10:01:00.000Z", running: 4 },
      ],
      [{ ts: "2026-06-01T10:02:00.000Z", running: 0 }],
    ]);
  });

  it("separates no telemetry from a real zero peak", () => {
    expect(runtimeSeriesChart(undefined)).toEqual({
      segments: [],
      hasTelemetry: false,
      peak: null,
      scaleMax: 1,
    });
    expect(runtimeSeriesNotice(undefined)).toBe("insights.pulseRuntimeEmpty");
    const zero = runtimeSeriesChart({
      segments: [
        [
          { ts: "2026-06-01T10:00:00.000Z", running: 0 },
          { ts: "2026-06-01T10:00:30.000Z", running: 0 },
        ],
      ],
    });
    expect(zero.hasTelemetry).toBe(true);
    expect(runtimeSeriesNotice({ segments: [[]] })).toBe(
      "insights.pulseRuntimeEmpty",
    );
    expect(
      runtimeSeriesNotice({
        segments: [[{ ts: "2026-06-01T10:00:00.000Z", running: 0 }]],
      }),
    ).toBeNull();
    expect(zero.peak).toBe(0);
    // 1 is only the drawing divisor, never the reported peak.
    expect(zero.scaleMax).toBe(1);
    expect(
      runtimeSeriesChart({
        segments: [[{ ts: "2026-06-01T10:00:00.000Z", running: 3 }]],
      }),
    ).toMatchObject({ peak: 3, scaleMax: 3 });
  });

  it("labels the right axis edge Now only when the range ends now", () => {
    const now = Date.parse("2026-06-01T12:00:00.000Z");
    expect(pulseAxisEndShowsNow("2026-06-01T12:00:00.000Z", now)).toBe(true);
    expect(pulseAxisEndShowsNow("2026-06-01T11:59:30.000Z", now)).toBe(true);
    expect(pulseAxisEndShowsNow("2026-06-01T11:58:00.000Z", now)).toBe(false);
    expect(pulseAxisEndShowsNow("not-a-date", now)).toBe(false);
  });

  it("names the missing runtime telemetry state in both languages", () => {
    expect(I18N.en["insights.pulseRuntimeEmpty"]).toBe(
      "No runtime telemetry in this range",
    );
    expect(I18N.zh["insights.pulseRuntimeEmpty"]).toBe("所选范围无运行时遥测");
  });
});

describe("web theme modes", () => {
  it("defaults to following the system for missing or unknown stored values", () => {
    expect(normaliseThemeMode(null)).toBe("system");
    expect(normaliseThemeMode(undefined)).toBe("system");
    expect(normaliseThemeMode("sepia")).toBe("system");
    expect(normaliseThemeMode("light")).toBe("light");
    expect(normaliseThemeMode("dark")).toBe("dark");
  });

  it("cycles follow-system → light → dark and back", () => {
    expect(nextThemeMode("system")).toBe("light");
    expect(nextThemeMode("light")).toBe("dark");
    expect(nextThemeMode("dark")).toBe("system");
    expect(nextThemeMode("bogus")).toBe("light");
  });

  it("resolves explicit modes and follows the system only in system mode", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("has theme labels in both languages", () => {
    for (const language of LANGUAGES) {
      for (const mode of ["system", "light", "dark"]) {
        expect(I18N[language.code][`theme.mode.${mode}`]).toBeTruthy();
      }
      expect(I18N[language.code]["theme.toggle"]).toBeTruthy();
    }
  });
});
