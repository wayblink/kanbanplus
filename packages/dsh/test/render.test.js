import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "client.js"), "utf8");

/** One card as `ukb board --json --brief` emits it. */
function card(id, title, project, extra = {}) {
  return {
    id,
    title,
    state: "todo",
    project,
    subproject: null,
    assignee: null,
    reviewer: null,
    priority: "normal",
    blockedBy: [],
    parent: null,
    children: [],
    mergedInto: null,
    notes: [],
    updatedAt: new Date().toISOString(),
    ...extra,
  };
}

/** A ready board over the five state lists. */
function boardOf({
  todo = [],
  doing = [],
  review = [],
  done = [],
  someday = [],
}) {
  return {
    todo,
    doing,
    review,
    done,
    someday,
    identity: { owner: "jyxc", agent: "dsh" },
    generatedAt: new Date().toISOString(),
  };
}

/** A ready board with one card in each of two projects. */
function board() {
  return boardOf({
    todo: [
      card(1, "Ukanban card", "using-kanban"),
      card(2, "Iceberg card", "iceberg"),
    ],
  });
}

/** One row of the 24h state-transition list. */
function transition(id, cardId, action, from, to, extra = {}) {
  return {
    id,
    cardId,
    title: `${action} transition ${id}`,
    project: "using-kanban",
    from,
    to,
    action,
    actor: "agent",
    model: null,
    ts: new Date(Date.now() - id * 60_000).toISOString(),
    ...extra,
  };
}

/** A rolling-24h telemetry block with four transitions by default. */
function pulse24h(transitionsList, extra = {}) {
  const now = Date.now();
  return {
    from: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
    to: new Date(now).toISOString(),
    done: 28,
    created: 12,
    net: 16,
    transitions: transitionsList.length,
    activeCards: 41,
    previous: { done: 12, created: 9 },
    actors: { humans: 1, agents: 12 },
    peakHour: now,
    hourly: [],
    projects: [],
    recentWins: [],
    transitionsList,
    ...extra,
  };
}

/** A promise the test resolves by hand, to hold a cockpit request open. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One scoped cockpit answer with a live row and a selected-period pulse. */
function cockpitFrame(project, live, pulseOverrides = {}) {
  return {
    project,
    generatedAt: new Date().toISOString(),
    live,
    last24h: pulse24h([], {
      done: 0,
      created: 0,
      net: 0,
      activeCards: 0,
      previous: { done: 0, created: 0 },
      actors: { humans: 0, agents: 0 },
      ...pulseOverrides,
    }),
  };
}

test("the sidebar shows the live + rolling 24h telemetry cockpit", () => {
  const state = board();
  state.live = {
    doing: 3,
    review: 2,
    todo: 5,
    activeAgents: 3,
    mainAgents: 2,
    subagents: 1,
    runningAgents: 3,
    orchestratingAgents: 1,
    idleAgents: 23,
    source: "runtime",
    models: [
      { family: "deepseek", label: "DeepSeek", agents: 2, cards: 0 },
      { family: "gemini", label: "Gemini", agents: 1, cards: 0 },
      { family: "step", label: "Step", agents: 6, cards: 0 },
    ],
  };
  const now = Date.now();
  state.last24h = pulse24h([
    transition(1, 101, "claim", "todo", "doing", {
      title: "Claimed card",
      ts: new Date(now - 3_600_000).toISOString(),
      model: "deepseek/deepseek-chat",
    }),
    transition(2, 102, "review", "doing", "review", {
      title: "Reviewed card",
      project: "iceberg",
      ts: new Date(now - 1_800_000).toISOString(),
    }),
    transition(3, 103, "done", "review", "done", {
      title: "Done card",
      ts: new Date(now - 600_000).toISOString(),
    }),
    transition(4, 104, "move", "todo", "review", {
      title: "Moved card",
      project: null,
      ts: new Date(now - 60_000).toISOString(),
    }),
  ]);
  const tree = renderPanel({ state });
  const text = JSON.stringify(tree);
  for (const expected of [
    "Tasks Panel",
    "LIVE STATUS · NOW",
    "Task Events",
    "Active Agents",
    "2 main · 1 sub-agent · 1 orchestrating · 23 idle",
    "DeepSeek 2",
    "Gemini 1",
    "Step 6",
    "Completed",
    "+16 vs previous period",
    "Net Cleared",
    "Momentum",
    "Contributors",
    "Agent & Task Trace",
    "Click legend pills to toggle",
  ]) {
    assert.ok(text.includes(expected), `missing cockpit value ${expected}`);
  }
  const nodes = elementNodes(tree);
  assert.ok(
    !nodes.some(
      (node) =>
        node.props?.className === "kp-sub" ||
        node.props?.className === "kp-live-pill",
    ),
    "the cockpit header omits explanatory text and the live-source badge",
  );
  const stepLogo = nodes.find(
    (node) =>
      node.type === "svg" &&
      node.props?.viewBox === "0 0 24 24" &&
      node.props?.fill === "#00A9FF",
  );
  assert.ok(stepLogo, "Step uses the official StepFun brand color");
  const stepPath = elementNodes(stepLogo).find((node) => node.type === "path");
  assert.equal(
    stepPath?.props.d,
    "M12 0C5.372 0 0 5.372 0 12s5.372 12 12 12 12-5.372 12-12S18.628 0 12 0zM8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z",
    "the sidebar uses the official circular matrix path",
  );
  assert.equal(stepLogo.props.fillRule, "evenodd");
  assert.ok(!text.includes("M4 18h5v-5h5V8h6V4"), "the placeholder is gone");
  assert.equal(
    nodes.filter((node) => node.props?.["data-dot"] === true).length,
    4,
    "one scatter dot per recorded transition",
  );
  assert.equal(controls(tree, "claim").length, 1, "one legend pill per action");
  assert.ok(textOf(controls(tree, "claim")[0]).includes("1"));
  assert.ok(textOf(controls(tree, "review")[0]).includes("1"));
  assert.ok(textOf(controls(tree, "done")[0]).includes("1"));
  assert.ok(textOf(controls(tree, "move")[0]).includes("1"));

  const active = statText(tree, "Active Agents");
  assert.ok(active.includes("3"), "active agent count");
  assert.ok(
    active.includes("2 main · 1 sub-agent · 1 orchestrating · 23 idle"),
  );
  assert.equal(controls(tree, "toggle-cockpit").length, 1);
  const completed = statText(tree, "Completed");
  assert.ok(completed.includes("28"));
  assert.ok(completed.includes("+16 vs previous period"));
  assert.ok(completed.includes("Created 12"));
  assert.ok(statText(tree, "Net Cleared").includes("+16"));
  assert.ok(statText(tree, "Momentum").includes("41 cards · 4 transitions"));
  assert.ok(statText(tree, "Contributors").includes("13"));
  assert.ok(statText(tree, "Contributors").includes("1 human · 12 agents"));
  assert.ok(statText(tree, "In Progress").includes("3"), "doing tile");
  assert.ok(
    textOf(statNode(tree, "In Progress")).includes("Cards currently claimed"),
  );
});

test("the cockpit collapses to its header and remembers the choice", () => {
  const state = board();
  state.live = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 0,
    mainAgents: 0,
    subagents: 0,
    source: "runtime",
    models: [],
  };
  state.last24h = pulse24h([]);
  const panel = interactivePanel({ state });
  let tree = panel.render();
  const toggle = controls(tree, "toggle-cockpit")[0];
  assert.ok(toggle, "collapse control is rendered");
  const cockpitPanel = elementNodes(tree).find(
    (node) => node.props?.className === "kp-panel",
  );
  assert.ok(
    cockpitPanel?.children?.includes(toggle),
    "the chevron belongs to the panel corner, not the wrapping controls row",
  );
  assert.equal(toggle.props["aria-expanded"], true);
  assert.equal(textOf(toggle), "▾", "expanded cockpit uses a down chevron");
  assert.equal(toggle.props.title, "Collapse Tasks Panel");
  assert.equal(toggle.props["aria-label"], "Collapse Tasks Panel");
  toggle.props.onClick();
  tree = panel.render();
  const collapsed = controls(tree, "toggle-cockpit")[0];
  assert.equal(
    elementNodes(tree).find((node) =>
      node.props?.className?.split(" ").includes("kp-panel"),
    )?.props.className,
    "kp-panel is-collapsed",
    "collapsed panel gets its compact header styling",
  );
  assert.equal(collapsed.props["aria-expanded"], false);
  assert.equal(
    textOf(collapsed),
    "▸",
    "collapsed cockpit uses a right chevron",
  );
  assert.equal(collapsed.props.title, "Expand Tasks Panel");
  assert.equal(collapsed.props["aria-label"], "Expand Tasks Panel");
  assert.ok(!JSON.stringify(tree).includes("LIVE STATUS · NOW"));
  collapsed.props.onClick();
  tree = panel.render();
  assert.equal(
    controls(tree, "toggle-cockpit")[0].props["aria-expanded"],
    true,
  );
  assert.ok(JSON.stringify(tree).includes("LIVE STATUS · NOW"));
});

test("the cockpit accepts the legacy dsh live source as runtime telemetry", () => {
  const state = board();
  state.live = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 1,
    mainAgents: 1,
    subagents: 0,
    runningAgents: 1,
    source: "dsh",
    models: [{ family: "deepseek", label: "DeepSeek", agents: 1, cards: 0 }],
  };
  state.last24h = pulse24h([]);
  const text = JSON.stringify(renderPanel({ state }));
  assert.ok(text.includes("1 main · 0 sub-agent"));
  assert.ok(!text.includes("1 model families active"));
});

test("fresh runtime telemetry names its harness sources and update time", () => {
  const state = board();
  const live = {
    doing: 1,
    review: 0,
    todo: 0,
    activeAgents: 3,
    mainAgents: 2,
    subagents: 1,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    sources: ["pi", "codex"],
    updatedAt: new Date().toISOString(),
    ttlMs: 60_000,
    models: [
      { family: "deepseek", label: "DeepSeek", agents: 2, cards: 0 },
      { family: "gemini", label: "Gemini", agents: 1, cards: 0 },
    ],
  };
  const frame = cockpitFrame(null, live, { done: 3 });
  const tree = renderPanel({
    state,
    cockpit: {
      status: "ready",
      data: frame,
      error: null,
      receivedAt: Date.now(),
    },
  });
  const text = textOf(tree);
  for (const expected of [
    "Active Agents · Runtime",
    "Runtime live",
    "Harness sources: pi, codex",
    "LIVE STATUS · NOW",
  ]) {
    assert.ok(
      text.includes(expected),
      `missing runtime telemetry text ${expected}`,
    );
  }
  assert.ok(
    JSON.stringify(tree).includes("DeepSeek 2"),
    "the runtime model chips stay rendered",
  );
  assert.match(text, /Updated \d{2}:\d{2}:\d{2}/);
  assert.ok(!text.includes("Fetched "));
  assert.ok(!text.includes("Doing owners (estimated)"));
  assert.ok(!text.includes("Board estimated"));
  const root = elementNodes(tree).find(
    (node) => node.props?.["data-live-state"] !== undefined,
  );
  assert.equal(root?.props?.["data-live-state"], "runtime");
});

test("a legacy runtime frame without a snapshot time labels the fetched time", () => {
  const live = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 1,
    mainAgents: 1,
    subagents: 0,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    sources: ["pi"],
    models: [],
  };
  const tree = renderPanel({
    state: board(),
    cockpit: {
      status: "ready",
      data: cockpitFrame(null, live, { done: 0 }),
      error: null,
      receivedAt: Date.now(),
    },
  });
  const text = textOf(tree);
  assert.match(text, /Fetched \d{2}:\d{2}:\d{2}/);
  assert.ok(!text.includes("Updated "));
  assert.ok(text.includes("Runtime live"));
});

test("the cockpit poll swaps a fresh runtime frame for an expired snapshot", async () => {
  const state = board();
  state.last24h = pulse24h([]);
  const baseLive = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 1,
    mainAgents: 1,
    subagents: 0,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    sources: ["pi"],
    models: [],
  };
  let cockpitAttempts = 0;
  const fetchMock = async (url) => {
    const target = String(url);
    if (target.includes("/api/ukb/cockpit")) {
      cockpitAttempts += 1;
      const live =
        cockpitAttempts === 1
          ? {
              ...baseLive,
              updatedAt: new Date().toISOString(),
              ttlMs: 60_000,
            }
          : {
              ...baseLive,
              updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
              ttlMs: 60_000,
            };
      return {
        ok: true,
        text: async () => JSON.stringify(cockpitFrame(null, live)),
      };
    }
    return { ok: true, text: async () => JSON.stringify(state) };
  };
  const panel = interactivePanel({
    state,
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let dispose = () => {};
  try {
    panel.render();
    dispose = panel.flushEffects();
    await flushPromises();
    let tree = panel.render();
    assert.ok(textOf(tree).includes("Runtime live"));
    assert.equal(cockpitAttempts, 1);

    // The fake clock does not advance; fire the 20s poll by hand. The board
    // refresh and the cockpit share that period.
    const polls = (panel.intervals ?? []).filter(
      (entry) => !entry.cleared && entry.ms === 20_000,
    );
    assert.ok(polls.length >= 2, "both independent polls are scheduled");
    for (const poll of polls) poll.fn();
    await flushPromises(10);
    tree = panel.render();
    const text = textOf(tree);
    assert.equal(cockpitAttempts, 2);
    assert.ok(
      text.includes("Stale"),
      "fresh receipt does not revive an old snapshot",
    );
    assert.ok(!text.includes("Runtime live"));
    const root = elementNodes(tree).find(
      (node) => node.props?.["data-live-state"] !== undefined,
    );
    assert.equal(root?.props?.["data-live-state"], "stale");
  } finally {
    dispose();
  }
});

test("an empty board still shows a fresh runtime cockpit", () => {
  const live = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 0,
    mainAgents: 0,
    subagents: 0,
    orchestratingAgents: 0,
    idleAgents: 2,
    source: "runtime",
    sources: ["pi"],
    updatedAt: new Date().toISOString(),
    ttlMs: 60_000,
    runtimeState: "empty",
    models: [],
  };
  const tree = renderPanel({
    state: boardOf({}),
    cockpit: {
      status: "ready",
      data: cockpitFrame(null, live),
      error: null,
      receivedAt: Date.now(),
    },
  });
  const text = textOf(tree);
  assert.ok(text.includes("Tasks Panel"));
  assert.ok(text.includes("Runtime live"));
  assert.ok(text.includes("0 main · 0 sub-agent · 0 orchestrating · 2 idle"));
  assert.ok(!text.includes("No data"));
});

test("board fallback labels owners and models as estimates, never live agents", () => {
  const state = board();
  const live = {
    doing: 2,
    review: 1,
    todo: 0,
    activeAgents: 2,
    runningAgents: 2,
    mainAgents: 0,
    subagents: 2,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "board",
    models: [{ family: "deepseek", label: "DeepSeek", agents: 2, cards: 2 }],
  };
  const frame = cockpitFrame(null, live, { done: 1 });
  const tree = renderPanel({
    state,
    cockpit: {
      status: "ready",
      data: frame,
      error: null,
      receivedAt: Date.now(),
    },
  });
  const text = textOf(tree);
  for (const expected of [
    "Doing owners (estimated)",
    "Board estimated",
    "Inferred from events / owners",
    "BOARD ESTIMATE · NOW",
    "Inferred from Doing cards and the latest recorded card event",
    "Inferred from events / owners",
  ]) {
    assert.ok(
      text.includes(expected),
      `missing board estimate text ${expected}`,
    );
  }
  assert.ok(!text.includes("Active Agents"));
  assert.ok(!/\bLIVE\b/.test(text), "no unconditional LIVE label");
  assert.ok(!text.includes("LIVE STATUS · NOW"));
  assert.match(text, /Fetched \d{2}:\d{2}:\d{2}/);
  const root = elementNodes(tree).find(
    (node) => node.props?.["data-live-state"] !== undefined,
  );
  assert.equal(root?.props?.["data-live-state"], "board");
});

test("empty telemetry renders a clear no-data state", () => {
  const state = board();
  const live = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 0,
    mainAgents: 0,
    subagents: 0,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "board",
    models: [],
  };
  const frame = cockpitFrame(null, live, {
    done: 0,
    created: 0,
    net: 0,
    activeCards: 0,
    previous: { done: 0, created: 0 },
    actors: { humans: 0, agents: 0 },
  });
  const tree = renderPanel({
    state,
    cockpit: {
      status: "ready",
      data: frame,
      error: null,
      receivedAt: Date.now(),
    },
  });
  const text = textOf(tree);
  for (const expected of [
    "Doing owners (estimated)",
    "No data",
    "No runtime snapshot and no Doing cards to estimate.",
    "NO DATA · NOW",
  ]) {
    assert.ok(text.includes(expected), `missing empty state text ${expected}`);
  }
  assert.ok(!/\bLIVE\b/.test(text));

  const runtimeLive = {
    ...live,
    source: "runtime",
    idleAgents: 3,
    sources: ["pi"],
    updatedAt: new Date().toISOString(),
    ttlMs: 60_000,
    runtimeState: "empty",
  };
  const runtimeTree = renderPanel({
    state,
    cockpit: {
      status: "ready",
      data: cockpitFrame(null, runtimeLive),
      error: null,
      receivedAt: Date.now(),
    },
  });
  const runtimeText = textOf(runtimeTree);
  assert.ok(runtimeText.includes("Active Agents · Runtime"));
  assert.ok(runtimeText.includes("Runtime live"));
  assert.ok(runtimeText.includes("LIVE STATUS · NOW"));
  assert.ok(
    runtimeText.includes("0 main · 0 sub-agent · 0 orchestrating · 3 idle"),
    "an explicitly empty runtime still shows its idle count",
  );
  assert.ok(runtimeText.includes("Harness source: pi"));
  assert.ok(!runtimeText.includes("No data"));

  const noLiveFrame = {
    project: null,
    generatedAt: new Date().toISOString(),
    live: null,
    last24h: pulse24h([]),
  };
  const missingTree = renderPanel({
    state,
    cockpit: {
      status: "ready",
      data: noLiveFrame,
      error: null,
      receivedAt: Date.now(),
    },
  });
  const missingText = textOf(missingTree);
  assert.ok(missingText.includes("Agent activity"));
  assert.ok(missingText.includes("No data"));
  assert.ok(missingText.includes("No live telemetry for this scope yet."));
  assert.ok(!/\bLIVE\b/.test(missingText));
});

