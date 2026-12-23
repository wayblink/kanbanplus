import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Execute the browser module against a stub context and return what it built.
 * The factory must produce `{ inject, apply }`; the tests reach the pure
 * helpers through `internals`, because a browser bundle cannot import its
 * Node-testable siblings.
 */
function loadClient({
  fetch = async () => ({ ok: true, text: async () => "{}" }),
  localStorage,
} = {}) {
  const calls = { tabs: [], slots: [], openTab: [] };
  const context = {
    effect(fn) {
      const disposer = fn();
      return typeof disposer === "function" ? disposer : () => {};
    },
    slots: {
      inject(_owner, fn) {
        return fn();
      },
      register(options, component) {
        assert.equal(
          typeof component,
          "function",
          "slot component must be a function",
        );
        calls.slots.push(`${options.name}:${options.key ?? options.id}`);
        return () => {};
      },
    },
    sidebarRightTabs: {
      register(definition) {
        calls.tabs.push(definition);
        return () => {};
      },
    },
    sidebarRight: {
      openTab(kind) {
        calls.openTab.push(kind);
      },
    },
  };
  const React = {
    createElement: (...args) => args,
    useState: (value) => [
      typeof value === "function" ? value() : value,
      () => {},
    ],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };
  /** @type {{ inject: string[], apply: Function, internals?: object } | null} */
  let module = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          module = factory((name) => {
            if (name === "react") return React;
            throw new Error(`unexpected require ${name}`);
          });
          assert.ok(Array.isArray(module.inject));
          module.apply(context);
        },
      },
    },
    document: { baseURI: "http://example/" },
    fetch,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    console,
    ...(localStorage === undefined ? {} : { localStorage }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    readFileSync(join(here, "..", "client.js"), "utf8"),
    sandbox,
    { filename: "client.js" },
  );
  return { module, calls };
}

/**
 * This is the contract the Client loader relies on; a typo in a slot name fails
 * here instead of blanking the slot in the page.
 */
test("the client module registers the panel, the chip and the tool view", () => {
  const { calls } = loadClient();

  const [definition] = calls.tabs;
  assert.equal(definition.kind, "ukb-board");
  assert.equal(typeof definition.title, "function");
  assert.equal(definition.title(""), "KanbanPlus");
  assert.ok(Array.isArray(definition.guide) && definition.guide.length === 1);

  const keys = calls.slots.join(",");
  assert.ok(keys.includes(`sidebar.right.pane.tab:${definition.id}`));
  assert.ok(keys.includes("conversation.composer.dock"));
  assert.ok(keys.includes("tool.call.toolview:ukb"));
});

/**
 * The Full board button only has one contract with the Host: ask
 * `GET api/ukb/web`, prefer the first JSON answer, and return the URL it
 * carries. The panel opens the tab; the Host owns the process.
 */
test("startFullBoard returns the URL the Host answered with", async () => {
  const asked = [];
  const { module } = loadClient({
    fetch: async (url) => {
      asked.push(String(url));
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            url: "http://127.0.0.1:7321/?token=abc",
            mode: "local",
            reused: false,
          }),
      };
    },
  });

  const result = await module.internals.startFullBoard();
  assert.equal(result.ok, true);
  assert.equal(result.url, "http://127.0.0.1:7321/?token=abc");
  assert.equal(result.mode, "local");
  assert.ok(asked.some((url) => url.endsWith("/api/ukb/web")));
});

test("startFullBoard reports a Host failure instead of a blank tab", async () => {
  const { module } = loadClient({
    fetch: async () => ({
      ok: false,
      status: 502,
      text: async () => JSON.stringify({ error: "ukb CLI not found" }),
    }),
  });

  const result = await module.internals.startFullBoard();
  assert.equal(result.ok, false);
  assert.match(result.error, /ukb CLI not found/);
});

test("readPulseRange keeps a valid cached range", () => {
  const removed = [];
  const range = {
    from: "2026-10-01T00:00:00.000Z",
    to: "2026-10-02T00:00:00.000Z",
  };
  const { module } = loadClient({
    localStorage: {
      getItem: () => JSON.stringify(range),
      setItem: () => {},
      removeItem: (key) => removed.push(key),
    },
  });
  const cached = module.internals.readPulseRange();
  assert.equal(cached.from, range.from);
  assert.equal(cached.to, range.to);
  assert.deepEqual(removed, []);
});

test("readPulseRange ignores and clears broken, impossible or oversized cached ranges", () => {
  const badValues = [
    "{",
    "null",
    JSON.stringify({ from: 0, to: 1 }),
    JSON.stringify({ from: "0", to: "1" }),
    JSON.stringify({
      from: "2026-02-30T00:00:00.000Z",
      to: "2026-03-02T00:00:00.000Z",
    }),
    JSON.stringify({
      from: "2026-10-18T00:00:00",
      to: "2026-10-19T00:00:00",
    }),
    JSON.stringify({
      from: "2099-01-01T00:00:00.000Z",
      to: "2099-01-02T00:00:00.000Z",
    }),
    JSON.stringify({
      from: "2020-01-01T00:00:00.000Z",
      to: "2021-01-02T00:00:00.000Z",
    }),
  ];
  for (const value of badValues) {
    const removed = [];
    const { module } = loadClient({
      localStorage: {
        getItem: () => value,
        setItem: () => {},
        removeItem: (key) => removed.push(key),
      },
    });
    assert.equal(module.internals.readPulseRange(), null, value);
    assert.deepEqual(removed, ["ukb.panel.cockpit.range"], `cleared ${value}`);
  }
});

test("readPulseRange tolerates storage that throws or refuses removal", () => {
  const thrown = new Error("storage blocked");
  const unavailable = loadClient({
    localStorage: {
      getItem: () => {
        throw thrown;
      },
      setItem: () => {
        throw thrown;
      },
      removeItem: () => {
        throw thrown;
      },
    },
  });
  assert.equal(unavailable.module.internals.readPulseRange(), null);

  const unremovable = loadClient({
    localStorage: {
      getItem: () => "{",
      setItem: () => {},
      removeItem: () => {
        throw thrown;
      },
    },
  });
  assert.equal(unremovable.module.internals.readPulseRange(), null);
});

test("the shared strict ISO parser rejects loose and impossible timestamps", () => {
  const { module } = loadClient();
  const parse = module.internals.parseStrictIsoTimestamp;
  assert.equal(typeof parse, "function");
  assert.equal(
    parse("2026-10-19T20:00:00+08:00"),
    Date.UTC(2026, 9, 19, 12, 0, 0, 0),
  );
  for (const value of [
    "0",
    "1",
    "2026-02-30T00:00:00.000Z",
    "2026-10-19T12:00:00",
    "2026-10-19T25:00:00.000Z",
    "2026-10-19T12:00:00+24:00",
  ]) {
    assert.equal(parse(value), null, value);
  }
  assert.equal(
    module.internals.validatePulseRange("2026-10-02T00:00", "2026-10-01T00:00"),
    "Start must be before end.",
  );
});
