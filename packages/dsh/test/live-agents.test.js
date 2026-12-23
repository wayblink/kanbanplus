import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  agentSample,
  collectLiveAgents,
  modelArgsFor,
  writeLiveAgentsSnapshot,
} from "../src/live-agents.js";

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

test("writeLiveAgentsSnapshot writes atomically and leaves no temp files", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    const agents = [
      {
        id: "a1",
        model: "deepseek/v4",
        cwd: "/work",
        parentId: null,
        kind: "main",
        status: "running",
      },
    ];
    const now = new Date("2026-12-23T08:00:00.000Z");
    const first = writeLiveAgentsSnapshot(dir, agents, now);
    const ukbDir = join(dir, ".ukb");
    assert.equal(first, join(ukbDir, "live-agents.json"));
    assert.ok(statSync(first).isFile());
    assert.deepEqual(readdirSync(ukbDir), ["live-agents.json"]);
    const parsed = JSON.parse(readFileSync(first, "utf8"));
    assert.equal(parsed.updatedAt, "2026-12-23T08:00:00.000Z");
    assert.deepEqual(parsed.agents, agents);

    // A second write replaces the content; the temp file never survives.
    const second = writeLiveAgentsSnapshot(
      dir,
      [],
      new Date("2026-12-23T08:00:02.000Z"),
    );
    assert.equal(second, first);
    assert.deepEqual(readdirSync(ukbDir), ["live-agents.json"]);
    assert.deepEqual(JSON.parse(readFileSync(first, "utf8")), {
      updatedAt: "2026-12-23T08:00:02.000Z",
      agents: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeLiveAgentsSnapshot creates a nested board directory", () => {
  const base = mkdtempSync(join(tmpdir(), "kp-live-"));
  try {
    const dir = join(base, "not-yet", "there");
    const path = writeLiveAgentsSnapshot(dir, []);
    assert.equal(path, join(dir, ".ukb", "live-agents.json"));
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).agents, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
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