test("a failed cockpit refresh keeps the last data and marks it Stale", async () => {
  const state = board();
  const live = {
    doing: 1,
    review: 0,
    todo: 0,
    activeAgents: 2,
    mainAgents: 1,
    subagents: 1,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    models: [],
  };
  const frame = cockpitFrame(null, live, { done: 4 });
  let cockpitAttempts = 0;
  const fetchMock = async (url) => {
    const target = String(url);
    if (!target.includes("/api/ukb/cockpit")) {
      return { ok: true, text: async () => JSON.stringify(state) };
    }
    cockpitAttempts += 1;
    if (cockpitAttempts === 1) {
      return { ok: true, text: async () => JSON.stringify(frame) };
    }
    return {
      ok: false,
      status: 500,
      text: async () =>
        JSON.stringify({
          error: { code: "server_error", message: "backend down" },
        }),
    };
  };
  const panel = interactivePanel({
    state,
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.ok(statText(tree, "Active Agents").includes("2"));
  assert.ok(textOf(tree).includes("Runtime live"));
  dispose();

  controls(tree, "reset-pulse-range")[0].props.onClick();
  tree = panel.render();
  dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  const text = textOf(tree);
  assert.ok(cockpitAttempts >= 2, "the refresh was attempted again");
  assert.ok(
    text.includes(
      "Last successful update; refresh failed: backend down. Data may be out of date.",
    ),
    "the retained snapshot explains why it is stale",
  );
  assert.ok(text.includes("Stale"));
  assert.ok(
    statText(tree, "Active Agents").includes("2"),
    "last live data is kept",
  );
  assert.ok(statText(tree, "Completed").includes("4"), "last history is kept");
  assert.ok(
    !text.includes("Runtime live"),
    "stale data never claims to be live",
  );
  assert.ok(!text.includes("LIVE STATUS · NOW"));
  const root = elementNodes(tree).find(
    (node) => node.props?.["data-live-state"] !== undefined,
  );
  assert.equal(root?.props?.["data-live-state"], "stale");
  dispose();
});

test("stale runtime freshness is shown as Stale, never live", () => {
  const state = board();
  const live = {
    doing: 1,
    review: 0,
    todo: 0,
    activeAgents: 2,
    mainAgents: 1,
    subagents: 1,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    freshness: "stale",
    models: [],
  };
  const tree = renderPanel({
    state,
    cockpit: {
      status: "ready",
      data: cockpitFrame(null, live, { done: 1 }),
      error: null,
      receivedAt: Date.now(),
    },
  });
  const text = textOf(tree);
  assert.ok(text.includes("Stale"));
  assert.ok(
    text.includes("Snapshot no longer fresh; data may be out of date."),
  );
  assert.ok(!text.includes("Runtime live"));
  assert.ok(!text.includes("LIVE STATUS · NOW"));
  const root = elementNodes(tree).find(
    (node) => node.props?.["data-live-state"] !== undefined,
  );
  assert.equal(root?.props?.["data-live-state"], "stale");

  const { freshness: _freshness, ...liveWithoutMarker } = live;
  const oldFrame = {
    ...cockpitFrame(
      null,
      {
        ...liveWithoutMarker,
        updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        ttlMs: 60_000,
      },
      { done: 1 },
    ),
  };
  const oldTree = renderPanel({
    state,
    cockpit: {
      status: "ready",
      data: oldFrame,
      error: null,
      receivedAt: Date.now(),
    },
  });
  const oldRoot = elementNodes(oldTree).find(
    (node) => node.props?.["data-live-state"] !== undefined,
  );
  assert.equal(oldRoot?.props?.["data-live-state"], "stale");
  assert.ok(textOf(oldTree).includes("Stale"));
  assert.ok(!textOf(oldTree).includes("Runtime live"));
});

test("ages a merged runtime frame by the earliest writer expiry, not updatedAt + ttl", () => {
  const now = Date.now();
  const live = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 2,
    mainAgents: 2,
    subagents: 0,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    sources: ["codex", "pi"],
    updatedAt: new Date(now).toISOString(),
    ttlMs: 60_000,
    expiresAt: new Date(now - 1).toISOString(),
    models: [],
  };
  const expired = renderPanel({
    state: board(),
    cockpit: {
      status: "ready",
      data: cockpitFrame(null, live, { done: 1 }),
      error: null,
      receivedAt: now,
    },
  });
  const expiredText = textOf(expired);
  assert.ok(expiredText.includes("Stale"));
  assert.ok(!expiredText.includes("Runtime live"));
  assert.match(expiredText, /Updated \d{2}:\d{2}:\d{2}/);
  const expiredRoot = elementNodes(expired).find(
    (node) => node.props?.["data-live-state"] !== undefined,
  );
  assert.equal(expiredRoot?.props?.["data-live-state"], "stale");

  // The reader accepted an extended frame; the sidebar must trust expiresAt
  // instead of rejecting it using updatedAt + ttlMs.
  const extendedLive = {
    ...live,
    updatedAt: new Date(now - 120_000).toISOString(),
    expiresAt: new Date(now + 5_000).toISOString(),
  };
  const extended = renderPanel({
    state: board(),
    cockpit: {
      status: "ready",
      data: cockpitFrame(null, extendedLive, { done: 1 }),
      error: null,
      receivedAt: now,
    },
  });
  assert.ok(textOf(extended).includes("Runtime live"));
  assert.ok(!textOf(extended).includes("Stale"));
});

test("the cockpit requests and renders an adjustable historical range", async () => {
  const state = board();
  state.live = {
    doing: 0,
    review: 0,
    todo: 0,
    activeAgents: 0,
    mainAgents: 0,
    subagents: 0,
    idleAgents: 0,
    source: "runtime",
    models: [],
  };
  state.last24h = pulse24h([]);
  const from = "2026-10-01T00:00:00.000Z";
  const to = "2026-10-02T00:00:00.000Z";
  const panel = interactivePanel({ state, pulseRange: { from, to } });
  let tree = panel.render();
  const inputs = elementNodes(tree).filter(
    (node) => node.type === "input" && node.props.type === "datetime-local",
  );
  assert.equal(inputs.length, 2, "start and end controls are rendered");
  assert.equal(controls(tree, "apply-pulse-range").length, 1);
  assert.equal(controls(tree, "reset-pulse-range").length, 1);
  const dispose = panel.flushEffects();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(
      panel.fetched.some(
        (url) =>
          url.includes("pulseFrom=2026-10-01T00%3A00%3A00.000Z") &&
          url.includes("pulseTo=2026-10-02T00%3A00%3A00.000Z"),
      ),
      "the cockpit request carries the selected range",
    );
  } finally {
    dispose();
  }
});

