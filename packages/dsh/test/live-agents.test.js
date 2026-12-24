import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import test from "node:test";

import {
  DSH_RUNTIME_SOURCE,
  LIVE_AGENTS_INTERVAL_MS,
  agentSample,
  collectLiveAgents,
  collectRuntimeAgentSamples,
  createDshRuntimeReporter,
  createRuntimeWriterId,
  modelArgsFor,
  runtimeAgentsSnapshot,
  toRuntimeAgentSample,
} from "../src/live-agents.js";
import {
  runtimeSnapshotPath,
  writeRuntimeAgentSnapshot as writeLocalRuntimeAgentSnapshot,
} from "../src/runtime-snapshot.js";
import {
  RUNTIME_AGENTS_TTL_MS,
  readRuntimeAgentsSnapshot,
  runtimeSnapshotPath as sharedRuntimeSnapshotPath,
  writeRuntimeAgentSnapshot as writeSharedRuntimeAgentSnapshot,
} from "../../telemetry/src/index.ts";

// index.js imports the Host's tools package for `defineTool`; the wiring test
// below only needs `apply()` to run, so a tiny stub is enough.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@deepseek-ai/dsh-tools") {
      return {
        url: `data:text/javascript,${encodeURIComponent("export function defineTool(value) { return value; }")}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { apply } = await import("../index.js");

const T0 = new Date("2026-12-23T08:00:00.000Z");

function runtimeSnapshot(writerId, source, agents, updatedAt = T0) {
  return {
    schemaVersion: 1,
    source,
    writerId,
    updatedAt: updatedAt.toISOString(),
    agents,
  };
}

function runtimeAgent(agentId, overrides = {}) {
  return {
    agentId,
    model: "openai/gpt-5",
    cwd: "/work/other",
    kind: "main",
    status: "running",
    updatedAt: T0.toISOString(),
    ...overrides,
  };
}

/** A fake DSH agent: only the fields the host actually exposes. */
function fakeAgent(overrides = {}) {
  return {
    id: "a1",
    status: "running",
    session: { header: { cwd: "/work/project", origin: undefined } },
    model: { current: () => ({ provider: "deepseek", model: "v4" }) },
    options: {},
    ...overrides,
  };
}

test("agentSample formats provider/model from model.current()", () => {
  assert.deepEqual(agentSample(fakeAgent()), {
    id: "a1",
    model: "deepseek/v4",
    cwd: "/work/project",
    parentId: null,
    kind: "main",
    status: "running",
  });
});

test("agentSample does not double the slash when provider already ends with one", () => {
  const sample = agentSample(
    fakeAgent({
      model: { current: () => ({ provider: "openrouter/", model: "x/y" }) },
    }),
  );
  assert.equal(sample.model, "openrouter/x/y");
});

test("agentSample falls back to options.model, then null, and stays defensive", () => {
  const withoutCurrent = fakeAgent({
    model: { current: () => undefined },
    options: { model: "  gpt-5  " },
  });
  assert.equal(agentSample(withoutCurrent).model, "gpt-5");

  // options.model may itself be an object (provider + model) in some host
  // versions: non-string means no usable fallback, not a crash.
  const objectOptions = fakeAgent({
    model: undefined,
    options: { model: { provider: "x", model: "y" } },
  });
  assert.equal(agentSample(objectOptions).model, null);

  // Partial / malformed agents never throw.
  assert.deepEqual(agentSample(null), {
    id: "",
    model: null,
    cwd: null,
    parentId: null,
    kind: "main",
    status: "idle",
  });
  assert.deepEqual(agentSample({}), {
    id: "",
    model: null,
    cwd: null,
    parentId: null,
    kind: "main",
    status: "idle",
  });
  const throwing = fakeAgent({
    model: {
      current: () => {
        throw new Error("provider not ready");
      },
    },
    options: { model: "claude-opus" },
  });
  assert.equal(agentSample(throwing).model, "claude-opus");
});

test("agentSample captures a non-empty parentSession and defaults to null", () => {
  const child = agentSample({
    id: "child",
    session: { header: { origin: "subagent", parentSession: "parent-42" } },
  });
  assert.equal(child.parentId, "parent-42");

  for (const agent of [
    {},
    { session: {} },
    { session: { header: {} } },
    { session: { header: { parentSession: "" } } },
    { session: { header: { parentSession: null } } },
    { session: { header: { parentSession: 42 } } },
  ]) {
    assert.equal(agentSample(agent).parentId, null);
  }
});

test("agentSample reads id from the session header and marks subagents", () => {
  const sample = agentSample({
    status: "running",
    session: { header: { id: "s-42", cwd: "/tmp/x", origin: "subagent" } },
    options: { model: "gemini-3-pro" },
  });
  assert.equal(sample.id, "s-42");
  assert.equal(sample.kind, "subagent");
  assert.equal(sample.cwd, "/tmp/x");
  assert.equal(sample.model, "gemini-3-pro");
  assert.equal(sample.status, "running");

  // origin "side" / "rewind" are still main sessions, and an unknown status is
  // idle, never running.
  const side = agentSample(
    fakeAgent({
      status: "waiting",
      session: { header: { cwd: null, origin: "side" } },
    }),
  );
  assert.equal(side.kind, "main");
  assert.equal(side.status, "idle");
  assert.equal(side.cwd, null);
});

test("collectLiveAgents keeps every live main + subagent, idle or running", () => {
  const agents = [
    fakeAgent({ id: "b-main", status: "idle" }),
    fakeAgent({
      id: "c-sub",
      status: "running",
      session: {
        header: { cwd: "/w", origin: "subagent", parentSession: "a-main" },
      },
    }),
    fakeAgent({ id: "a-main", status: "running" }),
    fakeAgent({
      id: "b-main-2",
      status: "running",
      model: { current: () => ({ provider: "openai", model: "gpt-5" }) },
      session: { header: { parentSession: "a-main" } },
    }),
  ];
  const samples = collectLiveAgents(agents);
  // Deterministic order by id regardless of the list() order.
  assert.deepEqual(
    samples.map((sample) => [sample.id, sample.kind]),
    [
      ["a-main", "main"],
      ["b-main", "main"],
      ["b-main-2", "main"],
      ["c-sub", "subagent"],
    ],
  );
  assert.deepEqual(
    samples.map((sample) => [sample.id, sample.parentId]),
    [
      ["a-main", null],
      ["b-main", null],
      ["b-main-2", "a-main"],
      ["c-sub", "a-main"],
    ],
  );
  assert.deepEqual(
    samples.map((sample) => [sample.id, sample.status]),
    [
      ["a-main", "running"],
      ["b-main", "idle"],
      ["b-main-2", "running"],
      ["c-sub", "running"],
    ],
  );
  assert.deepEqual(collectLiveAgents(null), []);
  assert.deepEqual(collectLiveAgents([]), []);
});

test("toRuntimeAgentSample maps a DSH sample to the neutral runtime record", () => {
  const sample = agentSample(
    fakeAgent({
      id: "sub-1",
      status: "running",
      session: {
        header: {
          cwd: "/work/project",
          origin: "subagent",
          parentSession: "main-1",
        },
      },
      model: { current: () => ({ provider: "deepseek", model: "v4" }) },
    }),
  );
  assert.deepEqual(toRuntimeAgentSample(sample, T0.toISOString()), {
    agentId: "sub-1",
    model: "deepseek/v4",
    cwd: "/work/project",
    kind: "subagent",
    status: "running",
    updatedAt: T0.toISOString(),
    parentId: "main-1",
  });

  // A DSH session with no cwd still has a valid neutral record (cwd string).
  assert.deepEqual(
    toRuntimeAgentSample(
      {
        id: "m",
        parentId: null,
        model: null,
        cwd: null,
        kind: "main",
        status: "idle",
      },
      T0.toISOString(),
    ),
    {
      agentId: "m",
      model: null,
      cwd: "",
      kind: "main",
      status: "idle",
      updatedAt: T0.toISOString(),
      parentId: null,
    },
  );
});

test("collectRuntimeAgentSamples skips unidentified partial agents", () => {
  const samples = collectRuntimeAgentSamples(
    [
      fakeAgent({ id: "main-1", session: { header: { cwd: "/a" } } }),
      fakeAgent({ id: "" }),
      fakeAgent({
        id: "sub-1",
        session: {
          header: { cwd: "/a", origin: "subagent", parentSession: "main-1" },
        },
      }),
    ],
    T0.toISOString(),
  );
  assert.deepEqual(
    samples.map((sample) => [sample.agentId, sample.kind, sample.parentId]),
    [
      ["main-1", "main", null],
      ["sub-1", "subagent", "main-1"],
    ],
  );
  assert.deepEqual(collectRuntimeAgentSamples(null, T0.toISOString()), []);
});

test("runtimeAgentsSnapshot builds the versioned neutral envelope", () => {
  const snapshot = runtimeAgentsSnapshot(
    "dsh:1:instance",
    [fakeAgent({ id: "main-1", session: { header: { cwd: "/work" } } })],
    T0,
  );
  assert.deepEqual(snapshot, {
    schemaVersion: 1,
    source: "dsh",
    writerId: "dsh:1:instance",
    updatedAt: T0.toISOString(),
    agents: [
      {
        agentId: "main-1",
        model: "deepseek/v4",
        cwd: "/work",
        kind: "main",
        status: "running",
        updatedAt: T0.toISOString(),
        parentId: null,
      },
    ],
  });
  assert.equal(DSH_RUNTIME_SOURCE, "dsh");
  // The heartbeat stays well inside the shared reader's TTL so an active Host
  // never ages out between refreshes.
  assert.ok(LIVE_AGENTS_INTERVAL_MS < RUNTIME_AGENTS_TTL_MS);
});

test("createRuntimeWriterId embeds the pid and differs per instance", () => {
  const first = createRuntimeWriterId(4242);
  const second = createRuntimeWriterId(4242);
  assert.match(
    first,
    /^dsh:4242:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
  );
  assert.notEqual(first, second);
});

test("the local writer is byte-for-byte identical to the shared telemetry writer", () => {
  const localDir = mkdtempSync(join(tmpdir(), "kp-dsh-runtime-"));
  const sharedDir = mkdtempSync(join(tmpdir(), "kp-dsh-runtime-"));
  try {
    const snapshot = {
      schemaVersion: 1,
      source: "dsh",
      writerId: "dsh:900:parity",
      updatedAt: T0.toISOString(),
      agents: [
        runtimeAgent("main-1", { model: "deepseek/v4", cwd: "/work/project" }),
        runtimeAgent("sub-1", {
          kind: "subagent",
          status: "idle",
          parentId: "main-1",
          // More than the clock-skew allowance in the future: both writers
          // must normalize this to the snapshot timestamp.
          updatedAt: new Date(T0.getTime() + 120_000).toISOString(),
        }),
      ],
    };
    const localPath = writeLocalRuntimeAgentSnapshot(localDir, snapshot);
    const sharedPath = writeSharedRuntimeAgentSnapshot(sharedDir, snapshot);
    assert.equal(basename(localPath), basename(sharedPath));
    assert.equal(localPath, runtimeSnapshotPath(localDir, snapshot.writerId));
    assert.equal(
      sharedPath,
      sharedRuntimeSnapshotPath(sharedDir, snapshot.writerId),
    );
    assert.equal(
      readFileSync(localPath, "utf8"),
      readFileSync(sharedPath, "utf8"),
    );
    assert.equal(statSync(localPath).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(localDir, ".ukb", "runtime-agents")), [
      basename(localPath),
    ]);
    assert.equal(
      JSON.parse(readFileSync(localPath, "utf8")).agents[1].updatedAt,
      T0.toISOString(),
    );
  } finally {
    rmSync(localDir, { recursive: true, force: true });
    rmSync(sharedDir, { recursive: true, force: true });
  }
});

test("boundary writer ids resolve to the same contained path in both writers", () => {
  const localDir = mkdtempSync(join(tmpdir(), "kp-dsh-boundary-"));
  const sharedDir = mkdtempSync(join(tmpdir(), "kp-dsh-boundary-"));
  const writerIds = [
    "DSH:4242:MiXeD-Case",
    "dsh:1:slash/and\\backslash",
    "../../etc/passwd",
    "dsh:2:中文-😀-é",
    "..%2F..%2Fsecret",
    "dsh:3:--..--",
  ];
  try {
    for (const writerId of writerIds) {
      const localPath = runtimeSnapshotPath(localDir, writerId);
      const sharedPath = sharedRuntimeSnapshotPath(sharedDir, writerId);
      assert.equal(basename(localPath), basename(sharedPath), writerId);
      assert.equal(
        relative(localDir, localPath),
        relative(sharedDir, sharedPath),
        writerId,
      );
      // Traversal characters in the id can never escape runtime-agents/.
      assert.equal(
        relative(join(localDir, ".ukb", "runtime-agents"), localPath),
        basename(localPath),
        writerId,
      );
      const snapshot = runtimeSnapshot(writerId, "dsh", [
        runtimeAgent("main-1"),
      ]);
      const writtenLocal = writeLocalRuntimeAgentSnapshot(localDir, snapshot);
      const writtenShared = writeSharedRuntimeAgentSnapshot(
        sharedDir,
        snapshot,
      );
      assert.equal(writtenLocal, localPath, writerId);
      assert.equal(writtenShared, sharedPath, writerId);
      assert.equal(
        readFileSync(writtenLocal, "utf8"),
        readFileSync(writtenShared, "utf8"),
        writerId,
      );
    }
    assert.deepEqual(readdirSync(localDir), [".ukb"]);
    assert.deepEqual(readdirSync(sharedDir), [".ukb"]);
    assert.equal(
      readdirSync(join(localDir, ".ukb", "runtime-agents")).length,
      writerIds.length,
    );
  } finally {
    rmSync(localDir, { recursive: true, force: true });
    rmSync(sharedDir, { recursive: true, force: true });
  }
});

test("the reporter writes only its own neutral writer and never the legacy file", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    let agents = [fakeAgent({ id: "main-1" })];
    const clock = { now: T0 };
    const reporter = createDshRuntimeReporter({
      dir,
      agents: { list: () => agents },
      now: () => clock.now,
      pid: 4242,
      intervalMs: 60_000,
    });
    try {
      assert.match(reporter.writerId, /^dsh:4242:/u);
      reporter.start();

      const path = runtimeSnapshotPath(dir, reporter.writerId);
      assert.ok(statSync(path).isFile());
      assert.equal(existsSync(join(dir, ".ukb", "live-agents.json")), false);
      assert.deepEqual(readdirSync(join(dir, ".ukb")), ["runtime-agents"]);
      assert.deepEqual(readdirSync(join(dir, ".ukb", "runtime-agents")), [
        basename(path),
      ]);

      const first = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(first.schemaVersion, 1);
      assert.equal(first.source, "dsh");
      assert.equal(first.writerId, reporter.writerId);
      assert.equal(first.updatedAt, T0.toISOString());
      assert.deepEqual(
        first.agents.map((agent) => [agent.agentId, agent.status, agent.model]),
        [["main-1", "running", "deepseek/v4"]],
      );

      agents = [fakeAgent({ id: "main-1", status: "idle" })];
      clock.now = new Date(T0.getTime() + LIVE_AGENTS_INTERVAL_MS);
      reporter.report();

      const second = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(second.writerId, reporter.writerId);
      assert.equal(second.updatedAt, clock.now.toISOString());
      assert.equal(second.agents[0].status, "idle");
      assert.equal(second.agents[0].updatedAt, clock.now.toISOString());
      assert.deepEqual(readdirSync(join(dir, ".ukb", "runtime-agents")), [
        basename(path),
      ]);
      assert.equal(existsSync(join(dir, ".ukb", "live-agents.json")), false);
    } finally {
      reporter.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispose stops the heartbeat and clears only this writer", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    const scheduled = [];
    let clears = 0;
    let unrefs = 0;
    const clock = { now: T0 };
    const reporter = createDshRuntimeReporter({
      dir,
      agents: { list: () => [fakeAgent({ id: "main-1" })] },
      now: () => clock.now,
      writerId: "dsh:7:dispose-test",
      intervalMs: 1234,
      setInterval: (callback, ms) => {
        const handle = {
          callback,
          ms,
          unref: () => {
            unrefs += 1;
          },
        };
        scheduled.push(handle);
        return handle;
      },
      clearInterval: (handle) => {
        clears += 1;
        assert.equal(handle, scheduled[0]);
      },
    });
    reporter.start();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 1234);
    assert.equal(unrefs, 1);

    const path = runtimeSnapshotPath(dir, reporter.writerId);
    assert.equal(
      JSON.parse(readFileSync(path, "utf8")).updatedAt,
      T0.toISOString(),
    );

    clock.now = new Date(T0.getTime() + 2500);
    scheduled[0].callback();
    assert.equal(
      JSON.parse(readFileSync(path, "utf8")).updatedAt,
      clock.now.toISOString(),
    );
    assert.equal(JSON.parse(readFileSync(path, "utf8")).agents.length, 1);

    reporter.dispose();
    assert.equal(clears, 1);
    const cleared = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(cleared.source, "dsh");
    assert.equal(cleared.writerId, reporter.writerId);
    assert.equal(cleared.updatedAt, clock.now.toISOString());
    assert.deepEqual(cleared.agents, []);
    assert.ok(statSync(path).isFile());

    // An already-queued callback firing after disposal must not resurrect the
    // writer; disposing twice is harmless too.
    const clearedAt = clock.now.getTime();
    clock.now = new Date(T0.getTime() + 5000);
    scheduled[0].callback();
    assert.equal(
      JSON.parse(readFileSync(path, "utf8")).updatedAt,
      new Date(clearedAt).toISOString(),
    );
    reporter.dispose();
    assert.equal(clears, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("report aborts without writing when dispose re-enters during list", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    const writes = [];
    let reporter;
    reporter = createDshRuntimeReporter({
      dir,
      writerId: "dsh:11:reenter-list",
      agents: {
        list: () => {
          reporter.dispose();
          return [fakeAgent({ id: "main-1" })];
        },
      },
      write(target, snapshot) {
        writes.push(snapshot);
        return writeLocalRuntimeAgentSnapshot(target, snapshot);
      },
    });
    try {
      // The late list() result must not be written after the writer was
      // disposed inside the host callback.
      assert.equal(reporter.report(), false);
      assert.deepEqual(writes, []);
      assert.equal(
        existsSync(runtimeSnapshotPath(dir, reporter.writerId)),
        false,
      );
      // A second poll after disposal is still a no-op.
      assert.equal(reporter.report(), false);
      assert.deepEqual(writes, []);
    } finally {
      reporter.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispose during the first write leaves an empty writer snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    const writtenAgentCounts = [];
    let reporter;
    reporter = createDshRuntimeReporter({
      dir,
      writerId: "dsh:12:reenter-write",
      agents: { list: () => [fakeAgent({ id: "main-1" })] },
      write(target, snapshot) {
        writtenAgentCounts.push(snapshot.agents.length);
        if (writtenAgentCounts.length === 1) {
          // The in-flight write already owns the file, so dispose() cannot
          // clear it synchronously; report() must clear once write() returns.
          reporter.dispose();
        }
        return writeLocalRuntimeAgentSnapshot(target, snapshot);
      },
    });
    try {
      assert.equal(reporter.report(), false);
      assert.deepEqual(writtenAgentCounts, [1, 0]);
      const onDisk = JSON.parse(
        readFileSync(runtimeSnapshotPath(dir, reporter.writerId), "utf8"),
      );
      assert.equal(onDisk.writerId, reporter.writerId);
      assert.deepEqual(onDisk.agents, []);
      assert.equal(reporter.report(), false);
      assert.deepEqual(writtenAgentCounts, [1, 0]);
    } finally {
      reporter.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("index.js apply registers cleanup before starting the reporter and keeps the cockpit route", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-dsh-apply-"));
  const previousDir = process.env.UKB_DIR;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const intervals = [];
  const cleared = [];
  let unrefs = 0;
  let effectsCount = 0;
  let firstListEffectCount = null;
  const events = [];
  const disposers = [];
  const routes = new Map();
  const tools = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    agents: {
      list: () => {
        events.push("list");
        if (firstListEffectCount === null) firstListEffectCount = effectsCount;
        return [fakeAgent({ id: "main-1" })];
      },
    },
    effect(fn) {
      effectsCount += 1;
      events.push("effect");
      const dispose = fn();
      if (typeof dispose === "function") disposers.push(dispose);
      return dispose;
    },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    get() {
      return undefined;
    },
    inject(_names, callback) {
      callback({
        webServer: {
          register(route) {
            routes.set(route.path, route);
            return () => {};
          },
        },
      });
    },
  };

  process.env.UKB_DIR = dir;
  globalThis.setInterval = (callback, ms) => {
    const handle = {
      callback,
      ms,
      unref: () => {
        unrefs += 1;
      },
    };
    intervals.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    cleared.push(handle);
  };
  try {
    apply(ctx, { ukb_path: process.execPath });

    // The runtime cleanup effect must already exist when start() triggers its
    // first synchronous list: an unload or effect error during startup can
    // then never leave an orphaned timer/writer.
    assert.equal(firstListEffectCount, 1, events.join(","));
    assert.equal(events[0], "effect");
    assert.equal(intervals.length, 2);
    assert.equal(intervals[0].ms, LIVE_AGENTS_INTERVAL_MS);
    assert.equal(intervals[1].ms, 30_000);
    assert.equal(unrefs, 2);

    const snapshotDir = join(dir, ".ukb", "runtime-agents");
    const files = readdirSync(snapshotDir);
    assert.equal(files.length, 1);
    const path = join(snapshotDir, files[0]);
    const live = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(live.source, "dsh");
    assert.deepEqual(
      live.agents.map((agent) => agent.agentId),
      ["main-1"],
    );

    assert.ok(routes.has("/api/ukb/cockpit"));
    assert.ok(routes.has("/api/ukb/board"));
    assert.ok(routes.has("/api/ukb/card"));
    assert.ok(routes.has("/api/ukb/web"));
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "ukb");

    // The first registered effect owns the reporter: unloading stops its
    // interval and clears only this Host's writer.
    assert.equal(typeof disposers[0], "function");
    disposers[0]();
    assert.deepEqual(cleared, [intervals[0]]);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).agents, []);
    // The second effect owns the shared history sampler child.
    disposers[1]();
    assert.deepEqual(cleared, intervals);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    if (previousDir === undefined) delete process.env.UKB_DIR;
    else process.env.UKB_DIR = previousDir;
    for (const dispose of disposers) dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing host APIs, listing errors and write failures degrade without throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    const warnings = [];
    const logger = { warn: (message) => warnings.push(message) };
    let scheduled = 0;
    const schedule = () => {
      scheduled += 1;
      return { unref() {} };
    };

    const noApi = createDshRuntimeReporter({
      dir,
      agents: undefined,
      logger,
      setInterval: schedule,
      clearInterval: () => {},
    });
    assert.doesNotThrow(() => noApi.start());
    assert.doesNotThrow(() => noApi.report());
    assert.doesNotThrow(() => noApi.dispose());
    assert.equal(scheduled, 0);
    assert.deepEqual(readdirSync(dir), []);
    assert.deepEqual(warnings, []);

    const broken = {
      list: () => {
        throw new Error("host API changed");
      },
    };
    const brokenReporter = createDshRuntimeReporter({
      dir,
      agents: broken,
      logger,
      setInterval: schedule,
      clearInterval: () => {},
    });
    assert.doesNotThrow(() => brokenReporter.start());
    assert.equal(scheduled, 1);
    brokenReporter.report();
    brokenReporter.report();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /host API changed/u);
    assert.deepEqual(readdirSync(dir), []);
    assert.doesNotThrow(() => brokenReporter.dispose());
    assert.deepEqual(readdirSync(dir), []);

    // A failed write is contained; the next success resets the one-warning
    // latch, and a later failure is visible again.
    let fail = true;
    let writeCalls = 0;
    const flaky = createDshRuntimeReporter({
      dir,
      agents: { list: () => [fakeAgent({ id: "main-1" })] },
      writerId: "dsh:9:flaky",
      logger,
      setInterval: schedule,
      clearInterval: () => {},
      write(target, snapshot) {
        writeCalls += 1;
        if (fail) throw new Error("EACCES: permission denied");
        return writeLocalRuntimeAgentSnapshot(target, snapshot);
      },
    });
    flaky.start();
    assert.equal(warnings.length, 2);
    fail = false;
    assert.equal(flaky.report(), true);
    fail = true;
    flaky.report();
    assert.equal(warnings.length, 3);
    assert.equal(writeCalls, 3);
    const flakyPath = runtimeSnapshotPath(dir, flaky.writerId);
    assert.ok(statSync(flakyPath).isFile());
    fail = false;
    flaky.dispose();
    assert.deepEqual(JSON.parse(readFileSync(flakyPath, "utf8")).agents, []);
    assert.equal(scheduled, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DSH merges with Pi, Claude Code, Codex and another DSH writer without touching theirs", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    const now = new Date();
    const otherWriters = [
      ["pi:101:session-a", "pi", "pi-main"],
      ["claude:202:session-b", "claude-code", "claude-main"],
      ["codex:303:session-c", "codex", "codex-main"],
      ["dsh:111:other-instance", "dsh", "other-main"],
    ];
    for (const [writerId, source, agentId] of otherWriters) {
      writeSharedRuntimeAgentSnapshot(
        dir,
        runtimeSnapshot(
          writerId,
          source,
          [runtimeAgent(agentId, { updatedAt: now.toISOString() })],
          now,
        ),
      );
    }
    const otherPaths = otherWriters.map(([writerId]) =>
      sharedRuntimeSnapshotPath(dir, writerId),
    );
    const before = otherPaths.map((path) => readFileSync(path, "utf8"));

    // An older DSH deploy's legacy file is still readable and not ours to
    // rewrite or delete.
    const legacyPath = join(dir, ".ukb", "live-agents.json");
    const legacyBody = `${JSON.stringify(
      {
        updatedAt: now.toISOString(),
        agents: [
          {
            id: "legacy-dsh",
            model: "deepseek/v4",
            cwd: dir,
            kind: "main",
            status: "running",
          },
        ],
      },
      null,
      2,
    )}\n`;
    writeFileSync(legacyPath, legacyBody);

    const clock = { now };
    const reporter = createDshRuntimeReporter({
      dir,
      agents: {
        list: () => [
          fakeAgent({ id: "main-1", session: { header: { cwd: dir } } }),
          fakeAgent({
            id: "sub-1",
            status: "running",
            session: {
              header: { cwd: dir, origin: "subagent", parentSession: "main-1" },
            },
            options: { model: "gemini-3-pro" },
            model: undefined,
          }),
        ],
      },
      now: () => clock.now,
      pid: 909,
      intervalMs: 60_000,
    });
    try {
      reporter.start();
      const merged = readRuntimeAgentsSnapshot(dir, now);
      assert.equal(merged.state, "ok");
      assert.deepEqual(
        merged.agents.map((agent) => `${agent.source}:${agent.id}`).sort(),
        [
          "claude-code:claude-main",
          "codex:codex-main",
          "dsh:legacy-dsh",
          "dsh:main-1",
          "dsh:other-main",
          "dsh:sub-1",
          "pi:pi-main",
        ],
      );
      const sub = merged.agents.find(
        (agent) => agent.source === "dsh" && agent.id === "sub-1",
      );
      assert.equal(sub.parentId, "main-1");
      assert.equal(sub.kind, "subagent");
      assert.equal(sub.model, "gemini-3-pro");

      clock.now = new Date(now.getTime() + 1000);
      reporter.report();
      assert.deepEqual(
        otherPaths.map((path) => readFileSync(path, "utf8")),
        before,
      );
      assert.equal(readFileSync(legacyPath, "utf8"), legacyBody);
      const refreshed = readRuntimeAgentsSnapshot(dir, clock.now);
      assert.equal(refreshed.agents.length, 7);
      assert.equal(
        refreshed.agents.filter((agent) => agent.source === "dsh").length,
        4,
      );

      reporter.dispose();
      assert.deepEqual(
        otherPaths.map((path) => readFileSync(path, "utf8")),
        before,
      );
      assert.equal(readFileSync(legacyPath, "utf8"), legacyBody);
      const afterDispose = readRuntimeAgentsSnapshot(dir, clock.now);
      assert.equal(afterDispose.state, "ok");
      assert.deepEqual(
        afterDispose.agents
          .map((agent) => `${agent.source}:${agent.id}`)
          .sort(),
        [
          "claude-code:claude-main",
          "codex:codex-main",
          "dsh:legacy-dsh",
          "dsh:other-main",
          "pi:pi-main",
        ],
      );
    } finally {
      reporter.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("modelArgsFor attributes writes to the initiating agent's model", () => {
  const ctx = {
    agents: {
      currentInitiator: () =>
        fakeAgent({
          id: "sub-1",
          session: { header: { origin: "subagent" } },
          model: { current: () => ({ provider: "deepseek", model: "v4" }) },
        }),
    },
  };
  assert.deepEqual(modelArgsFor(ctx, ["claim", "12"]), [
    "--model",
    "deepseek/v4",
  ]);
  assert.deepEqual(modelArgsFor(ctx, ["note", "12", "--text", "hi"]), [
    "--model",
    "deepseek/v4",
  ]);
  assert.deepEqual(modelArgsFor(ctx, ["done", "12"]), [
    "--model",
    "deepseek/v4",
  ]);

  // Read commands never carry attribution.
  for (const read of [
    ["mine"],
    ["list"],
    ["board", "--json"],
    ["show", "12"],
    ["web"],
    ["help"],
  ]) {
    assert.deepEqual(modelArgsFor(ctx, read), [], read[0]);
  }

  // Not a command at all.
  assert.deepEqual(modelArgsFor(ctx, []), []);
  assert.deepEqual(modelArgsFor(ctx, ["--help"]), []);
  assert.deepEqual(modelArgsFor(ctx, ["unknown-verb"]), []);
});

test("modelArgsFor yields nothing without an initiator or a model", () => {
  const write = ["claim", "7"];
  assert.deepEqual(modelArgsFor(undefined, write), []);
  assert.deepEqual(modelArgsFor({}, write), []);
  assert.deepEqual(
    modelArgsFor({ agents: { currentInitiator: () => undefined } }, write),
    [],
  );
  assert.deepEqual(
    modelArgsFor(
      {
        agents: {
          currentInitiator: () => fakeAgent({ model: undefined, options: {} }),
        },
      },
      write,
    ),
    [],
  );
  // A throwing host accessor is a "no attribution" call, not a failed write.
  assert.deepEqual(
    modelArgsFor(
      {
        agents: {
          currentInitiator: () => {
            throw new Error("no active chain");
          },
        },
      },
      write,
    ),
    [],
  );
});

test("modelArgsFor uses options.model fallback and normalises a trailing slash", () => {
  const ctx = {
    agents: {
      currentInitiator: () =>
        fakeAgent({
          model: undefined,
          options: { model: "gemini-3-pro" },
        }),
    },
  };
  assert.deepEqual(modelArgsFor(ctx, ["edit", "3", "--title", "x"]), [
    "--model",
    "gemini-3-pro",
  ]);

  const slashed = {
    agents: {
      currentInitiator: () =>
        fakeAgent({
          model: { current: () => ({ provider: "openai/", model: "gpt-5" }) },
        }),
    },
  };
  assert.deepEqual(modelArgsFor(slashed, ["add", "--title", "x"]), [
    "--model",
    "openai/gpt-5",
  ]);
});
