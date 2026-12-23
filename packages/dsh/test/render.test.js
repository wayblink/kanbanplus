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

test("the sidebar shows a compact rolling 24h achievement summary", () => {
  const state = board();
  state.live = {
    doing: 3,
    review: 2,
    todo: 5,
    activeAgents: 3,
    models: [
      { family: "deepseek", label: "DeepSeek", agents: 2, cards: 2 },
      { family: "gemini", label: "Gemini", agents: 1, cards: 1 },
    ],
  };
  state.last24h = {
    done: 28,
    net: 16,
    activeCards: 41,
    actors: { humans: 1, agents: 12 },
  };
  const text = JSON.stringify(renderPanel({ state }));
  for (const expected of [
    "LIVE AGENTS",
    "DeepSeek 2",
    "Gemini 1",
    "24h ✓",
    "28",
    "+16",
    "41",
    "13",
  ]) {
    assert.ok(text.includes(expected), `missing 24h summary value ${expected}`);
  }
});

/** Load the browser module once and return the components it registered. */
function loadClient(hookValues, state) {
  const registered = new Map();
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
    sidebarRight: { openTab: () => {} },
  };

  let hookIndex = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    // Hooks read the caller's array by position, and the setter writes it
    // back, so a test can click a control and render again to see the state
    // change. `render` resets the cursor: the panel is re-called per click.
    useState: () => {
      const index = hookIndex;
      hookIndex += 1;
      return [
        hookValues[index],
        (next) => {
          hookValues[index] =
            typeof next === "function" ? next(hookValues[index]) : next;
        },
      ];
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          const module = factory((name) => {
            if (name === "react") return React;
            throw new Error(`unexpected require ${name}`);
          });
          module.apply(context);
        },
      },
    },
    document: { baseURI: "http://example/" },
    fetch: async () => ({ ok: true, text: async () => JSON.stringify(state) }),
    setInterval: () => 0,
    clearInterval: () => {},
    location: { origin: "http://example", href: "http://example/" },
    localStorage: { getItem: () => null, setItem: () => {} },
    URL,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });
  // Re-calling the panel resets the hook cursor: one rendered pass per call.
  registered.render = (component, props) => {
    hookIndex = 0;
    return component(props);
  };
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
 * query, the project choice, the scope, density, the expanded card id, the card
 * details, the collapsed sections, the column pages, the columns shown in full
 * and the full-board launch state.
 */
function panelStateSlots({
  state = board(),
  query = "",
  projectChoice = undefined,
  scope = "all",
  expandedId = null,
  details = {},
  pages = {},
  expandedStates = new Set(),
  fullBoard = { status: "idle" },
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
    scope,
    false,
    expandedId,
    details,
    new Set(),
    pages,
    expandedStates,
    fullBoard,
  ];
}

function renderPanel(options = {}) {
  const { state = board(), props = {} } = options;
  const registered = loadClient(panelStateSlots(options), state);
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
  const registered = loadClient(panelStateSlots(options), state);
  const panel = registered.get(
    "sidebar.right.pane.tab:@wayblink/kanbanplus-dsh/board",
  );
  assert.equal(typeof panel, "function", "panel body must be registered");
  return {
    render: () => registered.render(panel, props),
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
    "Refresh",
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

test("the panel header offers the full board", () => {
  const text = JSON.stringify(renderPanel());
  assert.ok(
    text.includes("Full board ↗"),
    "the header carries the button that starts `ukb web`",
  );
});

test("a failed full-board launch is reported, not swallowed", () => {
  const text = JSON.stringify(
    renderPanel({
      fullBoard: { status: "error", error: "ukb CLI not found" },
    }),
  );
  assert.ok(text.includes("Could not start the full board: ukb CLI not found"));
});

test("a blocked tab leaves the URL behind as a real link", () => {
  const text = JSON.stringify(
    renderPanel({
      fullBoard: {
        status: "ready",
        url: "http://127.0.0.1:7000/?token=t",
        mode: "local",
      },
    }),
  );
  assert.ok(text.includes("Open the full board ↗"));
  assert.ok(text.includes("http://127.0.0.1:7000/?token=t"));
});

test("a host without the session hook still renders", () => {
  const text = JSON.stringify(renderPanel({ props: {} }));
  assert.ok(text.includes("Ukanban card"));
  assert.ok(text.includes("Iceberg card"));
});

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