test("a returned cockpit with no telemetry says unavailable instead of loading forever", async () => {
  const state = board();
  const degraded = {
    project: null,
    generatedAt: new Date().toISOString(),
    live: null,
    last24h: null,
    runtimeSeries: null,
  };
  let attempts = 0;
  const fetchMock = async (url) => {
    if (String(url).includes("/api/ukb/cockpit")) {
      attempts += 1;
      return { ok: true, text: async () => JSON.stringify(degraded) };
    }
    return { ok: true, text: async () => JSON.stringify(state) };
  };
  const panel = interactivePanel({
    state,
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  try {
    await flushPromises();
    tree = panel.render();
    let text = textOf(tree);
    assert.ok(
      !text.includes("Loading the selected period"),
      "a completed request with no telemetry is not still loading",
    );
    assert.ok(text.includes("Telemetry unavailable"));
    assert.ok(
      text.includes("Historical telemetry is unavailable for this board."),
    );
    assert.equal(controls(tree, "apply-pulse-range").length, 1);
    assert.equal(controls(tree, "reset-pulse-range").length, 1);
    assert.equal(
      elementNodes(tree).filter(
        (node) => node.type === "input" && node.props.type === "datetime-local",
      ).length,
      2,
      "the range controls stay visible",
    );
    assert.equal(cardRows(tree).length, 2, "the card list stays visible");

    const before = attempts;
    controls(tree, "reset-pulse-range")[0].props.onClick();
    tree = panel.render();
    dispose();
    dispose = panel.flushEffects();
    await flushPromises();
    tree = panel.render();
    assert.ok(attempts > before, "Reset 24h retries the telemetry request");
    text = textOf(tree);
    assert.ok(!text.includes("Loading the selected period"));
    assert.ok(text.includes("Telemetry unavailable"));
  } finally {
    dispose();
  }
});

test("a custom range keeps its controls when the returned telemetry is unavailable", async () => {
  const state = board();
  const degraded = {
    project: null,
    generatedAt: new Date().toISOString(),
    live: null,
    last24h: null,
    runtimeSeries: null,
  };
  const fetchMock = async (url) => {
    if (String(url).includes("/api/ukb/cockpit")) {
      return { ok: true, text: async () => JSON.stringify(degraded) };
    }
    return { ok: true, text: async () => JSON.stringify(state) };
  };
  const panel = interactivePanel({
    state,
    pulseRange: {
      from: "2026-10-01T00:00:00.000Z",
      to: "2026-10-02T00:00:00.000Z",
    },
    pulseDraft: {
      from: "2026-10-01T00:00",
      to: "2026-10-02T00:00",
    },
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  try {
    await flushPromises();
    tree = panel.render();
    assert.ok(
      panel.fetched.some(
        (url) =>
          url.includes("pulseFrom=2026-10-01T00%3A00%3A00.000Z") &&
          url.includes("pulseTo=2026-10-02T00%3A00%3A00.000Z"),
      ),
      "the custom range was requested",
    );
    const text = textOf(tree);
    assert.ok(!text.includes("Loading the selected period"));
    assert.ok(text.includes("Telemetry unavailable"));
    assert.ok(
      text.includes("Historical telemetry is unavailable for this board."),
    );
    assert.equal(controls(tree, "apply-pulse-range").length, 1);
    assert.equal(controls(tree, "reset-pulse-range").length, 1);
    const customInputs = elementNodes(tree).filter(
      (node) => node.type === "input" && node.props.type === "datetime-local",
    );
    assert.equal(customInputs.length, 2);
    assert.equal(customInputs[0].props.value, "2026-10-01T00:00");
    assert.equal(customInputs[1].props.value, "2026-10-02T00:00");
    assert.equal(cardRows(tree).length, 2, "the card list stays visible");
  } finally {
    dispose();
  }
});

test("applying a project range keeps the live row while the new history loads", async () => {
  const state = board();
  state.live = {
    doing: 99,
    review: 99,
    todo: 99,
    activeAgents: 99,
    mainAgents: 99,
    source: "runtime",
    models: [],
  };
  state.last24h = pulse24h([], { done: 99 });
  const live = {
    doing: 1,
    review: 0,
    todo: 2,
    activeAgents: 4,
    mainAgents: 1,
    subagents: 3,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    models: [],
  };
  const defaultFrame = cockpitFrame("using-kanban", live, { done: 11 });
  const gate = deferred();
  let customRequests = 0;
  const fetchMock = async (url) => {
    const target = String(url);
    if (!target.includes("/api/ukb/cockpit")) {
      return { ok: true, text: async () => JSON.stringify(state) };
    }
    if (target.includes("pulseFrom=")) {
      customRequests += 1;
      return gate.promise;
    }
    return { ok: true, text: async () => JSON.stringify(defaultFrame) };
  };
  const panel = interactivePanel({
    state,
    props: workspaceProps("/Users/x/yard/using-kanban"),
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.ok(statText(tree, "Active Agents").includes("4"));
  assert.ok(statText(tree, "Completed").includes("11"));
  dispose();

  const inputs = elementNodes(tree).filter(
    (node) => node.type === "input" && node.props.type === "datetime-local",
  );
  inputs[0].props.onChange({ target: { value: "2026-10-01T00:00" } });
  inputs[1].props.onChange({ target: { value: "2026-10-02T00:00" } });
  tree = panel.render();
  controls(tree, "apply-pulse-range")[0].props.onClick();
  tree = panel.render();
  assert.ok(
    statText(tree, "Active Agents").includes("4"),
    "the live row stays before the new range request even starts",
  );
  assert.equal(
    statNode(tree, "Completed"),
    undefined,
    "the previous range's numbers are not shown as the new range",
  );
  assert.ok(textOf(tree).includes("Loading the selected period"));

  dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.equal(customRequests, 1, "the selected range was requested");
  assert.ok(
    statText(tree, "Active Agents").includes("4"),
    "the live row survives the pending range request",
  );
  assert.equal(statNode(tree, "Completed"), undefined);
  assert.ok(textOf(tree).includes("Loading the selected period"));
  assert.equal(controls(tree, "reset-pulse-range").length, 1);

  gate.resolve({
    ok: true,
    text: async () =>
      JSON.stringify(cockpitFrame("using-kanban", live, { done: 5 })),
  });
  await flushPromises();
  tree = panel.render();
  assert.ok(statText(tree, "Completed").includes("5"));
  assert.ok(statText(tree, "Active Agents").includes("4"));
  dispose();
});

test("a global custom range never borrows the board's default 24h numbers", async () => {
  const state = board();
  state.live = {
    doing: 99,
    review: 99,
    todo: 99,
    activeAgents: 99,
    mainAgents: 99,
    source: "runtime",
    models: [],
  };
  state.last24h = pulse24h([], {
    done: 99,
    created: 88,
    net: 99,
    activeCards: 77,
    previous: { done: 1, created: 1 },
    actors: { humans: 99, agents: 99 },
  });
  const live = {
    doing: 2,
    review: 1,
    todo: 3,
    activeAgents: 6,
    mainAgents: 2,
    subagents: 4,
    orchestratingAgents: 0,
    idleAgents: 1,
    source: "runtime",
    models: [],
  };
  const defaultFrame = cockpitFrame(null, live, { done: 28, created: 12 });
  const customFrame = cockpitFrame(null, live, { done: 4, created: 1 });
  const gate = deferred();
  let mode = "custom";
  let defaultRequests = 0;
  let customRequests = 0;
  const fetchMock = async (url) => {
    const target = String(url);
    if (!target.includes("/api/ukb/cockpit")) {
      return { ok: true, text: async () => JSON.stringify(state) };
    }
    if (target.includes("pulseFrom=")) {
      customRequests += 1;
      if (mode === "error") {
        return {
          ok: false,
          status: 400,
          text: async () =>
            JSON.stringify({
              error: { code: "invalid_input", message: "invalid pulse range" },
            }),
        };
      }
      if (mode === "custom-ok") {
        return { ok: true, text: async () => JSON.stringify(customFrame) };
      }
      return gate.promise;
    }
    defaultRequests += 1;
    return { ok: true, text: async () => JSON.stringify(defaultFrame) };
  };
  const panel = interactivePanel({
    state,
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.ok(statText(tree, "Completed").includes("28"));
  assert.ok(statText(tree, "Active Agents").includes("6"));
  dispose();

  const inputs = elementNodes(tree).filter(
    (node) => node.type === "input" && node.props.type === "datetime-local",
  );
  inputs[0].props.onChange({ target: { value: "2026-10-01T00:00" } });
  inputs[1].props.onChange({ target: { value: "2026-10-02T00:00" } });
  tree = panel.render();
  controls(tree, "apply-pulse-range")[0].props.onClick();
  tree = panel.render();
  assert.ok(statText(tree, "Active Agents").includes("6"));
  assert.equal(
    statNode(tree, "Completed"),
    undefined,
    "the board's default 24h totals are not rendered for a custom range",
  );
  assert.ok(textOf(tree).includes("Loading the selected period"));

  dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.equal(customRequests, 1);
  assert.ok(statText(tree, "Active Agents").includes("6"));
  assert.equal(statNode(tree, "Completed"), undefined);
  assert.ok(!textOf(tree).includes("Completed 99"));

  mode = "error";
  gate.resolve({
    ok: false,
    status: 400,
    text: async () =>
      JSON.stringify({
        error: { code: "invalid_input", message: "invalid pulse range" },
      }),
  });
  await flushPromises();
  tree = panel.render();
  assert.ok(statText(tree, "Active Agents").includes("6"));
  assert.equal(statNode(tree, "Completed"), undefined);
  assert.ok(
    textOf(tree).includes("invalid pulse range"),
    "the server's readable error replaces the history",
  );
  assert.equal(controls(tree, "reset-pulse-range").length, 1);
  assert.equal(controls(tree, "apply-pulse-range").length, 1);

  const beforeReset = defaultRequests;
  mode = "custom-ok";
  controls(tree, "reset-pulse-range")[0].props.onClick();
  tree = panel.render();
  dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.ok(
    defaultRequests > beforeReset,
    "Reset 24h requested the default range",
  );
  assert.ok(statText(tree, "Completed").includes("28"));
  assert.ok(statText(tree, "Active Agents").includes("6"));
  dispose();
});

test("a 400 from the cockpit still renders the project cockpit and a working Reset 24h", async () => {
  const state = board();
  state.live = {
    doing: 99,
    review: 99,
    todo: 99,
    activeAgents: 99,
    mainAgents: 99,
    source: "runtime",
    models: [],
  };
  state.last24h = pulse24h([], { done: 99 });
  const live = {
    doing: 1,
    review: 0,
    todo: 0,
    activeAgents: 3,
    mainAgents: 1,
    subagents: 2,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    models: [],
  };
  const defaultFrame = cockpitFrame("using-kanban", live, { done: 7 });
  const fetchMock = async (url) => {
    const target = String(url);
    if (!target.includes("/api/ukb/cockpit")) {
      return { ok: true, text: async () => JSON.stringify(state) };
    }
    if (target.includes("pulseFrom=")) {
      return {
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            error: { code: "invalid_input", message: "invalid pulse range" },
          }),
      };
    }
    return { ok: true, text: async () => JSON.stringify(defaultFrame) };
  };
  const range = {
    from: "2026-10-01T00:00:00.000Z",
    to: "2026-10-02T00:00:00.000Z",
  };
  const panel = interactivePanel({
    state,
    props: workspaceProps("/Users/x/yard/using-kanban"),
    pulseRange: range,
    pulseDraft: range,
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  const text = textOf(tree);
  assert.ok(text.includes("Tasks Panel"));
  assert.ok(
    text.includes("invalid pulse range"),
    "the server message is readable",
  );
  assert.equal(controls(tree, "apply-pulse-range").length, 1);
  assert.equal(controls(tree, "reset-pulse-range").length, 1);
  assert.equal(statNode(tree, "Completed"), undefined);
  assert.ok(
    !text.includes("99"),
    "global live/totals do not leak into a project",
  );
  dispose();

  controls(tree, "reset-pulse-range")[0].props.onClick();
  tree = panel.render();
  dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.ok(statText(tree, "Completed").includes("7"));
  assert.ok(statText(tree, "Active Agents").includes("3"));
  dispose();
});

test("Reset 24h retries when the default range request failed", async () => {
  const state = board();
  state.last24h = pulse24h([], { done: 99 });
  const live = {
    doing: 1,
    review: 0,
    todo: 0,
    activeAgents: 2,
    mainAgents: 1,
    subagents: 1,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    models: [],
  };
  const frame = cockpitFrame("using-kanban", live, { done: 9 });
  let attempts = 0;
  const fetchMock = async (url) => {
    const target = String(url);
    if (!target.includes("/api/ukb/cockpit")) {
      return { ok: true, text: async () => JSON.stringify(state) };
    }
    attempts += 1;
    if (attempts === 1) {
      return {
        ok: false,
        status: 500,
        text: async () =>
          JSON.stringify({
            error: { code: "server_error", message: "backend down" },
          }),
      };
    }
    return { ok: true, text: async () => JSON.stringify(frame) };
  };
  const panel = interactivePanel({
    state,
    props: workspaceProps("/Users/x/yard/using-kanban"),
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.ok(textOf(tree).includes("backend down"));
  assert.equal(controls(tree, "reset-pulse-range").length, 1);
  dispose();

  controls(tree, "reset-pulse-range")[0].props.onClick();
  tree = panel.render();
  dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  assert.ok(attempts >= 2, "Reset 24h retried the default range");
  assert.ok(statText(tree, "Completed").includes("9"));
  assert.ok(statText(tree, "Active Agents").includes("2"));
  dispose();
});

test("a selected project gets its own cockpit telemetry, not the global totals", async () => {
  const state = board();
  state.live = {
    doing: 9,
    review: 9,
    todo: 9,
    activeAgents: 9,
    mainAgents: 9,
    subagents: 0,
    source: "runtime",
    models: [{ family: "gemini", label: "Gemini", agents: 9, cards: 0 }],
  };
  state.last24h = pulse24h([], {
    done: 99,
    created: 90,
    net: 99,
    activeCards: 99,
    previous: { done: 90, created: 90 },
    actors: { humans: 99, agents: 99 },
  });
  const now = Date.now();
  const scoped = {
    project: "using-kanban",
    generatedAt: new Date(now).toISOString(),
    live: {
      doing: 1,
      review: 0,
      todo: 1,
      activeAgents: 1,
      mainAgents: 1,
      subagents: 0,
      source: "runtime",
      models: [{ family: "deepseek", label: "DeepSeek", agents: 1, cards: 0 }],
    },
    last24h: {
      ...pulse24h([
        transition(7, 1, "review", "todo", "review", {
          title: "Scoped transition",
        }),
      ]),
      done: 3,
      created: 2,
      net: 1,
      transitions: 1,
      activeCards: 2,
      previous: { done: 2, created: 1 },
      actors: { humans: 1, agents: 0 },
    },
  };
  const fetchMock = async (url) => {
    if (String(url).includes("/api/ukb/cockpit")) {
      return { ok: true, text: async () => JSON.stringify(scoped) };
    }
    return { ok: true, text: async () => JSON.stringify(state) };
  };
  const panel = interactivePanel({
    state,
    props: workspaceProps("/Users/x/yard/using-kanban"),
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let dispose = () => {};
  try {
    panel.render();
    dispose = panel.flushEffects();
    // Let the mocked fetch promises settle, then render with the new slots.
    await new Promise((resolve) => setImmediate(resolve));
    const tree = panel.render();
    const text = JSON.stringify(tree);
    assert.ok(
      panel.fetched.some(
        (url) =>
          url.includes("/api/ukb/cockpit") &&
          url.includes("project=using-kanban"),
      ),
      "the cockpit request carries the selected project",
    );
    assert.ok(!text.includes("LIVE · RUNTIME"));
    assert.ok(!text.includes("LIVE · BOARD"));
    assert.ok(text.includes("Ukanban card"), "the board list stays scoped");
    assert.ok(!text.includes("Iceberg card"));

    const active = statText(tree, "Active Agents");
    assert.ok(
      active.includes("1 main · 0 sub-agent · 0 orchestrating · 0 idle"),
    );
    assert.ok(text.includes("DeepSeek 1"), "scoped model chip");
    assert.ok(!active.includes("Gemini"), "no global model chip");
    assert.ok(!active.includes("9 main"), "no global agent count");

    const completed = statText(tree, "Completed");
    assert.ok(completed.includes("3"));
    assert.ok(completed.includes("+1 vs previous period"));
    assert.ok(completed.includes("Created 2"));
    assert.ok(!completed.includes("99"), "global done total does not leak in");
    assert.ok(statText(tree, "Net Cleared").includes("+1"));
    assert.ok(statText(tree, "Momentum").includes("2 cards · 1 transitions"));
    assert.ok(statText(tree, "Contributors").includes("1 human · 0 agents"));
    assert.ok(text.includes("Scoped transition"), "the scoped scatter renders");
    assert.ok(
      elementNodes(tree).filter((node) => node.props?.["data-dot"] === true)
        .length === 1,
    );
  } finally {
    dispose();
  }
});

test("a failed project switch never borrows the previous project's cockpit answer", async () => {
  const state = board();
  const held = deferred();
  let cockpitCalls = 0;
  const liveA = {
    doing: 9,
    review: 9,
    todo: 9,
    activeAgents: 9,
    mainAgents: 9,
    subagents: 0,
    source: "runtime",
    updatedAt: new Date().toISOString(),
    ttlMs: 60_000,
    models: [],
  };
  const fetchMock = async (url) => {
    const target = String(url);
    if (target.includes("/api/ukb/cockpit")) {
      cockpitCalls += 1;
      if (target.includes("project=using-kanban")) return held.promise;
      return {
        ok: false,
        status: 500,
        text: async () =>
          JSON.stringify({
            error: { code: "server_error", message: "backend down" },
          }),
      };
    }
    return { ok: true, text: async () => JSON.stringify(state) };
  };
  const panel = interactivePanel({
    state,
    props: workspaceProps("/Users/x/yard/using-kanban"),
    cockpit: { status: "loading", data: null, error: null },
    fetch: fetchMock,
  });
  let tree = panel.render();
  let dispose = panel.flushEffects();
  assert.ok(cockpitCalls >= 1, "the scoped request starts");
  // A real scope change tears down the old effect before starting the new one.
  dispose();
  controls(tree, "project-all")[0].props.onClick();
  tree = panel.render();
  dispose = panel.flushEffects();
  await flushPromises();
  tree = panel.render();
  const text = textOf(tree);
  assert.ok(text.includes("backend down"), "the new scope reports its failure");
  assert.ok(!text.includes("9 main"), "the old project's agents are not kept");
  assert.ok(!text.includes("main ·"), "no previous-project runtime note");

  // The old project's slow answer arrives after the user moved on.
  held.resolve({
    ok: true,
    text: async () =>
      JSON.stringify(cockpitFrame("using-kanban", liveA, { done: 99 })),
  });
  await flushPromises(10);
  tree = panel.render();
  const after = textOf(tree);
  assert.ok(after.includes("backend down"));
  assert.ok(!after.includes("9 main"));
  assert.ok(!after.includes("Completed 99"));
  dispose();
});

test("a scatter legend pill hides its dots and dims itself", () => {
  const state = board();
  state.last24h = pulse24h([
    transition(1, 1, "claim", "todo", "doing"),
    transition(2, 2, "review", "doing", "review"),
    transition(3, 3, "done", "review", "done"),
    transition(4, 4, "move", "todo", "review"),
  ]);
  const panel = interactivePanel({ state });
  const dotsOf = (tree, action) =>
    elementNodes(tree).filter(
      (node) =>
        node.props?.["data-dot"] === true &&
        (action === undefined || node.props?.["data-dot-action"] === action),
    );
  let tree = panel.render();
  assert.equal(dotsOf(tree).length, 4);
  assert.equal(controls(tree, "done")[0].props["aria-pressed"], "true");
  assert.equal(dotsOf(tree, "done")[0].props.style?.display, undefined);

  controls(tree, "done")[0].props.onClick();
  tree = panel.render();
  assert.equal(dotsOf(tree, "done").length, 1, "the dot stays in the tree");
  assert.equal(dotsOf(tree, "done")[0].props.style?.display, "none");
  assert.ok(
    dotsOf(tree)
      .filter((node) => node.props["data-dot-action"] !== "done")
      .every((node) => node.props.style?.display === undefined),
    "other actions stay visible",
  );
  const pill = controls(tree, "done")[0];
  assert.equal(pill.props["aria-pressed"], "false");
  assert.ok(pill.props.className.includes("kp-off"));

  pill.props.onClick();
  tree = panel.render();
  assert.equal(dotsOf(tree, "done")[0].props.style?.display, undefined);
  assert.equal(controls(tree, "done")[0].props["aria-pressed"], "true");
});

/** Load the browser module once and return the components it registered. */
function loadClient(hookValues, state, options = {}) {
  const registered = new Map();
  const effects = [];
  const fetched = [];
  const openTabCalls = [];
  const intervals = [];
  const timers = [];
  const themeListeners = new Map();
  const storage = options.storage ?? new Map();
  const themeService =
    options.theme === undefined ? null : { getTheme: () => options.theme };
  const themeViaGet = options.themeViaGet === true && themeService !== null;
  const context = {
    effect: (fn) => {
      const disposer = fn();
      return typeof disposer === "function" ? disposer : () => {};
    },
    slots: {
      inject: (_owner, fn) => fn(),
      register: (options, component) => {
        registered.set(
          `${options.name}:${options.key ?? options.id}`,
          component,
        );
        return () => {};
      },
    },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: {
      openTab: (kind, options) => {
        openTabCalls.push({ kind, options });
      },
    },
    on(event, listener) {
      const listeners = themeListeners.get(event) ?? new Set();
      listeners.add(listener);
      themeListeners.set(event, listeners);
      return () => listeners.delete(listener);
    },
  };
  if (themeService !== null) {
    if (themeViaGet) {
      context.get = (name) => (name === "theme" ? themeService : undefined);
      // Define after the literal: spreading an accessor would invoke it.
      Object.defineProperty(context, "theme", {
        enumerable: true,
        // Cordis 4.2.1 throws when reading a service that was not injected;
        // optional lookups use ctx.get instead and do not depend on inject.
        get() {
          throw new Error('cannot get property "theme" without inject');
        },
      });
    } else {
      context.theme = themeService;
    }
  }

  let hookIndex = 0;
  let refIndex = 0;
  const refs = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    // Hooks read the caller's array by position, and the setter writes it
    // back, so a test can click a control and render again to see the state
    // change. `render` resets the cursor: the panel is re-called per click.
    useState: (initial) => {
      const index = hookIndex;
      hookIndex += 1;
      // Mirror React: an omitted slot means the component's lazy initializer
      // runs. Existing tests pre-fill state slots, so they keep their values.
      if (!(index in hookValues)) {
        hookValues[index] = typeof initial === "function" ? initial() : initial;
      }
      return [
        hookValues[index],
        (next) => {
          hookValues[index] =
            typeof next === "function" ? next(hookValues[index]) : next;
        },
      ];
    },
    useEffect: (fn) => {
      effects.push(fn);
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    // Refs survive re-renders like React's, but live in their own cursor so
    // the positional useState slots the fixtures pre-fill stay untouched.
    useRef: (initial) => {
      const index = refIndex;
      refIndex += 1;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
  };

  const sandbox = {
    window: {
      open: options.windowOpen,
      ...(options.desktop === true
        ? { dshDesktop: { protocolVersion: 1 } }
        : {}),
      __ModuleLoader__: {
        load({ factory }) {
          const module = factory((name) => {
            if (name === "react") return React;
            throw new Error(`unexpected require ${name}`);
          });
          registered.internals = module.internals;
          module.apply(context);
        },
      },
    },
    document: {
      baseURI: "http://example/",
      ...(options.createElement === undefined
        ? {}
        : { createElement: options.createElement }),
    },
    fetch: async (url, init) => {
      fetched.push(String(url));
      if (typeof options.fetch === "function") return options.fetch(url, init);
      return { ok: true, text: async () => JSON.stringify(state) };
    },
    // Capture intervals instead of firing them: a test that wants the poll to
    // run calls the returned callback by hand (and can prove cleanup stopped it).
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms, cleared: false });
      return intervals.length;
    },
    clearInterval: (id) => {
      const entry = intervals[id - 1];
      if (entry) entry.cleared = true;
    },
    // Capture timeouts instead of firing them: the scatter tooltip's close
    // delay is driven by the test, so a cleared timer can be proven inert.
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length;
    },
    clearTimeout: (id) => {
      const entry = timers[id - 1];
      if (entry) entry.cleared = true;
    },
    location: { origin: "http://example", href: "http://example/" },
    ...(options.noLocalStorage === true
      ? {}
      : {
          localStorage: options.localStorage ?? {
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
            removeItem: (key) => storage.delete(key),
          },
        }),
    URL,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });
  // Re-calling the panel resets the hook cursor: one rendered pass per call.
  registered.render = (component, props) => {
    hookIndex = 0;
    refIndex = 0;
    return component(props);
  };
  // React runs effects after a render; tests opt in by flushing them once.
  registered.flushEffects = () => {
    const disposers = effects.splice(0).map((fn) => {
      const dispose = fn();
      return typeof dispose === "function" ? dispose : () => {};
    });
    return () => {
      for (const dispose of disposers) dispose();
    };
  };
  registered.fetched = fetched;
  registered.openTabCalls = openTabCalls;
  registered.intervals = intervals;
  registered.timers = timers;
  registered.emitTheme = (snapshot) => {
    for (const listener of themeListeners.get("theme/change") ?? []) {
      listener(snapshot);
    }
  };
  registered.storage = storage;
  return registered;
}

/**
 * Render the panel body once against a ready board.
 *
 * Registering the module is not enough: a component that references an
 * undefined value throws on its first render, and the host blanks the slot
 * instead of showing the error. This executes the component body so that class
 * of bug fails here.
 *
 * The state slots come in call order: the board state, its refresh nonce, the
 * query, the project choice, the expanded card id, the card details, the
 * collapsed sections, the column pages, the columns shown in full, the Full
 * board launch state, the cockpit telemetry, the hidden scatter actions, the
 * hover tooltip and collapse state.
 */
function panelStateSlots({
  state = board(),
  query = "",
  projectChoice = undefined,
  expandedId = null,
  details = {},
  pages = {},
  expandedStates = new Set(),
  fullBoard = { status: "idle" },
  pulseRange = null,
  pulseDraft = null,
  pulseRangeError = null,
  cockpit = { status: "ready", data: state, error: null },
  hiddenActions = new Set(),
  tip = null,
  cockpitCollapsed = false,
  cockpitNonce = 0,
  themeMode = "system",
  hostScheme = "light",
  deferThemeInit = false,
} = {}) {
  return [
    {
      status: "ready",
      board: state,
      identity: state.identity,
      error: null,
      at: Date.now(),
    },
    0,
    query,
    projectChoice,
    expandedId,
    details,
    new Set(),
    pages,
    expandedStates,
    fullBoard,
    pulseRange,
    pulseDraft,
    pulseRangeError,
    cockpitNonce,
    cockpit,
    hiddenActions,
    tip,
    cockpitCollapsed,
    // Under deferThemeInit the theme slots are left unset so usePanelTheme's
    // own useState initializers read storage and the Host context.
    ...(deferThemeInit ? [] : [themeMode, hostScheme]),
  ];
}

function renderPanel(options = {}) {
  const { state = board(), props = {} } = options;
  const registered = loadClient(
    panelStateSlots({
      ...options,
      themeMode:
        options.storage?.get("ukb.panel.theme") ??
        options.themeMode ??
        "system",
      hostScheme:
        options.hostScheme ?? options.theme?.active?.colorScheme ?? "light",
    }),
    state,
    {
      fetch: options.fetch,
      storage: options.storage,
      theme: options.theme,
      themeViaGet: options.themeViaGet,
      localStorage: options.localStorage,
      noLocalStorage: options.noLocalStorage,
    },
  );
  const panel = registered.get(
    "sidebar.right.pane.tab:@wayblink/kanbanplus-dsh/board",
  );
  assert.equal(typeof panel, "function", "panel body must be registered");
  return registered.render(panel, props);
}

/**
 * A panel that can be clicked: setters write back into the slot array, and
 * re-rendering picks the new state up. Returns `click(tree, action)` and
 * `render()` so a test can drive one control and assert on the next pass.
 */
function interactivePanel(options = {}) {
  const { state = board(), props = {} } = options;
  const registered = loadClient(
    panelStateSlots({
      ...options,
      themeMode:
        options.storage?.get("ukb.panel.theme") ??
        options.themeMode ??
        "system",
      hostScheme:
        options.hostScheme ?? options.theme?.active?.colorScheme ?? "light",
    }),
    state,
    {
      fetch: options.fetch,
      storage: options.storage,
      theme: options.theme,
      themeViaGet: options.themeViaGet,
      localStorage: options.localStorage,
      noLocalStorage: options.noLocalStorage,
      windowOpen: options.windowOpen,
      desktop: options.desktop,
      createElement: options.createElement,
    },
  );
  const panel = registered.get(
    "sidebar.right.pane.tab:@wayblink/kanbanplus-dsh/board",
  );
  assert.equal(typeof panel, "function", "panel body must be registered");
  return {
    render: () => registered.render(panel, props),
    flushEffects: () => registered.flushEffects(),
    emitTheme: registered.emitTheme,
    storage: registered.storage,
    fetched: registered.fetched,
    intervals: registered.intervals,
    timers: registered.timers,
    props,
  };
}

/** Render the composer chip once against a ready board (board state, then nonce). */
function renderChip({ state = board(), props = {} } = {}) {
  const hookValues = [
    {
      status: "ready",
      board: state,
      identity: state.identity,
      error: null,
      at: Date.now(),
    },
    0,
  ];
  const chip = loadClient(hookValues, state).get(
    "conversation.composer.dock:ukb-chip",
  );
  assert.equal(typeof chip, "function", "composer chip must be registered");
  return chip(props);
}

/** Slot props as the real tab hands them over: one session rooted at `cwd`. */
function workspaceProps(cwd) {
  const sessions = { byId: { "session-1": { cwd } } };
  return {
    sessionId: "session-1",
    useSessions: (selector) => selector(sessions),
  };
}

/** Every element node in a rendered tree, depth-first. */
function elementNodes(tree) {
  const found = [];
  const visit = (node) => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node.props === undefined) return;
    found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return found;
}

/** The footer buttons a render carries, by their `data-action` name. */
function controls(tree, action) {
  return elementNodes(tree).filter(
    (node) => node.props?.["data-action"] === action,
  );
}

/** The text a rendered element tree carries. */
function textOf(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object") {
    return (node.children ?? []).map(textOf).join("");
  }
  return "";
}

/** The cockpit `.kp-stat` tile whose label line is `label`. */
function statNode(tree, label) {
  return elementNodes(tree).find(
    (node) =>
      typeof node.props?.className === "string" &&
      node.props.className.split(" ").includes("kp-stat") &&
      (node.children ?? []).some(
        (child) =>
          child?.props?.className === "kp-stat-top" &&
          textOf(child).includes(label),
      ),
  );
}

/** All the text in the cockpit stat tile labelled `label`. */
function statText(tree, label) {
  const node = statNode(tree, label);
  return node ? textOf(node) : "";
}

/** Card rows currently rendered, one per `data-card` mark. */
function cardRows(tree) {
  return elementNodes(tree).filter(
    (node) => node.props?.["data-card"] !== undefined,
  );
}

/** `count` done cards, newest first, one per day. */
function doneCards(count) {
  return Array.from({ length: count }, (_, index) =>
    card(500 + index, `Done ${index}`, "using-kanban", {
      state: "done",
      updatedAt: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
    }),
  );
}

test("a column longer than a page renders a working footer, not a dead count", () => {
  const tree = renderPanel({ state: boardOf({ done: doneCards(40) }) });
  const text = JSON.stringify(tree);
  assert.equal(cardRows(tree).length, 25, "one page of rows");
  assert.ok(text.includes("1–25 / 40"), "the footer carries the range");
  assert.ok(!text.includes("+15 more"), "the dead count is gone");
  assert.equal(controls(tree, "next").length, 1, "a next-page control");
  assert.equal(controls(tree, "expand").length, 1, "a show-all control");
});

test("next moves the column to the next page", () => {
  const panel = interactivePanel({ state: boardOf({ done: doneCards(40) }) });
  let tree = panel.render();
  controls(tree, "next")[0].props.onClick();
  tree = panel.render();
  assert.equal(cardRows(tree).length, 15, "the second page holds the rest");
  const text = JSON.stringify(tree);
  assert.ok(text.includes("26–40 / 40"), "the range moves with the page");
  assert.ok(text.includes("Done 0"), "the oldest card is on the second page");
  assert.equal(controls(tree, "prev")[0].props.disabled, false);
  assert.equal(controls(tree, "next")[0].props.disabled, true);
});

test("prev goes back a page and is disabled on the first page", () => {
  const panel = interactivePanel({ state: boardOf({ done: doneCards(40) }) });
  let tree = panel.render();
  assert.equal(controls(tree, "prev")[0].props.disabled, true);
  controls(tree, "next")[0].props.onClick();
  tree = panel.render();
  controls(tree, "prev")[0].props.onClick();
  tree = panel.render();
  assert.equal(cardRows(tree).length, 25);
  assert.ok(JSON.stringify(tree).includes("1–25 / 40"));
});

test("Show all expands the column, Show less puts the page back", () => {
  const panel = interactivePanel({ state: boardOf({ done: doneCards(40) }) });
  let tree = panel.render();
  controls(tree, "expand")[0].props.onClick();
  tree = panel.render();
  assert.equal(cardRows(tree).length, 40, "every row is rendered");
  assert.equal(controls(tree, "next").length, 0, "no pager while expanded");
  assert.equal(controls(tree, "collapse").length, 1);
  controls(tree, "collapse")[0].props.onClick();
  tree = panel.render();
  assert.equal(cardRows(tree).length, 25, "collapse returns to first page");
});

test("the ukb tool card keeps a read-only more hint instead of dead buttons", () => {
  const state = boardOf({ done: doneCards(40) });
  const view = loadClient([], state).get("tool.call.toolview:ukb");
  assert.equal(typeof view, "function", "tool view must be registered");
  const tree = view({
    phase: "result",
    block: {
      isError: false,
      content: [{ type: "text", text: JSON.stringify(state) }],
    },
  });
  assert.ok(
    JSON.stringify(tree).includes("+34 more"),
    "a read-only surface keeps the hint, at the tool card's own page size",
  );
  assert.equal(controls(tree, "next").length, 0, "no pager in a tool card");
  assert.equal(controls(tree, "expand").length, 0);
});

test("a column that fits on one page has no footer controls", () => {
  const tree = renderPanel({
    state: boardOf({ todo: [card(1, "Only card", "using-kanban")] }),
  });
  assert.equal(cardRows(tree).length, 1);
  assert.equal(controls(tree, "next").length, 0);
  assert.equal(controls(tree, "expand").length, 0);
});

test("the board panel renders a ready board", () => {
  const tree = renderPanel();
  assert.ok(
    tree && typeof tree === "object",
    "panel must return an element tree",
  );
  assert.equal(tree.type, "div");
  const text = JSON.stringify(tree);
  for (const expected of [
    "KanbanPlus",
    "Filter cards",
    "Todo",
    "Doing",
    "Review",
    "Done",
    "Someday",
    "using-kanban",
    "iceberg",
  ]) {
    assert.ok(text.includes(expected), `missing ${expected}`);
  }
});

test("the panel keeps search, a labelled project filter and Full board", () => {
  const tree = renderPanel();
  const labels = elementNodes(tree)
    .filter((node) => node.type === "button")
    .map((node) => textOf(node));
  for (const removed of [
    "Compact",
    "Comfortable",
    "Refresh",
    "All",
    "Mine",
    "Agent",
    "Review",
    "Clear",
  ]) {
    assert.ok(
      !labels.includes(removed),
      `removed control still renders: ${removed}`,
    );
  }
  assert.ok(
    elementNodes(tree).some((node) => node.type === "select"),
    "the project selector remains",
  );
  assert.ok(labels.includes("Full board ↗"), "Full board is restored");
  assert.ok(
    elementNodes(tree).some((node) => node.props?.["aria-label"] === "Project"),
    "the project selector has an explicit accessible title",
  );
  assert.ok(
    elementNodes(tree).some((node) => textOf(node) === "Project"),
    "the project selector has a visible title",
  );
  assert.equal(controls(tree, "project-all").length, 1, "ALL shortcut renders");
  assert.equal(
    controls(tree, "project-current").length,
    1,
    "CURRENT shortcut renders",
  );
});

test("the sidebar follows the host light theme by default", () => {
  const tree = renderPanel({
    theme: themeSnapshot("light"),
  });
  const nodes = elementNodes(tree);
  const hasClass = (name) =>
    nodes.some((node) =>
      String(node.props?.className ?? "")
        .split(" ")
        .includes(name),
    );

  assert.equal(tree.props.className, "kp-board-shell");
  assert.ok(hasClass("kp-console"), "the upper controls share one console");
  assert.ok(hasClass("kp-brand"), "the product title has a branded lockup");
  assert.ok(hasClass("kp-filterbar"), "the filters are visually grouped");
  assert.ok(hasClass("kp-board-scroll"), "the board has its own canvas");
  assert.ok(
    hasClass("kp-search"),
    "search keeps its full-row layout in light mode",
  );
  assert.equal(tree.props["data-kp-theme"], "light");
  assert.ok(
    !hasClass("kp-section-dark"),
    "light sections use the light surface",
  );
  assert.ok(
    cardRows(tree).every(
      (node) => !String(node.props.className).includes("kp-card-line-dark"),
    ),
    "light card rows do not carry dark-only styling",
  );

  const toolTree = loadClient([], board()).get("tool.call.toolview:ukb")({
    phase: "result",
    block: {
      isError: false,
      content: [{ type: "text", text: JSON.stringify(board()) }],
    },
  });
  assert.ok(
    !JSON.stringify(toolTree).includes("kp-section-dark"),
    "the compact tool view keeps the host theme",
  );
});

test("explicit themes keep overlay backgrounds paired with their own text color", () => {
  const lightOnDark = renderPanel({
    theme: themeSnapshot("dark"),
    themeMode: "light",
  });
  assert.equal(lightOnDark.props["data-kp-theme"], "light");
  assert.equal(
    lightOnDark.props.style["--dsw-alias-bg-overlay"],
    "#ffffff",
    "forced light uses a light tooltip surface even on a dark Host",
  );
  assert.equal(lightOnDark.props.style["--dsw-alias-label-primary"], "#172033");

  const darkOnLight = renderPanel({
    theme: themeSnapshot("light"),
    themeMode: "dark",
  });
  assert.equal(darkOnLight.props["data-kp-theme"], "dark");
  assert.equal(
    darkOnLight.props.style["--dsw-alias-bg-overlay"],
    "#0f172a",
    "forced dark uses a dark tooltip surface even on a light Host",
  );
  assert.equal(darkOnLight.props.style["--dsw-alias-label-primary"], "#e6edf8");
});

test("light state labels use text color while the accent stays decorative", () => {
  const tree = renderPanel({ theme: themeSnapshot("light") });
  const doing = elementNodes(tree).find(
    (node) =>
      node.type === "section" &&
      node.props?.style?.["--kp-accent"] === "#2563eb",
  );
  assert.ok(doing, "the Doing section renders");
  const label = elementNodes(doing).find((node) =>
    node.children?.includes("Doing"),
  );
  assert.equal(
    label.props.style.color,
    "var(--dsw-alias-label-primary, currentColor)",
    "the 11px label uses high-contrast text, not the 3.86:1 accent",
  );
});

function themeSnapshot(colorScheme) {
  return {
    preference: colorScheme,
    active: { id: colorScheme, colorScheme },
    revision: 1,
  };
}

test("the theme control cycles follow, light and dark and persists the choice", () => {
  const storage = new Map();
  const panel = interactivePanel({
    theme: themeSnapshot("dark"),
    storage,
  });
  let tree = panel.render();
  const themeButton = (view) =>
    elementNodes(view).find(
      (node) => node.props?.["data-action"] === "cycle-theme",
    );

  assert.equal(tree.props["data-kp-theme"], "dark", "follow starts dark");
  assert.match(textOf(themeButton(tree)), /Follow DSH/);

  themeButton(tree).props.onClick();
  tree = panel.render();
  assert.equal(
    tree.props["data-kp-theme"],
    "light",
    "first click forces light",
  );
  assert.equal(storage.get("ukb.panel.theme"), "light");

  themeButton(tree).props.onClick();
  tree = panel.render();
  assert.equal(tree.props["data-kp-theme"], "dark", "second click forces dark");
  assert.equal(storage.get("ukb.panel.theme"), "dark");

  themeButton(tree).props.onClick();
  tree = panel.render();
  assert.equal(
    tree.props["data-kp-theme"],
    "dark",
    "follow returns to host dark",
  );
  assert.equal(
    storage.get("ukb.panel.theme"),
    undefined,
    "follow clears the override",
  );
});

test("a saved light choice survives a dark host and ignores host changes", () => {
  const storage = new Map([["ukb.panel.theme", "light"]]);
  const panel = interactivePanel({
    theme: themeSnapshot("dark"),
    storage,
  });
  let dispose = () => {};
  try {
    let tree = panel.render();
    dispose = panel.flushEffects();
    assert.equal(tree.props["data-kp-theme"], "light");

    panel.emitTheme(themeSnapshot("light"));
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme"], "light", "explicit choice wins");
  } finally {
    dispose();
  }
});

test("follow mode reacts to host theme changes after mount", () => {
  const panel = interactivePanel({ theme: themeSnapshot("light") });
  let dispose = () => {};
  try {
    let tree = panel.render();
    dispose = panel.flushEffects();
    assert.equal(tree.props["data-kp-theme"], "light");

    panel.emitTheme(themeSnapshot("dark"));
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme"], "dark");
    assert.ok(
      elementNodes(tree).some(
        (node) => node.props?.["data-kp-theme"] === "dark",
      ),
      "the board adopts the Host dark scheme after the host changes",
    );
    assert.equal(
      tree.props.style.background,
      "var(--dsw-alias-bg-base, transparent)",
      "follow mode keeps Host tokens instead of the fixed midnight palette",
    );
    assert.equal(
      tree.props.style["--dsw-alias-bg-base"],
      undefined,
      "follow mode does not override the Host background token",
    );

    dispose();
    panel.emitTheme(themeSnapshot("light"));
    tree = panel.render();
    assert.equal(
      tree.props["data-kp-theme"],
      "dark",
      "disposing the panel removes the Host theme listener",
    );
  } finally {
    dispose();
  }
});

test("theme storage and Host scheme readers handle saved, invalid and missing values", () => {
  const saved = loadClient([], board(), {
    storage: new Map([["ukb.panel.theme", "dark"]]),
  });
  assert.equal(saved.internals.readThemeMode(), "dark");

  const invalid = loadClient([], board(), {
    storage: new Map([["ukb.panel.theme", "sepia"]]),
  });
  assert.equal(invalid.internals.readThemeMode(), "system");

  const blocked = loadClient([], board(), {
    storage: {
      getItem() {
        throw new Error("storage blocked");
      },
    },
  });
  assert.equal(blocked.internals.readThemeMode(), "system");
  assert.equal(
    saved.internals.hostColorScheme({
      theme: { getTheme: () => themeSnapshot("dark") },
    }),
    "dark",
  );
  assert.equal(
    saved.internals.hostColorScheme({
      get: () => ({ getTheme: () => themeSnapshot("dark") }),
    }),
    "dark",
    "the optional theme service can be resolved through ctx.get",
  );
  assert.equal(saved.internals.hostColorScheme({}), "light");
});

/** The theme control in the panel header, as a clickable element. */
function themeControl(tree) {
  const button = elementNodes(tree).find(
    (node) => node.props?.["data-action"] === "cycle-theme",
  );
  assert.ok(button, "the theme cycle control is rendered");
  return button;
}

test("an uninjected Host theme getter still starts in follow-dark", () => {
  const panel = interactivePanel({
    theme: themeSnapshot("dark"),
    themeViaGet: true,
    deferThemeInit: true,
  });
  let dispose = () => {};
  try {
    let tree = panel.render();
    dispose = panel.flushEffects();
    assert.equal(
      tree.props["data-kp-theme"],
      "dark",
      "the mount initializer resolves the optional theme service through ctx.get",
    );
    assert.equal(tree.props["data-kp-theme-mode"], "system");
    assert.match(textOf(themeControl(tree)), /Follow DSH/);

    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(
      tree.props["data-kp-theme"],
      "light",
      "the first click forces light",
    );
    assert.equal(tree.props["data-kp-theme-mode"], "light");

    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme"], "dark");

    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(
      tree.props["data-kp-theme-mode"],
      "system",
      "a third click returns to Follow DSH",
    );
    assert.equal(
      tree.props["data-kp-theme"],
      "dark",
      "returning to follow remembers the Host dark scheme without a theme/change event",
    );
  } finally {
    dispose();
  }
});

test("hostColorScheme prefers ctx.get and tolerates a throwing property getter", () => {
  const client = loadClient([], board(), {
    theme: themeSnapshot("dark"),
    themeViaGet: true,
  });
  const service = { getTheme: () => themeSnapshot("dark") };
  const cordisLike = {
    get(name) {
      return name === "theme" ? service : undefined;
    },
    get theme() {
      throw new Error('cannot get property "theme" without inject');
    },
  };
  assert.equal(client.internals.hostColorScheme(cordisLike), "dark");
  assert.equal(
    client.internals.hostColorScheme({
      get: () => ({ colorScheme: "dark" }),
    }),
    "dark",
    "a theme service exposing its scheme directly is understood",
  );
  assert.equal(client.internals.hostColorScheme({ get: () => "dark" }), "dark");
  assert.equal(
    client.internals.hostColorScheme({
      get: () => {
        throw new Error("theme service unavailable");
      },
    }),
    "light",
    "a missing optional theme service falls back to light without throwing",
  );
  assert.equal(
    client.internals.hostColorScheme({
      get theme() {
        throw new Error('cannot get property "theme" without inject');
      },
    }),
    "light",
    "a throwing property getter without ctx.get is still caught",
  );
});

test("a saved theme choice survives a real remount through the mount initializer", () => {
  const storage = new Map();
  const first = interactivePanel({
    storage,
    theme: themeSnapshot("dark"),
    themeViaGet: true,
    deferThemeInit: true,
  });
  let tree = first.render();
  let dispose = first.flushEffects();
  try {
    assert.equal(tree.props["data-kp-theme"], "dark");
    themeControl(tree).props.onClick();
    tree = first.render();
    assert.equal(tree.props["data-kp-theme-mode"], "light");
    assert.equal(tree.props["data-kp-theme"], "light");
    assert.equal(storage.get("ukb.panel.theme"), "light");
  } finally {
    dispose();
  }

  const second = interactivePanel({
    storage,
    theme: themeSnapshot("light"),
    themeViaGet: true,
    deferThemeInit: true,
  });
  tree = second.render();
  dispose = second.flushEffects();
  try {
    assert.equal(
      tree.props["data-kp-theme-mode"],
      "light",
      "the remount reads the persisted light override instead of defaulting to follow",
    );
    assert.equal(tree.props["data-kp-theme"], "light");
    themeControl(tree).props.onClick();
    tree = second.render();
    assert.equal(tree.props["data-kp-theme-mode"], "dark");
    themeControl(tree).props.onClick();
    tree = second.render();
    assert.equal(tree.props["data-kp-theme-mode"], "system");
    assert.equal(
      tree.props["data-kp-theme"],
      "light",
      "follow after remount adopts the current light Host",
    );
    assert.equal(storage.has("ukb.panel.theme"), false);
  } finally {
    dispose();
  }
});

test("the theme control works without localStorage", () => {
  const panel = interactivePanel({
    theme: themeSnapshot("dark"),
    themeViaGet: true,
    deferThemeInit: true,
    noLocalStorage: true,
  });
  let dispose = () => {};
  try {
    let tree = panel.render();
    dispose = panel.flushEffects();
    assert.equal(tree.props["data-kp-theme-mode"], "system");
    assert.equal(tree.props["data-kp-theme"], "dark");
    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme-mode"], "light");
    assert.equal(tree.props["data-kp-theme"], "light");
    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme-mode"], "dark");
    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme-mode"], "system");
    assert.equal(tree.props["data-kp-theme"], "dark");
  } finally {
    dispose();
  }
});

test("a storage API throwing on read, write and remove never disables theming", () => {
  const calls = { read: 0, write: 0, remove: 0 };
  const localStorage = {
    getItem() {
      calls.read += 1;
      throw new Error("storage blocked");
    },
    setItem() {
      calls.write += 1;
      throw new Error("storage blocked");
    },
    removeItem() {
      calls.remove += 1;
      throw new Error("storage blocked");
    },
  };
  const panel = interactivePanel({
    theme: themeSnapshot("light"),
    themeViaGet: true,
    deferThemeInit: true,
    localStorage,
  });
  let dispose = () => {};
  try {
    let tree = panel.render();
    dispose = panel.flushEffects();
    assert.equal(tree.props["data-kp-theme-mode"], "system");
    assert.equal(tree.props["data-kp-theme"], "light");
    assert.ok(calls.read >= 1, "the saved-mode read was attempted and caught");

    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme-mode"], "light");
    assert.ok(calls.write >= 1, "the light write was attempted and caught");

    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme-mode"], "dark");
    themeControl(tree).props.onClick();
    tree = panel.render();
    assert.equal(tree.props["data-kp-theme-mode"], "system");
    assert.ok(
      calls.remove >= 1,
      "the follow-mode remove was attempted and caught",
    );
  } finally {
    dispose();
  }
});

/** sRGB hex channels accepted by the WCAG contrast helpers below. */
function hexChannels(color) {
  assert.match(
    color,
    /^#[0-9a-fA-F]{6}$/,
    `expected a six-digit hex color, got ${color}`,
  );
  return [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));
}

function relativeLuminance(color) {
  const linear = hexChannels(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(foreground, background) {
  const [lighter, darker] = [
    relativeLuminance(foreground),
    relativeLuminance(background),
  ].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

/** A board + cockpit answer covering every scatter action. */
function contrastState() {
  const state = board();
  state.live = {
    doing: 1,
    review: 1,
    todo: 1,
    activeAgents: 1,
    mainAgents: 1,
    subagents: 0,
    source: "runtime",
    models: [],
  };
  const now = Date.now();
  state.last24h = pulse24h([
    transition(1, 601, "claim", "todo", "doing", {
      title: "Claim dot",
      ts: new Date(now - 4 * 60_000).toISOString(),
    }),
    transition(2, 602, "review", "doing", "review", {
      title: "Review dot",
      ts: new Date(now - 3 * 60_000).toISOString(),
    }),
    transition(3, 603, "done", "review", "done", {
      title: "Done dot",
      ts: new Date(now - 2 * 60_000).toISOString(),
    }),
    transition(4, 604, "move", "todo", "review", {
      title: "Move dot",
      ts: new Date(now - 60_000).toISOString(),
    }),
  ]);
  return state;
}

// DSH built-in light/dark `--dsw-alias-bg-base` and the panel's explicit
// palettes. Follow mode uses the Host tokens; explicit modes override them.
const CONTRAST_SCENARIOS = [
  {
    name: "follow-light",
    options: { theme: themeSnapshot("light"), themeMode: "system" },
    theme: "light",
    surface: "#ffffff",
  },
  {
    name: "forced-light",
    options: { theme: themeSnapshot("dark"), themeMode: "light" },
    theme: "light",
    surface: "#f3f6fb",
  },
  {
    name: "follow-dark",
    options: { theme: themeSnapshot("dark"), themeMode: "system" },
    theme: "dark",
    surface: "#151517",
  },
  {
    name: "forced-dark",
    options: { theme: themeSnapshot("light"), themeMode: "dark" },
    theme: "dark",
    surface: "#080d18",
  },
];

test("all four scatter series meet 3:1 on every light and dark surface", () => {
  const state = contrastState();
  for (const scenario of CONTRAST_SCENARIOS) {
    const tree = renderPanel({ state, ...scenario.options });
    assert.equal(tree.props["data-kp-theme"], scenario.theme);
    const dots = elementNodes(tree).filter(
      (node) => node.props?.["data-dot"] === true,
    );
    assert.equal(dots.length, 4, `${scenario.name} draws one dot per action`);
    const fills = new Map();
    for (const dot of dots) {
      const within = elementNodes(dot);
      const core = within.find(
        (node) => node.props?.className === "kp-scatter-core",
      );
      const halo = within.find(
        (node) => node.props?.className === "kp-scatter-halo",
      );
      assert.ok(core && halo, "each dot has a core and a halo");
      assert.equal(
        halo.props.fill,
        core.props.fill,
        "halo uses the series color",
      );
      const contrast = contrastRatio(core.props.fill, scenario.surface);
      assert.ok(
        contrast >= 3,
        `${scenario.name} ${dot.props["data-dot-action"]} dot is ${contrast.toFixed(2)}:1`,
      );
      fills.set(dot.props["data-dot-action"], core.props.fill);
    }
    assert.deepEqual(
      [...fills.keys()].sort(),
      ["claim", "done", "move", "review"],
      "all four actions have their own series color",
    );
    for (const action of ["claim", "review", "done", "move"]) {
      const pill = controls(tree, action).find(
        (node) => node.type === "button",
      );
      assert.ok(pill, `${action} legend pill renders`);
      const swatch = elementNodes(pill).find((node) => node.type === "i");
      assert.equal(
        swatch.props.style.background,
        fills.get(action),
        `${scenario.name} legend swatch matches its dots`,
      );
    }
  }
});

test("every tooltip state label meets 4.5:1 on its themed pill surface", () => {
  for (const scenario of CONTRAST_SCENARIOS) {
    const tree = renderPanel({ ...scenario.options });
    assert.equal(tree.props["data-kp-theme"], scenario.theme);
    const style = tree.props.style;
    const assertPair = (label, textToken, backgroundToken) => {
      const contrast = contrastRatio(style[textToken], style[backgroundToken]);
      assert.ok(
        contrast >= 4.5,
        `${scenario.name} ${label} tooltip label is ${contrast.toFixed(2)}:1`,
      );
    };
    assertPair("state", "--kp-tip-state-text", "--kp-tip-state-bg");
    assertPair("done", "--kp-tip-done-text", "--kp-tip-done-bg");
    assertPair("review", "--kp-tip-review-text", "--kp-tip-review-bg");
    assertPair("doing", "--kp-tip-doing-text", "--kp-tip-doing-bg");
    assertPair("project", "--kp-tip-proj-text", "--kp-tip-proj-bg");
    for (const token of ["--kp-tip-text", "--kp-tip-muted"]) {
      const contrast = contrastRatio(style[token], style["--kp-tip-surface"]);
      assert.ok(
        contrast >= 4.5,
        `${scenario.name} ${token} on the tooltip surface is ${contrast.toFixed(2)}:1`,
      );
    }
  }
  const css = loadClient([], board()).internals.cockpitCss;
  for (const token of [
    "--kp-tip-surface",
    "--kp-tip-state-text",
    "--kp-tip-state-bg",
    "--kp-tip-done-text",
    "--kp-tip-done-bg",
    "--kp-tip-review-text",
    "--kp-tip-review-bg",
    "--kp-tip-doing-text",
    "--kp-tip-doing-bg",
  ]) {
    assert.ok(
      css.includes(`var(${token}`),
      `the tooltip CSS consumes ${token}`,
    );
  }
});

/**
 * Every small status label #3906 added. Each rule must consume a themed
 * foreground/background pair from COCKPIT_THEME, not a dark-only literal.
 */
const STATUS_CONTRAST_RULES = [
  {
    className: "kp-pill-emerald",
    selector: ".kp-cockpit .kp-pill-emerald",
    fg: "--kp-status-runtime-text",
    bg: "--kp-status-runtime-bg",
  },
  {
    className: "kp-pill-board",
    selector: ".kp-cockpit .kp-pill-board",
    fg: "--kp-status-board-text",
    bg: "--kp-status-board-bg",
  },
  {
    className: "kp-pill-stale",
    selector: ".kp-cockpit .kp-pill-stale",
    fg: "--kp-status-stale-text",
    bg: "--kp-status-stale-bg",
  },
  {
    className: "kp-pill-pending",
    selector: ".kp-cockpit .kp-pill-pending",
    fg: "--kp-status-pending-text",
    bg: "--kp-status-pending-bg",
  },
  {
    className: "kp-pill-empty",
    selector: ".kp-cockpit .kp-pill-empty",
    fg: "--kp-status-empty-text",
    bg: "--kp-status-empty-bg",
  },
  {
    className: "kp-source-chip",
    selector: ".kp-cockpit .kp-source-chip",
    fg: "--kp-status-source-text",
    bg: "--kp-status-source-bg",
  },
  {
    className: "kp-updated",
    selector: ".kp-cockpit .kp-updated",
    fg: "--kp-status-updated-text",
    bg: "--kp-status-updated-bg",
  },
  {
    className: "kp-live-note",
    selector: ".kp-cockpit .kp-live-note",
    fg: "--kp-status-note-text",
    bg: "--kp-status-note-bg",
  },
  {
    className: "kp-row-tag",
    selector: ".kp-cockpit .kp-row-tag",
    fg: "--kp-status-muted-text",
    bg: "--kp-status-muted-bg",
  },
  {
    className: "kp-model-source",
    selector: ".kp-cockpit .kp-model-source",
    fg: "--kp-status-muted-text",
    bg: "--kp-status-muted-bg",
  },
  {
    className: "kp-model-source-empty",
    selector: ".kp-cockpit .kp-model-source-empty",
    fg: "--kp-status-muted-text",
    bg: "--kp-status-muted-bg",
  },
];

function cssRuleBlock(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `missing CSS rule ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open >= 0 && close > open, `unterminated CSS rule ${selector}`);
  return css.slice(open + 1, close);
}

test("all new cockpit status text meets 4.5:1 in light and dark themes", () => {
  const css = loadClient([], board()).internals.cockpitCss;
  for (const rule of STATUS_CONTRAST_RULES) {
    const block = cssRuleBlock(css, rule.selector);
    assert.ok(
      new RegExp(`color:\\s*var\\(${rule.fg}\\)`).test(block),
      `${rule.selector} must consume ${rule.fg}`,
    );
    assert.ok(
      new RegExp(`background:\\s*var\\(${rule.bg}\\)`).test(block),
      `${rule.selector} must consume ${rule.bg}`,
    );
  }

  const now = Date.now();
  const runtimeLive = {
    doing: 1,
    review: 0,
    todo: 0,
    activeAgents: 1,
    mainAgents: 1,
    subagents: 0,
    orchestratingAgents: 0,
    idleAgents: 2,
    source: "runtime",
    sources: ["pi"],
    updatedAt: new Date(now).toISOString(),
    ttlMs: 60_000,
    models: [],
  };
  const boardLive = {
    doing: 1,
    review: 0,
    todo: 0,
    activeAgents: 1,
    mainAgents: 0,
    subagents: 1,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "board",
    models: [{ family: "deepseek", label: "DeepSeek", agents: 1, cards: 1 }],
  };
  const cases = [
    { name: "runtime", live: runtimeLive, status: "ready" },
    { name: "board", live: boardLive, status: "ready" },
    {
      name: "stale",
      live: {
        ...runtimeLive,
        updatedAt: new Date(now - 5 * 60_000).toISOString(),
      },
      status: "ready",
    },
    { name: "pending", live: runtimeLive, status: "loading" },
    {
      name: "empty",
      live: { ...boardLive, activeAgents: 0, models: [] },
      status: "ready",
    },
  ];

  for (const scenario of CONTRAST_SCENARIOS) {
    const seen = new Set();
    for (const entry of cases) {
      const tree = renderPanel({
        ...scenario.options,
        state: contrastState(),
        cockpit: {
          status: entry.status,
          data: cockpitFrame(null, entry.live, { done: 1 }),
          error: null,
          receivedAt: now,
        },
      });
      const style = tree.props.style;
      for (const node of elementNodes(tree)) {
        const classes = String(node.props?.className ?? "").split(/\s+/);
        for (const rule of STATUS_CONTRAST_RULES) {
          if (!classes.includes(rule.className)) continue;
          seen.add(rule.className);
          const foreground = style[rule.fg];
          const background = style[rule.bg];
          assert.match(foreground, /^#[0-9a-fA-F]{6}$/);
          assert.match(background, /^#[0-9a-fA-F]{6}$/);
          const ratio = contrastRatio(foreground, background);
          assert.ok(
            ratio >= 4.5,
            `${scenario.name} ${entry.name} ${rule.className} is ${ratio.toFixed(2)}:1 (${foreground} on ${background})`,
          );
        }
      }
    }
    for (const rule of STATUS_CONTRAST_RULES) {
      assert.ok(
        seen.has(rule.className),
        `${scenario.name} rendered ${rule.className} in at least one state`,
      );
    }
  }
});

test("follow-light semantic text mix meets WCAG AA on panel surfaces", () => {
  const ratio = loadClient([], board()).internals.panelTextMix;
  const primary = "#1f2329"; // DSH built-in light label-primary
  const mix = (foreground, background, percent) =>
    foreground
      .slice(1)
      .match(/../g)
      .map((channel, index) =>
        Math.round(
          (parseInt(channel, 16) * percent +
            parseInt(background.slice(1 + index * 2, 3 + index * 2), 16) *
              (100 - percent)) /
            100,
        ),
      );
  const luminance = (channels) => {
    const linear = channels.map((channel) => {
      const value = channel / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const contrast = (foreground, background) => {
    const values = [luminance(foreground), luminance(background)].sort(
      (a, b) => b - a,
    );
    return (values[0] + 0.05) / (values[1] + 0.05);
  };
  const white = [255, 255, 255];
  for (const [name, semantic] of [
    ["success", "#22c55e"],
    ["warn", "#f59e0b"],
    ["danger", "#ef4444"],
    ["brand", "#3b82f6"],
  ]) {
    const text = mix(semantic, primary, ratio);
    assert.ok(
      contrast(text, white) >= 4.5,
      `${name} small text must meet WCAG AA on a white panel surface`,
    );
  }
  const successText = mix("#22c55e", primary, ratio);
  assert.ok(
    contrast(successText, [217, 251, 229]) >= 4.5,
    "success small text must also meet WCAG AA on its tinted pill",
  );
});

test("panel CSS does not use low-contrast Host tertiary directly for text", () => {
  const css = loadClient([], board()).internals.cockpitCss;
  assert.doesNotMatch(
    css,
    /(?:color|fill):\s*var\(--dsw-alias-label-tertiary/,
    "small panel text must go through the readable muted-text token",
  );
});

/** Let the async `startFullBoard` chain finish before the next render. */
async function flushPromises(times = 5) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** The default fetch result for the Full board route, keyed by its URL. */
function fullBoardResponse(url) {
  return async (request) => {
    if (!String(request).endsWith("/api/ukb/web")) {
      return { ok: true, text: async () => JSON.stringify(board()) };
    }
    return {
      ok: true,
      text: async () => JSON.stringify({ url, mode: "local", reused: false }),
    };
  };
}

/** A Full board answer held open so a test can act before it arrives. */
function pendingFullBoardResponse(url) {
  let release = null;
  return {
    fetch: (request) => {
      if (!String(request).endsWith("/api/ukb/web")) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(board()),
        });
      }
      return new Promise((resolve) => {
        release = () =>
          resolve({
            ok: true,
            text: async () =>
              JSON.stringify({ url, mode: "local", reused: false }),
          });
      });
    },
    release: () => {
      assert.ok(release, "the Full board request is in flight");
      release();
    },
  };
}

/** Click the header's Full board button once. */
function clickFullBoard(tree) {
  const button = elementNodes(tree).find(
    (node) => node.type === "button" && textOf(node) === "Full board ↗",
  );
  assert.ok(button, "the Full board button renders");
  button.props.onClick();
}

test("a blocked popup shows the Full board URL as a real clickable link", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  let anchorClicks = 0;
  const opened = [];
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened.push(args);
      return null;
    },
    // A synthetic anchor click cannot tell whether the browser allowed it.
    createElement: () => ({
      click: () => {
        anchorClicks += 1;
      },
    }),
    fetch: fullBoardResponse(url),
  });

  clickFullBoard(panel.render());
  await flushPromises();
  const tree = panel.render();
  const link = elementNodes(tree).find(
    (node) => node.type === "a" && node.props?.href === url,
  );
  assert.ok(link, "the fallback link carries the real URL");
  assert.equal(link.props.target, "_blank");
  assert.deepEqual(
    opened,
    [
      ["about:blank", "_blank"],
      [url, "_blank"],
    ],
    "the blank tab and the direct URL were both attempted and blocked",
  );
  assert.equal(
    anchorClicks,
    0,
    "a synthetic anchor click is not treated as a successful open",
  );
});

test("a Full board URL that needs normalization is opened and linked by its parsed href", async () => {
  const raw = "  HTTP://Board.Example.test:80/board?token=abc ";
  const normalized = new URL(raw.trim()).href;
  assert.equal(normalized, "http://board.example.test/board?token=abc");
  const opened = [];
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened.push(args);
      return null;
    },
    createElement: () => ({ click() {} }),
    fetch: fullBoardResponse(raw),
  });

  clickFullBoard(panel.render());
  await flushPromises();
  const tree = panel.render();

  assert.deepEqual(
    opened,
    [
      ["about:blank", "_blank"],
      [normalized, "_blank"],
    ],
    "the direct open uses the parsed href rather than the unnormalized response",
  );
  const link = elementNodes(tree).find(
    (node) => node.type === "a" && node.props?.href === normalized,
  );
  assert.ok(link, "the fallback link carries the parsed href");
  assert.equal(link.props.target, "_blank");
  assert.ok(
    !elementNodes(tree).some(
      (node) => node.type === "a" && node.props?.href === raw,
    ),
    "the raw response value is never rendered as an anchor",
  );
});

test("DSH Desktop opens the full board from the top button in one click", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  const opened = [];
  const panel = interactivePanel({
    desktop: true,
    // DSH Desktop denies new Electron windows: about:blank opens nothing,
    // while an http URL is handed to the system browser and still returns null.
    windowOpen: (...args) => {
      opened.push(args);
      return null;
    },
    fetch: fullBoardResponse(url),
  });

  let tree = panel.render();
  clickFullBoard(tree);
  await flushPromises();
  tree = panel.render();

  assert.deepEqual(
    opened,
    [
      ["about:blank", "_blank"],
      [url, "_blank", "noopener,noreferrer"],
    ],
    "after the denied blank tab, the top button opens the real URL itself without an opener or referrer",
  );
  assert.ok(
    !elementNodes(tree).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "the Desktop launch does not leave a second link to click",
  );
  assert.ok(
    elementNodes(tree).some(
      (node) => node.type === "button" && textOf(node) === "Full board ↗",
    ),
    "the header button returns to idle after dispatching the URL",
  );
});

test("a direct URL tab opens successfully when the blank tab was denied", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  const opened = [];
  const directTab = {
    location: {
      set href(_value) {
        throw new Error("the URL tab must not be navigated a second time");
      },
    },
  };
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened.push(args);
      return opened.length === 1 ? null : directTab;
    },
    fetch: fullBoardResponse(url),
  });

  clickFullBoard(panel.render());
  await flushPromises();
  const tree = panel.render();

  assert.deepEqual(opened, [
    ["about:blank", "_blank"],
    [url, "_blank"],
  ]);
  assert.equal(
    directTab.opener,
    null,
    "the regular-browser direct tab clears its opener after opening",
  );
  assert.ok(
    !elementNodes(tree).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "a real URL tab needs no fallback link",
  );
});

test("a blank tab that fails to navigate is closed and, when the retry is blocked, the link appears", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  let anchorClicks = 0;
  let attempts = 0;
  const tab = {
    closed: 0,
    location: {
      replace() {
        throw new Error("navigation blocked");
      },
      set href(_value) {
        throw new Error("navigation blocked");
      },
    },
    close() {
      this.closed += 1;
    },
  };
  const panel = interactivePanel({
    windowOpen: () => {
      attempts += 1;
      return attempts === 1 ? tab : null;
    },
    createElement: () => ({
      click: () => {
        anchorClicks += 1;
      },
    }),
    fetch: fullBoardResponse(url),
  });

  clickFullBoard(panel.render());
  await flushPromises();
  const tree = panel.render();
  assert.equal(tab.closed, 1, "the tab that could not navigate is closed");
  assert.equal(
    attempts,
    2,
    "the failed blank tab is followed by one direct attempt",
  );
  assert.equal(anchorClicks, 0);
  assert.ok(
    elementNodes(tree).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "the fallback link appears after the direct retry is also blocked",
  );
});

test("a blank tab whose navigation fails retries the real URL directly", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  const opened = [];
  let attempts = 0;
  let navigationAttempts = 0;
  const blank = {
    closed: false,
    location: {
      set href(_value) {
        navigationAttempts += 1;
        throw new Error("navigation blocked");
      },
    },
    close() {
      this.closed = true;
    },
  };
  const direct = {
    location: {
      set href(_value) {
        throw new Error("the direct URL tab must not be navigated twice");
      },
    },
  };
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened.push(args);
      attempts += 1;
      return attempts === 1 ? blank : direct;
    },
    fetch: fullBoardResponse(url),
  });

  clickFullBoard(panel.render());
  await flushPromises();
  const tree = panel.render();

  assert.deepEqual(opened, [
    ["about:blank", "_blank"],
    [url, "_blank"],
  ]);
  assert.equal(navigationAttempts, 1, "navigation is tried before the retry");
  assert.equal(blank.closed, true, "the unusable blank tab is closed");
  assert.equal(direct.opener, null);
  assert.ok(
    !elementNodes(tree).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "a successful direct retry does not leave the fallback link",
  );
});

test("a pre-opened tab closed before the response falls back to a direct URL attempt", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  const opened = [];
  let attempts = 0;
  let blankNavigated = false;
  const blank = {
    closed: false,
    closeCalls: 0,
    location: {
      set href(_value) {
        blankNavigated = true;
      },
    },
    close() {
      this.closeCalls += 1;
      this.closed = true;
    },
  };
  const pending = pendingFullBoardResponse(url);
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened.push(args);
      attempts += 1;
      return attempts === 1
        ? blank
        : {
            location: {
              set href(_value) {
                throw new Error(
                  "the direct URL tab must not be navigated twice",
                );
              },
            },
          };
    },
    fetch: pending.fetch,
  });

  clickFullBoard(panel.render());
  await flushPromises(1);
  blank.closed = true;
  pending.release();
  await flushPromises();
  const tree = panel.render();

  assert.deepEqual(opened, [
    ["about:blank", "_blank"],
    [url, "_blank"],
  ]);
  assert.equal(blankNavigated, false, "a closed tab must not be navigated");
  assert.ok(
    !elementNodes(tree).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "the direct retry succeeds without a second click on a link",
  );
});

test("a non-http(s) Full board URL is closed and reported without navigating or linking", async () => {
  for (const bad of [
    "mailto:board@example.test",
    "javascript:alert(1)",
    "http:board.example.test/board",
    "https:board.example.test/board",
  ]) {
    for (const hasBlankTab of [true, false]) {
      const opened = [];
      let navigated = false;
      const blank = {
        closed: false,
        location: {
          set href(_value) {
            navigated = true;
          },
        },
        close() {
          this.closed = true;
        },
      };
      const panel = interactivePanel({
        windowOpen: (...args) => {
          opened.push(args);
          return hasBlankTab ? blank : null;
        },
        fetch: fullBoardResponse(bad),
      });

      clickFullBoard(panel.render());
      await flushPromises();
      const tree = panel.render();

      assert.deepEqual(
        opened,
        [["about:blank", "_blank"]],
        `${bad} must not trigger a direct window.open`,
      );
      assert.equal(navigated, false, `${bad} must not reach location.href`);
      if (hasBlankTab) {
        assert.equal(blank.closed, true, `${bad} closes the pre-opened tab`);
      }
      assert.ok(
        !elementNodes(tree).some((node) => node.type === "a"),
        `${bad} must not render a fallback anchor`,
      );
      const text = textOf(tree);
      assert.match(text, /Could not start the full board: /u);
      assert.match(text, /absolute http\(s\) URL|must use http/u);
    }
  }
});

test("two Full board clicks in the same render frame make one request and one blank tab", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  const pending = pendingFullBoardResponse(url);
  const opened = [];
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened.push(args);
      return {
        location: {
          set href(_value) {
            throw new Error("the blank tab must not be navigated by this test");
          },
        },
        close() {},
      };
    },
    fetch: pending.fetch,
  });

  const tree = panel.render();
  const button = elementNodes(tree).find(
    (node) => node.type === "button" && textOf(node) === "Full board ↗",
  );
  assert.ok(button, "the Full board button renders");
  button.props.onClick();
  button.props.onClick();

  assert.equal(opened.length, 1, "the second same-frame click is ignored");
  assert.equal(
    panel.fetched.filter((url) => String(url).endsWith("/api/ukb/web")).length,
    1,
    "only one start request is sent",
  );

  pending.release();
  await flushPromises();
});

test("unmounting closes a pending blank tab and ignores the late response", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  const pending = pendingFullBoardResponse(url);
  const opened = [];
  const blank = {
    closed: false,
    closeCalls: 0,
    location: {
      set href(_value) {
        throw new Error("a pending tab must not be navigated after unmount");
      },
    },
    close() {
      this.closeCalls += 1;
      this.closed = true;
    },
  };
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened.push(args);
      return blank;
    },
    fetch: pending.fetch,
  });

  clickFullBoard(panel.render());
  const dispose = panel.flushEffects();
  dispose();
  assert.equal(blank.closed, true, "unmount closes the pre-opened blank tab");
  assert.equal(blank.closeCalls, 1);

  pending.release();
  await flushPromises();
  assert.deepEqual(
    opened,
    [["about:blank", "_blank"]],
    "a late response must not open another tab",
  );
  const tree = panel.render();
  assert.ok(
    !elementNodes(tree).some((node) => node.type === "a"),
    "a late response must not render a fallback anchor",
  );
  assert.ok(
    !textOf(tree).includes("Could not start the full board"),
    "a late response must not set an error state",
  );
});

test("a synchronous blank tab is navigated without showing the fallback link", async () => {
  const url = "http://127.0.0.1:7321/?token=abc";
  let navigated = null;
  let opened = null;
  const tab = {
    location: {
      replace(value) {
        navigated = value;
      },
      set href(value) {
        navigated = value;
      },
    },
    close() {
      throw new Error("a successfully opened tab is not closed");
    },
  };
  const panel = interactivePanel({
    windowOpen: (...args) => {
      opened = args;
      return tab;
    },
    createElement: () => {
      throw new Error("no synthetic anchor is needed with a real tab");
    },
    fetch: fullBoardResponse(url),
  });

  clickFullBoard(panel.render());
  await flushPromises();
  const tree = panel.render();
  assert.deepEqual(opened, ["about:blank", "_blank"]);
  assert.equal(navigated, url);
  assert.ok(
    !elementNodes(tree).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "a tab that opened does not also leave a fallback link",
  );
});

test("the project title, selector and shortcuts share one horizontal row", () => {
  const tree = renderPanel();
  const group = elementNodes(tree).find(
    (node) => node.props?.["data-project-filter"] === "true",
  );
  assert.ok(group, "the project controls have a single grouping row");
  assert.equal(group.props.style.display, "flex");
  assert.equal(group.props.style.flexDirection, "row");
  assert.equal(group.props.style.alignItems, "center");
  assert.equal(group.props.style.flexWrap, "nowrap");
  const select = elementNodes(group).find((node) => node.type === "select");
  assert.ok(
    group.children.includes(select),
    "the selector is a direct child of the horizontal row",
  );
  assert.equal(select.props.style.minWidth, 0, "the selector can shrink");
  for (const action of ["project-all", "project-current"]) {
    const button = controls(group, action)[0];
    assert.equal(button.props.style.flexShrink, 0, `${action} keeps its size`);
    assert.ok(
      button.props["aria-label"].startsWith(textOf(button)),
      `${action} keeps its visible label in the accessible name`,
    );
  }
});

test("ALL and CURRENT switch between the whole board and workspace project", () => {
  const panel = interactivePanel({
    props: workspaceProps("/Users/x/yard/using-kanban"),
  });
  let tree = panel.render();
  assert.ok(textOf(tree).includes("Ukanban card"));
  assert.ok(!textOf(tree).includes("Iceberg card"));

  controls(tree, "project-all")[0].props.onClick();
  tree = panel.render();
  assert.ok(textOf(tree).includes("Ukanban card"));
  assert.ok(textOf(tree).includes("Iceberg card"));
  assert.equal(controls(tree, "project-all")[0].props["aria-pressed"], true);

  controls(tree, "project-current")[0].props.onClick();
  tree = panel.render();
  assert.ok(textOf(tree).includes("Ukanban card"));
  assert.ok(!textOf(tree).includes("Iceberg card"));
  assert.equal(
    controls(tree, "project-current")[0].props["aria-pressed"],
    true,
  );
});

test("CURRENT is disabled when the workspace matches no project", () => {
  const tree = renderPanel({
    props: workspaceProps("/Users/x/yard/scratch"),
  });
  const current = controls(tree, "project-current")[0];
  assert.equal(current.props.disabled, true);
  assert.match(current.props.title, /No project matches/i);
});

test("the panel opens on the Session workspace's project", () => {
  const text = JSON.stringify(
    renderPanel({ props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  assert.ok(
    text.includes("Ukanban card"),
    "the workspace project's card is shown",
  );
  assert.ok(
    !text.includes("Iceberg card"),
    "another project's card is filtered out by default",
  );
  assert.ok(
    text.includes("1 of 2"),
    "the header keeps the whole-board count alongside the filtered one",
  );
});

test("a subdirectory of the project's repository counts as the project", () => {
  const text = JSON.stringify(
    renderPanel({
      props: workspaceProps("/Users/x/yard/using-kanban/packages/dsh"),
    }),
  );
  assert.ok(text.includes("Ukanban card"));
  assert.ok(!text.includes("Iceberg card"));
});

test("choosing All projects overrides the workspace default", () => {
  const text = JSON.stringify(
    renderPanel({
      props: workspaceProps("/Users/x/yard/using-kanban"),
      projectChoice: null,
    }),
  );
  assert.ok(text.includes("Ukanban card"));
  assert.ok(text.includes("Iceberg card"));
  assert.ok(
    text.includes("2 cards"),
    "an explicit All projects choice reads as the whole board",
  );
});

test("a workspace outside every project keeps the whole board", () => {
  const text = JSON.stringify(
    renderPanel({ props: workspaceProps("/Users/x/yard/scratch") }),
  );
  assert.ok(text.includes("Ukanban card"));
  assert.ok(text.includes("Iceberg card"));
  assert.ok(text.includes("2 cards"));
});

test("a host without the session hook still renders", () => {
  const text = JSON.stringify(renderPanel({ props: {} }));
  assert.ok(text.includes("Ukanban card"));
  assert.ok(text.includes("Iceberg card"));
});

function nodesOfType(tree, type) {
  const found = [];
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (!node || typeof node !== "object") return;
    if (node.type === type) found.push(node);
    walk(node.children);
  };
  walk(tree);
  return found;
}

function treeText(tree) {
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(treeText).join("");
  if (tree && typeof tree === "object") return treeText(tree.children ?? []);
  return "";
}

function renderCardBody(body) {
  const state = boardOf({
    todo: [card(1, "Markdown card", "using-kanban")],
  });
  return renderPanel({
    state,
    expandedId: 1,
    // The panel now shows an unavailable-telemetry paragraph when no pulse is
    // present; collapse the cockpit so Markdown assertions only see card text.
    cockpitCollapsed: true,
    details: {
      1: { status: "ready", fields: {}, body, history: "" },
    },
  });
}

test("a card body renders Markdown instead of its source", () => {
  const state = boardOf({
    todo: [card(1, "Markdown card", "using-kanban")],
  });
  const details = {
    1: {
      status: "ready",
      fields: {},
      body: [
        "## 标题",
        "",
        "- **重点**",
        "- `inline code`",
        "",
        "```js",
        "const x = 1;",
        "```",
        "",
        "| 列 | 值 |",
        "| --- | --- |",
        "| a | 1 |",
      ].join("\n"),
      history: "",
    },
  };
  const text = JSON.stringify(renderPanel({ state, expandedId: 1, details }));
  assert.ok(text.includes('"type":"h2"'), "heading element");
  assert.ok(text.includes('"type":"strong"'), "bold element");
  assert.ok(text.includes('"type":"code"'), "code elements");
  assert.ok(text.includes('"type":"table"'), "table element");
  assert.ok(!text.includes("## 标题"), "the source marker is gone");
});

test("underscores inside words stay literal in a card body", () => {
  const tree = renderCardBody(
    "Keep turn_cache_key, snake_case_name, foo__bar__baz and 中文_变量_名 intact.",
  );
  const text = treeText(tree);
  for (const literal of [
    "turn_cache_key",
    "snake_case_name",
    "foo__bar__baz",
    "中文_变量_名",
  ]) {
    assert.ok(text.includes(literal), `${literal} stays literal`);
  }
  for (const mangled of ["turncachekey", "snakecasename"]) {
    assert.ok(!text.includes(mangled), `${mangled} is not produced`);
  }
  const emphasized = [
    ...nodesOfType(tree, "em"),
    ...nodesOfType(tree, "strong"),
  ].map(treeText);
  for (const eaten of ["cache", "case", "bar"]) {
    assert.ok(!emphasized.includes(eaten), `${eaten} is not emphasized`);
  }
});

test("standalone underscores and asterisks still mark emphasis", () => {
  const tree = renderCardBody(
    "An _em_ and a __strong__ beside *star* and **stars**, plus (_paren_).",
  );
  const em = nodesOfType(tree, "em").map(treeText);
  const strong = nodesOfType(tree, "strong").map(treeText);
  assert.ok(em.includes("em"), "underscore italic");
  assert.ok(strong.includes("strong"), "underscore bold");
  assert.ok(em.includes("star"), "asterisk italic");
  assert.ok(strong.includes("stars"), "asterisk bold");
  assert.ok(em.includes("paren"), "punctuation-bounded italic");
});

test("underscore emphasis may wrap an intraword underscore", () => {
  const tree = renderCardBody("An _foo_bar_ token.");
  assert.ok(
    nodesOfType(tree, "em").map(treeText).includes("foo_bar"),
    "the inner underscore stays literal while the outer pair emphasizes",
  );
});

test("inline code keeps identifiers with underscores verbatim", () => {
  const tree = renderCardBody("`turn_cache_key` and `__init__`");
  const code = nodesOfType(tree, "code").map(treeText);
  assert.ok(code.includes("turn_cache_key"));
  assert.ok(code.includes("__init__"));
});

test("external links open in a new window with safe rel", () => {
  const tree = renderCardBody(
    "[https](https://example.com/a) and [http](http://example.com/b)",
  );
  const anchors = nodesOfType(tree, "a").filter((node) =>
    ["https://example.com/a", "http://example.com/b"].includes(node.props.href),
  );
  assert.equal(anchors.length, 2, "both external links are anchors");
  for (const anchor of anchors) {
    assert.equal(anchor.props.target, "_blank");
    const rel = String(anchor.props.rel ?? "").split(/\s+/);
    assert.ok(rel.includes("noopener"), "rel includes noopener");
    assert.ok(rel.includes("noreferrer"), "rel includes noreferrer");
  }
});

test("relative document links keep their label without a dead link", () => {
  const tree = renderCardBody("see [design](docs/design.md) for details");
  const text = treeText(tree);
  assert.ok(text.includes("see design for details"));
  assert.ok(!text.includes("docs/design.md"), "the dead path is not shown");
  assert.ok(
    !nodesOfType(tree, "a").some((node) =>
      String(node.props.href ?? "").includes("design"),
    ),
    "no anchor is created for the relative path",
  );
});

test("javascript links never become executable anchors", () => {
  const tree = renderCardBody("[x](javascript:alert(1))");
  assert.ok(treeText(tree).includes("x"), "the label is kept");
  assert.ok(
    !JSON.stringify(tree).includes("javascript:"),
    "no href carries the dangerous scheme",
  );
  assert.ok(
    !nodesOfType(tree, "a").some((node) =>
      /^javascript:/i.test(String(node.props.href ?? "")),
    ),
    "no anchor uses javascript:",
  );
});

test("each row shows the card priority", () => {
  const state = boardOf({
    todo: [
      card(1, "Urgent", "using-kanban", { priority: "high" }),
      card(2, "Routine", "using-kanban"),
      card(3, "Later", "using-kanban", { priority: "low" }),
    ],
  });
  const text = JSON.stringify(
    renderPanel({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  for (const [id, label] of [
    [1, "HIGH"],
    [2, "NORMAL"],
    [3, "LOW"],
  ]) {
    assert.ok(
      text.includes(`"data-priority":"${label.toLowerCase()}"`),
      `#${id} priority mark`,
    );
    assert.ok(text.includes(label), `#${id} label`);
  }
  assert.ok(text.includes('title":"high priority"'), "full priority tooltip");
  assert.ok(
    text.indexOf('"data-card-id":1') < text.indexOf('"data-priority":"high"'),
    "priority follows the card id",
  );
});

test("the scope and card id are wrapped as their own marks", () => {
  const text = JSON.stringify(renderPanel());
  assert.ok(text.includes('"data-scope":"using-kanban"'), "project badge");
  assert.ok(text.includes('"data-card-id":1'), "card id badge");
  assert.ok(
    text.includes('"title":"using-kanban"'),
    "project badge keeps a full-name tooltip",
  );
});

test("cards render as one row each, not as a two-column grid", () => {
  const text = JSON.stringify(renderPanel());
  assert.ok(!text.includes("auto-fill"), "the card grid is gone");
  assert.ok(
    text.includes('"data-depth":0'),
    "a card is a row that knows its depth",
  );
});

test("a card's children nest under it, one row each", () => {
  const state = boardOf({
    todo: [
      card(10, "Umbrella card", "using-kanban", { children: [11, 12] }),
      card(11, "First part", "using-kanban", { parent: 10 }),
      card(12, "Second part", "using-kanban", { parent: 10 }),
    ],
  });
  const text = JSON.stringify(
    renderPanel({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  for (const id of [10, 11, 12]) {
    assert.equal(
      text.split(`"data-card":${id}`).length - 1,
      1,
      `#${id} is drawn once`,
    );
  }
  assert.ok(text.indexOf('"data-card":10') < text.indexOf('"data-card":11'));
  assert.ok(text.indexOf('"data-card":10') < text.indexOf('"data-card":12'));
  assert.ok(text.includes('"data-depth":1'), "parts are indented");
});

test("cards are newest-first by last change, including nested parts", () => {
  const state = boardOf({
    todo: [
      card(1, "Older root", "using-kanban", {
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      card(2, "Newest root", "using-kanban", {
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
      card(10, "Umbrella", "using-kanban", {
        updatedAt: "2026-02-01T00:00:00.000Z",
        children: [11, 12],
      }),
      card(11, "Older part", "using-kanban", {
        parent: 10,
        updatedAt: "2026-01-15T00:00:00.000Z",
      }),
      card(12, "Newer part", "using-kanban", {
        parent: 10,
        updatedAt: "2026-02-15T00:00:00.000Z",
      }),
    ],
  });
  const text = JSON.stringify(
    renderPanel({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  const at = (id) => text.indexOf(`"data-card":${id},`);
  assert.ok(at(2) < at(10), "newest root first");
  assert.ok(at(10) < at(1), "older root after the umbrella");
  assert.ok(at(12) < at(11), "newest part first inside the umbrella");
  assert.ok(at(10) < at(12), "the umbrella still precedes its parts");
});

test("an umbrella row carries its children's progress", () => {
  const state = boardOf({
    todo: [
      card(40, "Progress umbrella", "using-kanban", { children: [41, 42] }),
      card(41, "A part", "using-kanban", { parent: 40 }),
    ],
    done: [card(42, "B part", "using-kanban", { state: "done", parent: 40 })],
  });
  const text = JSON.stringify(
    renderPanel({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  assert.ok(text.includes("▸1/2"), "done/total comes from the whole board");
});

test("a part in another state is drawn once, in its own column", () => {
  const state = boardOf({
    todo: [card(20, "Cross umbrella", "using-kanban", { children: [21] })],
    done: [
      card(21, "Done part", "using-kanban", { state: "done", parent: 20 }),
    ],
  });
  const text = JSON.stringify(
    renderPanel({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  assert.equal(text.split('"data-card":21').length - 1, 1, "one card, one row");
  assert.ok(
    text.indexOf('"data-card":21') > text.indexOf("Done"),
    "it sits in Done, not under the umbrella",
  );
  assert.ok(text.includes("⤷#20"), "the part still names its umbrella");
});

test("a card whose umbrella is filtered out keeps the parent marker", () => {
  const state = boardOf({
    todo: [card(30, "Orphan part", "using-kanban", { parent: 99 })],
  });
  const text = JSON.stringify(
    renderPanel({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  assert.ok(text.includes("⤷#99"));
});

test("the composer chip counts only the workspace's project", () => {
  const state = boardOf({
    todo: [
      card(1, "Ukanban todo", "using-kanban"),
      card(2, "Iceberg todo", "iceberg"),
      card(3, "Another iceberg", "iceberg"),
    ],
    doing: [card(4, "Ukanban doing", "using-kanban")],
    review: [card(5, "Iceberg review", "iceberg")],
  });
  const text = JSON.stringify(
    renderChip({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
  );
  assert.ok(
    text.includes("using-kanban"),
    "the chip names the scope it counted",
  );
  assert.ok(text.includes("todo 1"), "only the workspace project's todo");
  assert.ok(text.includes("doing 1"));
  assert.ok(text.includes("review 0"));
  assert.ok(
    !text.includes("todo 3"),
    "the other projects' cards stay out of the count",
  );
});

test("the chip falls back to the whole board outside any project", () => {
  const state = boardOf({
    todo: [
      card(1, "A", "using-kanban"),
      card(2, "B", "iceberg"),
      card(3, "C", "iceberg"),
    ],
  });
  const text = JSON.stringify(
    renderChip({ state, props: workspaceProps("/Users/x/yard/scratch") }),
  );
  assert.ok(text.includes("todo 3"));
});

test("a workspace with no flow cards hides the chip", () => {
  const state = boardOf({
    todo: [card(1, "Elsewhere", "iceberg")],
    done: [card(2, "Shipped here", "using-kanban", { state: "done" })],
  });
  assert.equal(
    renderChip({ state, props: workspaceProps("/Users/x/yard/using-kanban") }),
    null,
  );
});

test("a chip without the session hook still counts the whole board", () => {
  const state = boardOf({
    todo: [card(1, "A", "using-kanban"), card(2, "B", "iceberg")],
  });
  const text = JSON.stringify(renderChip({ state, props: {} }));
  assert.ok(text.includes("todo 2"));
});

/** A board with live telemetry, so the Tasks Panel is on screen. */
function liveBoard() {
  const state = board();
  state.live = {
    doing: 1,
    review: 0,
    todo: 1,
    activeAgents: 1,
    mainAgents: 1,
    subagents: 0,
    runningAgents: 1,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    models: [],
  };
  return state;
}

/** The first element carrying a class token, if any. */
function nodeWithClass(tree, className) {
  return elementNodes(tree).find((node) =>
    String(node.props?.className ?? "")
      .split(" ")
      .includes(className),
  );
}

/** Render the panel against a board in the given loading lifecycle state. */
function renderBoardInStatus(status, options = {}) {
  const { state = board(), props = {}, ...rest } = options;
  const hookValues = panelStateSlots({ ...rest, state });
  hookValues[0] = {
    status,
    board: status === "ready" ? state : null,
    identity: state.identity,
    error: status === "error" ? "board backend down" : null,
    at: Date.now(),
  };
  const registered = loadClient(hookValues, state, {
    fetch: rest.fetch,
    storage: rest.storage,
  });
  const panel = registered.get(
    "sidebar.right.pane.tab:@wayblink/kanbanplus-dsh/board",
  );
  assert.equal(typeof panel, "function", "panel body must be registered");
  return registered.render(panel, props);
}

/** Assert the one scroll region owns the cockpit while the console stays outside. */
function assertCockpitInBoardScroll(tree) {
  const scrolls = elementNodes(tree).filter((node) =>
    String(node.props?.className ?? "")
      .split(" ")
      .includes("kp-board-scroll"),
  );
  assert.equal(scrolls.length, 1, "the panel has one board scroll region");
  const scroll = scrolls[0];
  const cockpit = nodeWithClass(tree, "kp-cockpit");
  assert.ok(cockpit, "the Tasks Panel is rendered");
  assert.ok(
    elementNodes(scroll).includes(cockpit),
    "the Tasks Panel scrolls inside the board scroll region",
  );
  const consoleNode = nodeWithClass(tree, "kp-console");
  assert.ok(consoleNode, "the top console is rendered");
  assert.ok(
    !elementNodes(scroll).includes(consoleNode),
    "the top console stays outside the scroll region",
  );
  return scroll;
}

test("Tasks Panel and cards share the board scroll region", () => {
  const state = liveBoard();
  const tree = renderPanel({
    state,
    cockpit: { status: "ready", data: state, error: null },
  });
  const scroll = assertCockpitInBoardScroll(tree);
  assert.ok(textOf(scroll).includes("Tasks Panel"));
  assert.ok(
    elementNodes(scroll).some(
      (node) => node.props?.["data-card"] !== undefined,
    ),
    "cards live in the same scroll region as the Tasks Panel",
  );
});

test("a collapsed Tasks Panel still scrolls with the cards", () => {
  const state = liveBoard();
  const tree = renderPanel({
    state,
    cockpitCollapsed: true,
    cockpit: { status: "ready", data: state, error: null },
  });
  const scroll = assertCockpitInBoardScroll(tree);
  assert.ok(nodeWithClass(tree, "is-collapsed"), "the panel is collapsed");
  assert.ok(
    elementNodes(scroll).some(
      (node) => node.props?.["data-card"] !== undefined,
    ),
    "cards remain in the Tasks Panel's scroll region",
  );
});

test("Tasks Panel stays in the board scroll region while loading", () => {
  const state = liveBoard();
  const tree = renderBoardInStatus("loading", {
    state,
    cockpit: { status: "loading", data: null, error: null },
  });
  const scroll = assertCockpitInBoardScroll(tree);
  assert.ok(textOf(scroll).includes("Reading the board…"));
});

test("Tasks Panel stays in the board scroll region after a board error", () => {
  const state = liveBoard();
  const tree = renderBoardInStatus("error", {
    state,
    cockpit: {
      status: "error",
      data: null,
      error: { message: "cockpit down" },
    },
  });
  const scroll = assertCockpitInBoardScroll(tree);
  assert.ok(
    textOf(scroll).includes("Could not read the board: board backend down"),
  );
});

/** Render the session-header shortcut registered for the KanbanPlus panel. */
function renderHeaderQuickEntry({ state = board(), props = {} } = {}) {
  const registered = loadClient([], state);
  const entry = registered.get(
    "conversation.session.header.utilities:ukb-quick-entry",
  );
  assert.equal(
    typeof entry,
    "function",
    "header quick entry must be registered",
  );
  return { registered, tree: registered.render(entry, props) };
}

test("the header quick entry opens the KanbanPlus panel", () => {
  const { registered, tree } = renderHeaderQuickEntry();
  const button = elementNodes(tree).find((node) => node.type === "button");
  assert.ok(button, "the quick entry is a real button");
  assert.equal(button.props.type, "button");
  assert.equal(button.props["aria-label"], "Open KanbanPlus board");
  assert.equal(button.props.title, "Open KanbanPlus board");
  assert.ok(
    elementNodes(button).some((node) => node.type?.name === "KanbanGlyph"),
    "the entry carries the Kanban icon",
  );
  button.props.onClick();
  assert.deepEqual(
    registered.openTabCalls.map((call) => call.kind),
    ["ukb-board"],
  );
});

test("the header quick entry is always there, even with an empty board", () => {
  const { tree } = renderHeaderQuickEntry({
    state: boardOf({}),
    props: {},
  });
  const button = elementNodes(tree).find((node) => node.type === "button");
  assert.ok(button, "an empty board must not hide the entry");
  assert.equal(button.props.disabled, undefined);
});

function markupOf(tree) {
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(markupOf).join("");
  if (tree && typeof tree === "object") {
    if (typeof tree.type === "string") {
      return `<${tree.type}>${markupOf(tree.children)}</${tree.type}>`;
    }
    return markupOf(tree.children);
  }
  return "";
}

function bodyParagraphMarkup(body, needle) {
  const tree = renderCardBody(body);
  const paragraph = nodesOfType(tree, "p").find((node) =>
    treeText(node).includes(needle),
  );
  assert.ok(paragraph, `a paragraph containing ${needle}`);
  return markupOf(paragraph);
}

/** Serialize a rendered tree with an explicit stack so tests can go deep. */
function iterativeMarkup(tree) {
  let out = "";
  const stack = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === "string" || typeof node === "number") {
      out += String(node);
      continue;
    }
    if (Array.isArray(node)) {
      for (let index = node.length - 1; index >= 0; index -= 1) {
        stack.push(node[index]);
      }
      continue;
    }
    if (!node || typeof node !== "object") continue;
    if (typeof node.type === "string") {
      out += `<${node.type}>`;
      stack.push(`</${node.type}>`);
    }
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return out;
}

test("emphasis nests correctly with star and underscore delimiters", () => {
  assert.match(
    bodyParagraphMarkup("___foo___", "foo"),
    /^<p>(?:<em><strong>foo<\/strong><\/em>|<strong><em>foo<\/em><\/strong>)<\/p>$/,
  );
  assert.equal(
    bodyParagraphMarkup("__foo _bar_ baz__", "foo"),
    "<p><strong>foo <em>bar</em> baz</strong></p>",
  );
  assert.equal(
    bodyParagraphMarkup("_before **after_ end**", "before"),
    "<p><em>before **after</em> end**</p>",
  );
  assert.equal(
    bodyParagraphMarkup("💡_idea_💡", "idea"),
    "<p>💡<em>idea</em>💡</p>",
  );
  assert.equal(
    bodyParagraphMarkup("*foo **bar** baz*", "foo"),
    "<p><em>foo <strong>bar</strong> baz</em></p>",
  );
  assert.equal(
    bodyParagraphMarkup("_a *b_ c*", "a"),
    "<p><em>a *b</em> c*</p>",
  );
});

test("emphasis does not reach inside inline code or bare URLs", () => {
  assert.equal(
    bodyParagraphMarkup("_read `name_` now_", "read"),
    "<p><em>read <code>name_</code> now</em></p>",
  );
  const url = "https://example.com/a/_b_/c";
  const tree = renderCardBody(url);
  assert.ok(
    nodesOfType(tree, "a").some((node) => node.props.href === url),
    "the whole URL stays one link target",
  );
  assert.ok(treeText(tree).includes(url), "the URL text is verbatim");
  assert.ok(
    !nodesOfType(tree, "em").some((node) => treeText(node) === "b"),
    "underscores inside the URL are not emphasis",
  );
});

test("bare URLs give trailing delimiters back to surrounding emphasis", () => {
  assert.equal(
    bodyParagraphMarkup("_see https://example.com/a_b_c_", "see"),
    "<p><em>see <a>https://example.com/a_b_c</a></em></p>",
  );
  assert.equal(
    bodyParagraphMarkup("**see https://example.com/a_b_c**", "see"),
    "<p><strong>see <a>https://example.com/a_b_c</a></strong></p>",
  );
  assert.equal(
    bodyParagraphMarkup("_see https://example.com/a_b_c__", "see"),
    "<p><em>see <a>https://example.com/a_b_c</a></em>_</p>",
  );
  assert.equal(
    bodyParagraphMarkup("**see https://example.com/a_b_c***", "see"),
    "<p><strong>see <a>https://example.com/a_b_c</a></strong>*</p>",
  );
  for (const url of [
    "https://example.com/a/_b_/c",
    "https://example.com/path_",
    "https://example.com/a_*_",
  ]) {
    const tree = renderCardBody(url);
    assert.ok(
      nodesOfType(tree, "a").some((node) => node.props.href === url),
      `the whole ${url} stays one link target`,
    );
    assert.ok(treeText(tree).includes(url), `${url} is verbatim`);
  }
});

test("mixed emphasis closes in runs around a bare URL without polluting href", () => {
  assert.equal(
    bodyParagraphMarkup(" **_see https://example.com/a_b_c_** ", "see"),
    "<p><strong><em>see <a>https://example.com/a_b_c</a></em></strong></p>",
  );
  assert.equal(
    bodyParagraphMarkup(" _**see https://example.com/a_b_c**_ ", "see"),
    "<p><em><strong>see <a>https://example.com/a_b_c</a></strong></em></p>",
  );
  const standalone = renderCardBody("https://example.com/a_*_");
  const anchors = nodesOfType(standalone, "a");
  assert.ok(
    anchors.some((node) => node.props.href === "https://example.com/a_*_"),
    "an unmatched mixed run is restored in its original order",
  );
  assert.ok(treeText(standalone).includes("https://example.com/a_*_"));
});

test("deeply nested closed emphasis renders without a stack overflow", () => {
  for (const marker of ["*", "_"]) {
    const depth = 20000;
    const body = marker.repeat(depth) + "x" + marker.repeat(depth);
    const started = performance.now();
    const markup = iterativeMarkup(renderCardBody(body));
    const elapsed = performance.now() - started;
    assert.ok(
      markup.includes(
        `<p>${"<strong>".repeat(depth / 2)}x${"</strong>".repeat(depth / 2)}</p>`,
      ),
      `${depth} nested ${marker} delimiters render as closed tags`,
    );
    assert.ok(elapsed < 2000, `${depth} nested delimiters took ${elapsed}ms`);
  }
});

test("unclosed emphasis keeps long inputs linear and verbatim", () => {
  for (const body of [
    "_a ".repeat(2000),
    "_a ".repeat(6667),
    "*a ".repeat(6667),
  ]) {
    const expected = `<p>${body.trim()}</p>`;
    const started = performance.now();
    const markup = bodyParagraphMarkup(body, body.trim().slice(0, 8));
    const elapsed = performance.now() - started;
    assert.equal(markup, expected, "unclosed delimiters stay literal");
    assert.ok(
      elapsed < 100,
      `${body.length}-char body took ${elapsed.toFixed(1)}ms`,
    );
  }
});

test("repeated unclosed link openers stay linear", () => {
  for (const count of [4000, 50000]) {
    const body = "[a ".repeat(count);
    const started = performance.now();
    const tree = renderCardBody(body);
    const elapsed = performance.now() - started;
    assert.ok(
      iterativeMarkup(tree).includes(`<p>${body.trim()}</p>`),
      "the openers stay literal paragraph text",
    );
    assert.ok(
      elapsed < 200,
      `${body.length}-char body took ${elapsed.toFixed(1)}ms`,
    );
  }
});

test("repeated trailing URL delimiters fold back in linear time", () => {
  renderCardBody("https://e.test/x_ ".repeat(200));
  for (const [count, budget] of [
    [24000, 300],
    [48000, 600],
  ]) {
    const body = "https://e.test/x_ ".repeat(count);
    let tree;
    let elapsed = Infinity;
    for (let sample = 0; sample < 5; sample += 1) {
      const started = performance.now();
      tree = renderCardBody(body);
      elapsed = Math.min(elapsed, performance.now() - started);
    }
    const anchors = nodesOfType(tree, "a");
    assert.equal(anchors.length, count, "each URL stays one link");
    const markup = bodyParagraphMarkup(body, "https://e.test/x_");
    assert.ok(
      markup.startsWith("<p><a>https://e.test/x_</a>"),
      "the unmatched trailing delimiter is restored into the first link",
    );
    assert.ok(
      markup.endsWith("<a>https://e.test/x_</a></p>"),
      "the unmatched trailing delimiter is restored into the last link",
    );
    assert.ok(
      elapsed < budget,
      `${body.length}-char body took ${elapsed.toFixed(1)}ms`,
    );
  }
});

test("bracket opener probing caches close lookups before a trailing link", () => {
  for (const count of [4000, 200000]) {
    const body = `${"[a ".repeat(count)}] stray [ok](https://example.test/a)`;
    const started = performance.now();
    const tree = renderCardBody(body);
    const elapsed = performance.now() - started;
    const anchors = nodesOfType(tree, "a");
    assert.equal(
      anchors.length,
      1,
      "only the trailing explicit link is a link",
    );
    assert.equal(
      anchors[0].props.href,
      "https://example.test/a",
      "the trailing explicit link keeps its real href",
    );
    assert.ok(treeText(tree).includes("ok"), "the link label stays visible");
    assert.ok(
      elapsed < 300,
      `${body.length}-char body took ${elapsed.toFixed(1)}ms`,
    );
  }
});

/** A DOMRect-shaped box in viewport coordinates for scatter hover tests. */
function layoutBox(left, top, width, height) {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

/** A board whose 24h pulse carries two transition dots to hover. */
function scatterBoard() {
  const state = liveBoard();
  state.last24h = pulse24h([
    transition(1, 1, "claim", "todo", "doing"),
    transition(2, 2, "review", "doing", "review"),
  ]);
  return state;
}

const SCATTER_SCROLLER = layoutBox(892, 120, 376, 720);

/**
 * Hover the first scatter dot with fake layout boxes. The fixed tooltip is
 * positioned in viewport coordinates: Chromium keeps `container-type:
 * inline-size` from establishing a containing block for fixed descendants.
 */
function hoverScatterTooltip(panel, { dot, scroller }) {
  const tree = panel.render();
  const dotNode = elementNodes(tree).find(
    (node) => node.props?.["data-dot"] === true,
  );
  assert.ok(dotNode, "a scatter dot is rendered");
  const scrollerBox = { getBoundingClientRect: () => scroller };
  const svg = {
    getBoundingClientRect: () => scroller,
    closest: (selector) =>
      selector === ".kp-board-scroll" ? scrollerBox : null,
  };
  const target = {
    getBoundingClientRect: () => dot,
    ownerSVGElement: svg,
    closest: (selector) =>
      selector === ".kp-board-scroll" ? scrollerBox : null,
  };
  dotNode.props.onMouseEnter({ currentTarget: target });
  return panel.render();
}

/** The scatter tooltip card, if the current render shows one. */
function tooltipOf(tree) {
  return nodeWithClass(tree, "kp-scatter-tooltip");
}

const LONG_TIP_TITLE = "长".repeat(160);

/** A scatter whose first transition title wraps to many lines. */
function longTitleScatterBoard() {
  const state = scatterBoard();
  state.last24h.transitionsList[0].title = LONG_TIP_TITLE;
  return state;
}

/**
 * The fixed tooltip's worst-case CSS box. `viewportBottom` is the bottom of
 * the fixed containing block; the card may grow up to its `maxHeight`.
 */
function tooltipBox(style, viewportBottom) {
  const height = style.maxHeight;
  assert.ok(
    Number.isFinite(height) && height >= 0,
    "the tooltip is capped to the room on its side of the dot",
  );
  if (Number.isFinite(style.bottom)) {
    const bottom = viewportBottom - style.bottom;
    return { top: bottom - height, bottom, height };
  }
  assert.ok(Number.isFinite(style.top), "the tooltip anchors to top or bottom");
  return { top: style.top, bottom: style.top + height, height };
}

/** The tallest the tooltip can be must still sit inside the visible area. */
function assertTooltipInsideScroller(style, scroller) {
  const box = tooltipBox(style, scroller.bottom);
  assert.equal(style.overflowY, "auto", "oversized titles stay scrollable");
  assert.ok(
    box.top >= scroller.top + 8,
    `the tooltip top ${box.top} clears the visible top edge`,
  );
  assert.ok(
    box.bottom <= scroller.bottom - 8,
    `the tooltip bottom ${box.bottom} clears the visible bottom edge`,
  );
  return box;
}

test("a 160-character scatter title near the bottom is bottom-anchored inside the viewport", () => {
  const panel = interactivePanel({ state: longTitleScatterBoard() });
  const dot = layoutBox(1100, 800, 10, 10);
  const tree = hoverScatterTooltip(panel, {
    dot,
    scroller: SCATTER_SCROLLER,
  });
  const tip = tooltipOf(tree);
  assert.ok(tip, "hovering a dot shows its tooltip");
  assert.ok(
    textOf(tip).includes(LONG_TIP_TITLE),
    "the whole 160-character title is rendered",
  );
  const style = tip.props.style;
  assert.equal(style.position, "fixed");
  assert.ok(
    Number.isFinite(style.bottom),
    "with no room below, the card is anchored by its bottom edge",
  );
  assert.equal(style.top, undefined, "the old fixed-height top guess is gone");
  const box = assertTooltipInsideScroller(style, SCATTER_SCROLLER);
  assert.equal(
    box.bottom,
    dot.top - 10,
    "the card's bottom edge stays exactly GAP above the dot",
  );
  assert.ok(box.top < dot.top, "the card stays above the dot");
});

test("a 160-character scatter title near the top flips below and stays inside the viewport", () => {
  const panel = interactivePanel({ state: longTitleScatterBoard() });
  const dot = layoutBox(1050, 126, 10, 10);
  const tree = hoverScatterTooltip(panel, {
    dot,
    scroller: SCATTER_SCROLLER,
  });
  const tip = tooltipOf(tree);
  assert.ok(tip, "hovering a dot shows its tooltip");
  assert.ok(
    textOf(tip).includes(LONG_TIP_TITLE),
    "the whole 160-character title is rendered",
  );
  const style = tip.props.style;
  assert.equal(style.position, "fixed", "the card leaves the scroll flow");
  assert.ok(
    !Number.isFinite(style.bottom),
    "a card below the dot is anchored by its top edge",
  );
  assert.equal(style.top, dot.bottom + 10, "the card clears the dot below it");
  const box = assertTooltipInsideScroller(style, SCATTER_SCROLLER);
  assert.ok(box.top >= dot.bottom, "the flipped card stays below the dot");
  const left = style.left;
  assert.ok(left >= SCATTER_SCROLLER.left + 8, "the card clears the left edge");
  assert.ok(
    left + style.width <= SCATTER_SCROLLER.right - 8,
    "the card clears the right edge",
  );
});

test("a long scatter title is capped and scrolls when the visible area is short", () => {
  const shortScroller = layoutBox(892, 120, 376, 180);
  for (const dotTop of [126, 288]) {
    const panel = interactivePanel({ state: longTitleScatterBoard() });
    const tree = hoverScatterTooltip(panel, {
      dot: layoutBox(1050, dotTop, 10, 10),
      scroller: shortScroller,
    });
    const tip = tooltipOf(tree);
    assert.ok(tip, "hovering a dot shows its tooltip");
    const box = assertTooltipInsideScroller(tip.props.style, shortScroller);
    assert.ok(
      box.height < 160,
      "a short visible area caps the long-title card below its natural height",
    );
  }
});

test("the scatter tooltip clamps horizontally to the visible scroll area", () => {
  for (const dotLeft of [894, 1256]) {
    const panel = interactivePanel({ state: scatterBoard() });
    const dot = layoutBox(dotLeft, 400, 10, 10);
    const tree = hoverScatterTooltip(panel, {
      dot,
      scroller: SCATTER_SCROLLER,
    });
    const tip = tooltipOf(tree);
    assert.ok(tip, "hovering a dot shows its tooltip");
    assert.equal(tip.props.style.position, "fixed");
    const left = tip.props.style.left;
    assert.equal(tip.props.style.width, 300);
    assert.ok(
      left >= SCATTER_SCROLLER.left + 8,
      `a dot at x=${dotLeft} must not push the card off the left edge`,
    );
    assert.ok(
      left + tip.props.style.width <= SCATTER_SCROLLER.right - 8,
      `a dot at x=${dotLeft} must not push the card off the right edge`,
    );
  }
});

test("scrolling the board hides the scatter tooltip", () => {
  const panel = interactivePanel({ state: scatterBoard() });
  const tree = hoverScatterTooltip(panel, {
    dot: layoutBox(1050, 126, 10, 10),
    scroller: SCATTER_SCROLLER,
  });
  assert.ok(tooltipOf(tree), "hovering a dot shows its tooltip");
  const scroller = nodeWithClass(tree, "kp-board-scroll");
  assert.equal(
    typeof scroller.props.onScroll,
    "function",
    "the scroll region reports scrolling so hover can be cleared",
  );
  scroller.props.onScroll();
  assert.equal(
    tooltipOf(panel.render()),
    undefined,
    "the stale tooltip is gone after scrolling",
  );
});

/** Run every timeout that is still pending, as the event loop would. */
function flushTimers(panel) {
  for (const timer of panel.timers) {
    if (timer.cleared) continue;
    timer.cleared = true;
    timer.fn();
  }
}

/** Fire the hovered dot's mouse-leave handler so its close delay starts. */
function leaveScatterDot(tree) {
  const dot = elementNodes(tree).find(
    (node) => node.props?.["data-dot"] === true,
  );
  assert.ok(dot, "a scatter dot is rendered");
  dot.props.onMouseLeave({});
}

/** Every scatter dot, in the order the transitions are drawn. */
function scatterDots(tree) {
  return elementNodes(tree).filter((node) => node.props?.["data-dot"] === true);
}

/** Board rows that are expanded, read from the row's expanded background. */
function expandedScatterCards(tree) {
  return elementNodes(tree)
    .filter(
      (node) =>
        node.props?.["data-card"] !== undefined &&
        String(node.props?.style?.background ?? "").startsWith("color-mix("),
    )
    .map((node) => node.props["data-card"]);
}

/** A focusable scatter dot stand-in with the geometry `showTip` measures. */
function scatterDotTarget({
  dot = layoutBox(1050, 126, 10, 10),
  scroller = SCATTER_SCROLLER,
} = {}) {
  const scrollerBox = { getBoundingClientRect: () => scroller };
  const svg = {
    getBoundingClientRect: () => scroller,
    closest: (selector) =>
      selector === ".kp-board-scroll" ? scrollerBox : null,
  };
  return {
    getBoundingClientRect: () => dot,
    ownerSVGElement: svg,
    closest: (selector) =>
      selector === ".kp-board-scroll" ? scrollerBox : null,
  };
}

test("a capped scatter tooltip allows pointer interaction for scrolling", () => {
  const css = loadClient([], board()).internals.cockpitCss;
  const block = cssRuleBlock(css, ".kp-cockpit .kp-scatter-tooltip");
  assert.ok(
    !/pointer-events:\s*none/.test(block),
    "the capped tooltip no longer lets the pointer pass straight through",
  );
  assert.ok(
    /pointer-events:\s*auto/.test(block),
    "the tooltip itself receives wheel and scrollbar input",
  );

  const shortScroller = layoutBox(892, 120, 376, 180);
  const panel = interactivePanel({ state: longTitleScatterBoard() });
  const tree = hoverScatterTooltip(panel, {
    dot: layoutBox(1050, 126, 10, 10),
    scroller: shortScroller,
  });
  const tip = tooltipOf(tree);
  assert.ok(tip, "hovering a dot shows its tooltip");
  assert.equal(tip.props.style.overflowY, "auto", "the capped tooltip scrolls");
  assert.ok(
    Number.isFinite(tip.props.style.maxHeight),
    "the tooltip stays capped to a short viewport",
  );
  assert.equal(tip.props.tabIndex, 0, "the tooltip can take keyboard focus");
  for (const handler of ["onMouseEnter", "onMouseLeave", "onFocus", "onBlur"]) {
    assert.equal(
      typeof tip.props[handler],
      "function",
      `the tooltip wires ${handler}`,
    );
  }
});

test("leaving a scatter dot for its tooltip keeps the capped tooltip open", () => {
  const shortScroller = layoutBox(892, 120, 376, 180);
  const panel = interactivePanel({ state: longTitleScatterBoard() });
  const tree = hoverScatterTooltip(panel, {
    dot: layoutBox(1050, 126, 10, 10),
    scroller: shortScroller,
  });
  assert.ok(tooltipOf(tree), "hovering a dot shows its tooltip");

  leaveScatterDot(tree);
  assert.equal(
    panel.timers.length,
    1,
    "leaving the dot starts a short close delay instead of closing at once",
  );
  const delay = panel.timers[0].ms;
  assert.ok(
    delay >= 100 && delay <= 1000,
    `close delay ${delay}ms is a short grace period`,
  );
  let tip = tooltipOf(panel.render());
  assert.ok(tip, "the tooltip remains visible during the grace period");
  tip.props.onMouseEnter({});
  assert.equal(
    panel.timers[0].cleared,
    true,
    "entering the tooltip cancels the close timer",
  );
  flushTimers(panel);
  assert.ok(
    tooltipOf(panel.render()),
    "the tooltip stays open while the pointer is inside it",
  );

  tip = tooltipOf(panel.render());
  tip.props.onMouseLeave({});
  const leaveTimer = panel.timers.at(-1);
  assert.ok(leaveTimer && !leaveTimer.cleared, "leaving the tooltip waits");
  assert.ok(
    tooltipOf(panel.render()),
    "the tooltip stays visible during the leave grace period",
  );
  flushTimers(panel);
  assert.equal(
    tooltipOf(panel.render()),
    undefined,
    "the tooltip closes once the pointer stays outside",
  );
});

test("focusing a scatter tooltip cancels the pending close from its dot", () => {
  const shortScroller = layoutBox(892, 120, 376, 180);
  const panel = interactivePanel({ state: longTitleScatterBoard() });
  const tree = hoverScatterTooltip(panel, {
    dot: layoutBox(1050, 126, 10, 10),
    scroller: shortScroller,
  });
  leaveScatterDot(tree);
  const tip = tooltipOf(panel.render());
  assert.ok(tip, "the tooltip is still open during the close delay");
  tip.props.onFocus({});
  assert.equal(
    panel.timers[0].cleared,
    true,
    "moving keyboard focus into the tooltip cancels the dot's close timer",
  );
  flushTimers(panel);
  assert.ok(
    tooltipOf(panel.render()),
    "the focused tooltip remains open for keyboard scrolling",
  );
});

test("scrolling the board cancels a pending scatter tooltip close timer", () => {
  const shortScroller = layoutBox(892, 120, 376, 180);
  const panel = interactivePanel({ state: longTitleScatterBoard() });
  const tree = hoverScatterTooltip(panel, {
    dot: layoutBox(1050, 126, 10, 10),
    scroller: shortScroller,
  });
  leaveScatterDot(tree);
  assert.equal(panel.timers.length, 1, "the dot's close delay is pending");
  const scroller = nodeWithClass(panel.render(), "kp-board-scroll");
  scroller.props.onScroll();
  assert.equal(
    panel.timers[0].cleared,
    true,
    "scrolling the board cancels the pending timer",
  );
  assert.equal(
    tooltipOf(panel.render()),
    undefined,
    "scrolling closes the tooltip immediately",
  );
});

test("unmounting the board clears a pending scatter tooltip timer", () => {
  const shortScroller = layoutBox(892, 120, 376, 180);
  const panel = interactivePanel({ state: longTitleScatterBoard() });
  const tree = hoverScatterTooltip(panel, {
    dot: layoutBox(1050, 126, 10, 10),
    scroller: shortScroller,
  });
  leaveScatterDot(tree);
  const timer = panel.timers.at(-1);
  assert.ok(
    timer && !timer.cleared,
    "the close timer is pending before unmount",
  );
  const dispose = panel.flushEffects();
  dispose();
  assert.equal(
    timer.cleared,
    true,
    "unmount cleanup clears the pending close timer",
  );
});

test("Enter and Space on a scatter dot open its card instead of its tooltip", () => {
  for (const key of ["Enter", " "]) {
    for (const index of [0, 1]) {
      const panel = interactivePanel({ state: scatterBoard() });
      let tree = panel.render();
      const dots = scatterDots(tree);
      assert.equal(dots.length, 2, "the regression needs two dots");
      const cardId = dots[index].props["data-card-id"];

      let active = null;
      const dotTarget = scatterDotTarget();
      const tipTarget = {
        focus() {
          active = tipTarget;
          tooltipOf(panel.render()).props.onFocus({ currentTarget: tipTarget });
        },
      };
      dotTarget.focus = () => {
        active = dotTarget;
        scatterDots(panel.render())[index].props.onFocus({
          currentTarget: dotTarget,
        });
      };

      dotTarget.focus();
      tree = panel.render();
      let tip = tooltipOf(tree);
      assert.ok(tip, `${key}: focusing the dot shows a tooltip`);
      assert.ok(
        textOf(tip).includes(
          index === 0 ? "claim transition 1" : "review transition 2",
        ),
        `${key}: the focused dot's tooltip is open`,
      );
      tip.props.ref.current = tipTarget;

      let prevented = false;
      scatterDots(tree)[index].props.onKeyDown({
        key,
        currentTarget: dotTarget,
        preventDefault: () => {
          prevented = true;
        },
      });
      assert.equal(prevented, true, `${key} keeps its default browser action`);
      assert.equal(
        active,
        dotTarget,
        `${key} leaves focus on the dot instead of moving it into the tip`,
      );
      tree = panel.render();
      assert.equal(
        tooltipOf(tree),
        undefined,
        `${key}: opening the card closes the tooltip`,
      );
      assert.deepEqual(
        expandedScatterCards(tree),
        [cardId],
        `${key}: only the focused dot's card opens`,
      );
      assert.ok(
        nodeWithClass(tree, "kp-card-detail") !== undefined,
        `${key}: the card detail actually starts loading`,
      );
    }
  }
});

test("ArrowDown on a scatter dot focuses that dot's own tooltip", () => {
  const panel = interactivePanel({ state: scatterBoard() });
  let tree = panel.render();
  const dots = scatterDots(tree);
  assert.equal(
    dots.length,
    2,
    "the regression needs two dots so a Tab would reach the wrong tip",
  );

  let active = null;
  const dotTarget = scatterDotTarget();
  const tipTarget = {
    focus() {
      active = tipTarget;
      tooltipOf(panel.render()).props.onFocus({ currentTarget: tipTarget });
    },
  };
  dotTarget.focus = () => {
    active = dotTarget;
    scatterDots(panel.render())[0].props.onFocus({
      currentTarget: dotTarget,
    });
  };

  dotTarget.focus();
  tree = panel.render();
  let tip = tooltipOf(tree);
  assert.ok(tip, "focusing the first dot shows a tooltip");
  assert.ok(
    textOf(tip).includes("claim transition 1"),
    "the first dot's tooltip is open",
  );
  tip.props.ref.current = tipTarget;

  let prevented = false;
  scatterDots(tree)[0].props.onKeyDown({
    key: "ArrowDown",
    currentTarget: dotTarget,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true, "ArrowDown keeps its default browser action");
  tree = panel.render();
  tip = tooltipOf(tree);
  assert.ok(tip, "the tooltip stays open");
  assert.ok(
    textOf(tip).includes("claim transition 1"),
    "the tooltip still belongs to the first dot",
  );
  assert.ok(
    !textOf(tip).includes("review transition 2"),
    "the second dot must not replace the first dot's tooltip",
  );
  assert.deepEqual(
    expandedScatterCards(tree),
    [],
    "ArrowDown does not open a card",
  );
  panel.flushEffects();
  assert.equal(active, tipTarget, "focus moves from the dot into its tooltip");
});

test("hovering another scatter dot does not replace a keyboard-focused tooltip", () => {
  const panel = interactivePanel({ state: scatterBoard() });
  let tree = panel.render();
  let active = null;
  const dotTarget = scatterDotTarget();
  const tipTarget = {
    focus() {
      active = tipTarget;
      tooltipOf(panel.render()).props.onFocus({ currentTarget: tipTarget });
    },
  };
  dotTarget.focus = () => {
    active = dotTarget;
    scatterDots(panel.render())[0].props.onFocus({ currentTarget: dotTarget });
  };

  dotTarget.focus();
  tree = panel.render();
  const firstTip = tooltipOf(tree);
  assert.ok(firstTip, "the first dot's tooltip is open");
  firstTip.props.ref.current = tipTarget;
  scatterDots(tree)[0].props.onKeyDown({
    key: "ArrowDown",
    currentTarget: dotTarget,
    preventDefault() {},
  });
  panel.render();
  panel.flushEffects();
  assert.equal(active, tipTarget, "keyboard focus is inside the tooltip");

  tree = panel.render();
  const dots = scatterDots(tree);
  dots[1].props.onMouseEnter({ currentTarget: scatterDotTarget() });
  tree = panel.render();
  const kept = tooltipOf(tree);
  assert.ok(kept, "the keyboard-focused tooltip stays open");
  assert.ok(
    textOf(kept).includes("claim transition 1"),
    "hovering the second dot keeps the first dot's tooltip content",
  );
  assert.ok(
    !textOf(kept).includes("review transition 2"),
    "the hovered second dot must not replace the tip being read",
  );

  let prevented = false;
  kept.props.onKeyDown({
    key: "Escape",
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation() {},
  });
  assert.equal(prevented, true, "Escape is still handled by the tooltip");
  assert.equal(
    active,
    dotTarget,
    "Escape returns focus to the dot matching the tooltip that was read",
  );
  tree = panel.render();
  assert.equal(
    tooltipOf(tree),
    undefined,
    "Escape closes the tooltip it was showing",
  );
});

test("Escape in a scatter tooltip closes it and returns focus to its dot", () => {
  const panel = interactivePanel({ state: scatterBoard() });
  let tree = panel.render();
  assert.equal(scatterDots(tree).length, 2, "two dots are rendered");

  let active = null;
  const dotTarget = scatterDotTarget();
  const tipTarget = {
    focus() {
      active = tipTarget;
      tooltipOf(panel.render()).props.onFocus({ currentTarget: tipTarget });
    },
  };
  dotTarget.focus = () => {
    active = dotTarget;
    scatterDots(panel.render())[0].props.onFocus({ currentTarget: dotTarget });
  };

  dotTarget.focus();
  tree = panel.render();
  const tip = tooltipOf(tree);
  assert.ok(tip, "the first dot's tooltip is open");
  tip.props.ref.current = tipTarget;
  scatterDots(tree)[0].props.onKeyDown({
    key: "ArrowDown",
    currentTarget: dotTarget,
    preventDefault() {},
  });
  panel.render();
  panel.flushEffects();
  assert.equal(active, tipTarget, "focus is inside the tooltip");

  let prevented = false;
  const opened = tooltipOf(panel.render());
  opened.props.onKeyDown({
    key: "Escape",
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation() {},
  });
  assert.equal(prevented, true, "Escape is handled by the tooltip");
  assert.equal(
    active,
    dotTarget,
    "focus returns to the dot that opened the tooltip",
  );
  tree = panel.render();
  assert.equal(
    tooltipOf(tree),
    undefined,
    "returning focus must not reopen the tooltip it just closed",
  );
});

test("a focused scatter tooltip ignores pointer leave until its keyboard focus leaves", () => {
  const panel = interactivePanel({ state: scatterBoard() });
  let tree = panel.render();
  let active = null;
  const dotTarget = scatterDotTarget();
  const tipTarget = {
    focus() {
      active = tipTarget;
      tooltipOf(panel.render()).props.onFocus({ currentTarget: tipTarget });
    },
  };
  dotTarget.focus = () => {
    active = dotTarget;
    scatterDots(panel.render())[0].props.onFocus({ currentTarget: dotTarget });
  };

  dotTarget.focus();
  tree = panel.render();
  const tip = tooltipOf(tree);
  assert.ok(tip, "the first dot's tooltip is open");
  tip.props.ref.current = tipTarget;
  scatterDots(tree)[0].props.onKeyDown({
    key: "ArrowDown",
    currentTarget: dotTarget,
    preventDefault() {},
  });
  panel.render();
  panel.flushEffects();
  assert.equal(active, tipTarget, "keyboard focus is inside the tooltip");

  const beforeLeave = panel.timers.length;
  let opened = tooltipOf(panel.render());
  opened.props.onMouseLeave({});
  assert.equal(
    panel.timers.length,
    beforeLeave,
    "pointer leave alone must not schedule a close while focus is inside",
  );
  flushTimers(panel);
  opened = tooltipOf(panel.render());
  assert.ok(opened, "the focused tooltip still stays open");

  opened.props.onBlur({});
  assert.equal(
    panel.timers.length,
    beforeLeave + 1,
    "leaving the last focus starts the close delay",
  );
  assert.ok(
    tooltipOf(panel.render()),
    "the tooltip remains visible during the close delay",
  );
  flushTimers(panel);
  assert.equal(
    tooltipOf(panel.render()),
    undefined,
    "the tooltip closes once both pointer and focus are outside",
  );
});

test("Full board launch feedback renders in the fixed console outside the scroll region", () => {
  const state = liveBoard();
  const errorTree = renderPanel({
    state,
    fullBoard: { status: "error", error: "popup blocked" },
  });
  const errorConsole = nodeWithClass(errorTree, "kp-console");
  const errorScroll = nodeWithClass(errorTree, "kp-board-scroll");
  assert.ok(
    textOf(errorConsole).includes(
      "Could not start the full board: popup blocked",
    ),
    "the launch error sits with the Full board button",
  );
  assert.ok(
    !textOf(errorScroll).includes("Could not start the full board"),
    "the launch error is not left inside the scrolling area",
  );

  const url = "http://127.0.0.1:7321/?token=abc";
  const readyTree = renderPanel({
    state,
    fullBoard: { status: "ready", url, mode: "local" },
  });
  const readyConsole = nodeWithClass(readyTree, "kp-console");
  const readyScroll = nodeWithClass(readyTree, "kp-board-scroll");
  assert.ok(
    elementNodes(readyConsole).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "the blocked-tab fallback link sits in the fixed console",
  );
  assert.ok(
    !elementNodes(readyScroll).some(
      (node) => node.type === "a" && node.props?.href === url,
    ),
    "the fallback link is not left inside the scrolling area",
  );
  assert.ok(
    elementNodes(readyConsole).some(
      (node) => node.type === "button" && textOf(node) === "Full board ↗",
    ),
    "the trigger and its feedback share the same fixed region",
  );
});

test("runtime agents draw separate runs over the scatter with a toggle", () => {
  const state = board();
  state.last24h = pulse24h([transition(1, 1, "done", "review", "done")]);
  const now = Date.now();
  state.runtimeSeries = {
    intervalMs: 30_000,
    segments: [
      [
        { ts: new Date(now - 3_600_000).toISOString(), running: 1 },
        { ts: new Date(now - 3_570_000).toISOString(), running: 3 },
      ],
      [{ ts: new Date(now - 1_800_000).toISOString(), running: 2 }],
    ],
  };
  const panel = interactivePanel({ state });
  let tree = panel.render();
  const runtimeOf = (root) =>
    elementNodes(root).find(
      (node) => node.props?.className === "kp-scatter-runtime",
    );
  let runtime = runtimeOf(tree);
  assert.ok(runtime, "the runtime line group renders over the starfield");
  assert.equal(controls(tree, "runtime").length, 1);
  const lines = elementNodes(runtime).filter(
    (node) => node.props?.className === "kp-scatter-runtime-line",
  );
  assert.equal(lines.length, 1, "a multi-point run draws one line path");
  assert.ok(lines.every((line) => String(line.props.d).startsWith("M ")));
  const ticks = elementNodes(runtime)
    .filter((node) => node.props?.className === "kp-scatter-runtime-tick")
    .map(textOf);
  assert.deepEqual(ticks, ["3", "0"]);
  assert.equal(
    elementNodes(runtime).filter(
      (node) => node.props?.className === "kp-scatter-runtime-dot",
    ).length,
    1,
    "a lone sample is shown as a dot, not a fabricated line",
  );

  controls(tree, "runtime")[0].props.onClick();
  tree = panel.render();
  runtime = runtimeOf(tree);
  assert.equal(runtime.props.style?.display, "none");
  assert.equal(controls(tree, "runtime")[0].props["aria-pressed"], "false");
  assert.ok(controls(tree, "runtime")[0].props.className.includes("kp-off"));

  controls(tree, "runtime")[0].props.onClick();
  tree = panel.render();
  assert.equal(runtimeOf(tree).props.style?.display, undefined);
  assert.equal(controls(tree, "runtime")[0].props["aria-pressed"], "true");
});

test("runtime samples keep the chart alive when there are no transitions", () => {
  const state = board();
  state.last24h = pulse24h([]);
  state.runtimeSeries = {
    intervalMs: 30_000,
    segments: [
      [
        { ts: new Date(Date.now() - 120_000).toISOString(), running: 0 },
        { ts: new Date(Date.now() - 90_000).toISOString(), running: 2 },
      ],
    ],
  };
  const tree = renderPanel({ state });
  const text = JSON.stringify(tree);
  assert.ok(text.includes("kp-scatter-runtime"));
  assert.ok(
    !text.includes("No state transitions recorded in the selected period"),
  );
  assert.equal(controls(tree, "runtime").length, 1);
});

test("a zero runtime series reports a real peak of 0 and is not a missing-telemetry state", () => {
  const state = board();
  const now = Date.now();
  state.last24h = pulse24h([]);
  state.runtimeSeries = {
    intervalMs: 30_000,
    segments: [
      [
        { ts: new Date(now - 120_000).toISOString(), running: 0 },
        { ts: new Date(now - 90_000).toISOString(), running: 0 },
      ],
    ],
  };
  const tree = renderPanel({ state });
  const text = JSON.stringify(tree);
  assert.ok(!text.includes("No runtime telemetry in this range"));
  const runtime = elementNodes(tree).find(
    (node) => node.props?.className === "kp-scatter-runtime",
  );
  assert.ok(runtime, "a real zero still draws the runtime series");
  const title = elementNodes(runtime).find((node) => node.type === "title");
  assert.equal(textOf(title), "Running agents · peak 0");
  assert.ok(!textOf(runtime).includes("peak 1"));
  const ticks = elementNodes(runtime)
    .filter((node) => node.props?.className === "kp-scatter-runtime-tick")
    .map(textOf);
  // 1 is the drawing divisor only; the reported peak above stays 0.
  assert.deepEqual(ticks, ["1", "0"]);
});

test("the scatter says when the selected range has no runtime telemetry", () => {
  const state = board();
  state.last24h = pulse24h([transition(1, 1, "done", "review", "done")]);
  const tree = renderPanel({ state });
  const text = JSON.stringify(tree);
  assert.ok(text.includes("No runtime telemetry in this range"));
  assert.equal(
    elementNodes(tree).filter(
      (node) => node.props?.className === "kp-scatter-runtime",
    ).length,
    0,
    "no fabricated zero line replaces the missing telemetry",
  );
  assert.equal(controls(tree, "runtime").length, 0);
});

test("a historical range ends its axis with the real end time, not Now", () => {
  const state = board();
  const end = new Date("2026-06-01T12:34:00.000Z");
  const start = new Date(end.getTime() - 2 * 3_600_000);
  state.last24h = pulse24h([], {
    from: start.toISOString(),
    to: end.toISOString(),
  });
  state.runtimeSeries = {
    intervalMs: 30_000,
    segments: [
      [{ ts: new Date(end.getTime() - 60_000).toISOString(), running: 1 }],
    ],
  };
  const tree = renderPanel({ state });
  const ticks = elementNodes(tree)
    .filter((node) => node.props?.className === "kp-scatter-tick")
    .map(textOf);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(end);
  const pick = (type) => parts.find((part) => part.type === type)?.value;
  const expectedEnd = `${pick("hour")}:${pick("minute")}`;
  assert.equal(ticks[ticks.length - 1], expectedEnd);
  assert.notEqual(ticks[ticks.length - 1], "Now");
});

test("reopening the panel renders the last board and cockpit before the refresh lands", async () => {
  const live = {
    doing: 1,
    review: 0,
    todo: 1,
    activeAgents: 2,
    mainAgents: 2,
    subagents: 0,
    orchestratingAgents: 0,
    idleAgents: 0,
    source: "runtime",
    models: [],
  };
  const first = boardOf({
    todo: [card(1, "Cached card", "kanbanplus")],
  });
  first.live = live;
  first.last24h = pulse24h([]);
  const second = boardOf({
    todo: [card(2, "Fresh card", "kanbanplus")],
  });

  let boardCalls = 0;
  const gate = deferred();
  const fetchMock = async (url) => {
    const target = String(url);
    if (target.includes("/api/ukb/cockpit")) {
      return {
        ok: true,
        text: async () => JSON.stringify(cockpitFrame(null, live)),
      };
    }
    boardCalls += 1;
    if (boardCalls === 1) {
      return { ok: true, text: async () => JSON.stringify(first) };
    }
    await gate.promise;
    return { ok: true, text: async () => JSON.stringify(second) };
  };

  // An empty slot array lets the component's useState initializers run, as
  // they do on a real mount. Clearing it again later simulates the sidebar
  // tab unmounting and reopening inside the same loaded client module.
  const slots = [];
  const registered = loadClient(slots, first, { fetch: fetchMock });
  const panel = registered.get(
    "sidebar.right.pane.tab:@wayblink/kanbanplus-dsh/board",
  );
  let tree = registered.render(panel, {});
  let dispose = registered.flushEffects();
  await flushPromises(10);
  tree = registered.render(panel, {});
  assert.ok(textOf(tree).includes("Cached card"));
  assert.ok(textOf(tree).includes("Runtime live"));
  assert.equal(boardCalls, 1);
  dispose();

  slots.length = 0;
  tree = registered.render(panel, {});
  const reopened = textOf(tree);
  assert.ok(
    reopened.includes("Cached card"),
    "the previous board is on screen immediately after reopening",
  );
  assert.ok(
    !reopened.includes("Reading the board…"),
    "a warm reopen does not show the loading placeholder",
  );
  assert.ok(
    reopened.includes("Runtime live"),
    "the previous cockpit frame is kept for the same scope",
  );
  assert.equal(
    boardCalls,
    1,
    "rendering the cached frame does not itself wait on a fetch",
  );

  dispose = registered.flushEffects();
  assert.ok(boardCalls > 1, "reopening still starts a background refresh");
  gate.resolve();
  await flushPromises(10);
  tree = registered.render(panel, {});
  assert.ok(
    textOf(tree).includes("Fresh card"),
    "the refreshed board replaces the cached one when it lands",
  );
  dispose();
});
