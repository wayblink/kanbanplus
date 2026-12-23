import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RUNTIME_AGENTS_TTL_MS,
  RUNTIME_SNAPSHOT_SCHEMA_VERSION,
  readRuntimeAgentsSnapshot,
  runtimeSnapshotPath,
  writeRuntimeAgentSnapshot,
  type RuntimeAgentSnapshot,
} from "../src/index.js";

const tempDirs: string[] = [];
const T0 = new Date("2026-12-23T08:00:00.000Z");

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kp-runtime-"));
  tempDirs.push(dir);
  return dir;
}

function agent(
  agentId: string,
  overrides: Partial<RuntimeAgentSnapshot["agents"][number]> = {},
): RuntimeAgentSnapshot["agents"][number] {
  return {
    agentId,
    model: "openai/gpt-5",
    cwd: "/work/demo",
    kind: "main",
    status: "running",
    updatedAt: T0.toISOString(),
    ...overrides,
  };
}

function snapshot(
  writerId: string,
  source: string,
  agents: RuntimeAgentSnapshot["agents"],
  updatedAt = T0,
): RuntimeAgentSnapshot {
  return {
    schemaVersion: RUNTIME_SNAPSHOT_SCHEMA_VERSION,
    source,
    writerId,
    updatedAt: updatedAt.toISOString(),
    agents,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime agent snapshots", () => {
  it("keeps independent writer files and merges both writers", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("codex-session", "codex", [agent("codex-1")]),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("claude-session", "claude-code", [agent("claude-1")]),
    );

    const result = readRuntimeAgentsSnapshot(dir, T0);
    expect(result.state).toBe("ok");
    expect(result.agents.map((entry) => entry.id).sort()).toEqual([
      "claude-1",
      "codex-1",
    ]);
    const runtimeDir = join(dir, ".ukb", "runtime-agents");
    expect(readdirSync(runtimeDir).sort()).toEqual(
      [
        runtimeSnapshotPath(dir, "codex-session"),
        runtimeSnapshotPath(dir, "claude-session"),
      ]
        .map((path) => basename(path))
        .sort(),
    );
    expect(readdirSync(runtimeDir).some((name) => name.includes(".tmp-"))).toBe(
      false,
    );
  });

  it("expires only the writer whose snapshot exceeded the TTL", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("old-writer", "pi", [agent("old-agent")]),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "fresh-writer",
        "codex",
        [agent("fresh-agent")],
        new Date(T0.getTime() + 30_000),
      ),
    );

    const result = readRuntimeAgentsSnapshot(
      dir,
      new Date(T0.getTime() + 61_000),
    );
    expect(result.state).toBe("ok");
    expect(result.agents.map((entry) => entry.id)).toEqual(["fresh-agent"]);
    expect(exists(runtimeSnapshotPath(dir, "old-writer"))).toBe(false);
    expect(exists(runtimeSnapshotPath(dir, "fresh-writer"))).toBe(true);
  });

  it("keeps same agent ids from different sources but deduplicates within a source", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-a", "codex", [
        agent("main", { model: "codex/older", updatedAt: T0.toISOString() }),
      ]),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-b", "claude-code", [
        agent("main", {
          model: "claude/newer",
          updatedAt: new Date(T0.getTime() + 1_000).toISOString(),
        }),
      ]),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-c", "codex", [
        agent("main", {
          model: "codex/newer",
          updatedAt: new Date(T0.getTime() + 2_000).toISOString(),
        }),
      ]),
    );

    const result = readRuntimeAgentsSnapshot(dir, T0);
    expect(result.agents).toHaveLength(2);
    expect(result.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "main", model: "codex/newer" }),
        expect.objectContaining({ id: "main", model: "claude/newer" }),
      ]),
    );
  });

  it("deduplicates the legacy DSH file against a new DSH writer", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".ukb"), { recursive: true });
    writeFileSync(
      join(dir, ".ukb", "live-agents.json"),
      JSON.stringify({
        updatedAt: T0.toISOString(),
        agents: [
          {
            id: "main",
            model: "legacy/model",
            cwd: "/work/legacy",
            kind: "main",
            status: "idle",
          },
        ],
      }),
      "utf8",
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("dsh-new", "dsh", [
        agent("main", {
          model: "new/model",
          updatedAt: new Date(T0.getTime() + 1_000).toISOString(),
        }),
      ]),
    );

    expect(readRuntimeAgentsSnapshot(dir, T0).agents).toEqual([
      expect.objectContaining({ id: "main", model: "new/model" }),
    ]);
  });

  it("removes expired managed snapshots without growing the directory", () => {
    const dir = tempDir();
    const runtimeDir = join(dir, ".ukb", "runtime-agents");
    mkdirSync(runtimeDir, { recursive: true });
    const unknown = join(runtimeDir, "operator-notes.json");
    const unknownValid = join(runtimeDir, "operator-snapshot.json");
    const legacyName = join(runtimeDir, "legacy-writer.json");
    const corrupt = join(runtimeDir, "broken.json");
    writeFileSync(unknown, "do not delete", "utf8");
    writeFileSync(
      unknownValid,
      JSON.stringify(snapshot("operator", "pi", [agent("operator-agent")])),
      "utf8",
    );
    writeFileSync(
      legacyName,
      JSON.stringify(snapshot("legacy-writer", "pi", [agent("legacy-agent")])),
      "utf8",
    );
    writeFileSync(corrupt, "{not json", "utf8");
    const staleTmp = join(runtimeDir, ".writer.json.tmp-old");
    writeFileSync(staleTmp, "partial", "utf8");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(unknown, old, old);
    utimesSync(unknownValid, old, old);
    utimesSync(legacyName, old, old);
    utimesSync(corrupt, old, old);
    utimesSync(staleTmp, old, old);

    for (let index = 0; index < 3; index += 1) {
      const writerId = `expired-${index}`;
      writeRuntimeAgentSnapshot(
        dir,
        snapshot(writerId, "pi", [agent(`agent-${index}`)]),
      );
    }
    expect(readRuntimeAgentsSnapshot(dir).state).toBe("missing");
    expect(readdirSync(runtimeDir).sort()).toEqual(
      [
        "broken.json",
        "operator-notes.json",
        "operator-snapshot.json",
        "legacy-writer.json",
      ].sort(),
    );

    writeRuntimeAgentSnapshot(dir, snapshot("fresh", "pi", [agent("fresh")]));
    expect(readdirSync(runtimeDir)).toHaveLength(5);
  });

  it("reads legacy unsuffixed snapshots but never auto-deletes them", () => {
    const dir = tempDir();
    const runtimeDir = join(dir, ".ukb", "runtime-agents");
    const path = join(runtimeDir, "legacy-writer.json");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(
      path,
      JSON.stringify(snapshot("legacy-writer", "pi", [agent("legacy-agent")])),
      "utf8",
    );

    expect(readRuntimeAgentsSnapshot(dir, T0).agents).toEqual([
      expect.objectContaining({ id: "legacy-agent" }),
    ]);
    expect(
      readRuntimeAgentsSnapshot(dir, new Date(T0.getTime() + 61_000)).state,
    ).toBe("missing");
    expect(exists(path)).toBe(true);
  });

  it("ignores a corrupt writer without hiding a valid writer", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("valid", "codex", [agent("valid-agent")]),
    );
    const corrupt = runtimeSnapshotPath(dir, "corrupt");
    mkdirSync(join(dir, ".ukb", "runtime-agents"), { recursive: true });
    writeFileSync(corrupt, "{not json", "utf8");

    const result = readRuntimeAgentsSnapshot(dir, T0);
    expect(result.state).toBe("ok");
    expect(result.agents.map((entry) => entry.id)).toEqual(["valid-agent"]);
  });

  it("reads the legacy single-file format during migration", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".ukb"), { recursive: true });
    writeFileSync(
      join(dir, ".ukb", "live-agents.json"),
      JSON.stringify({
        updatedAt: T0.toISOString(),
        agents: [
          {
            id: "legacy-main",
            model: "deepseek/v4",
            cwd: "/work/legacy",
            kind: "main",
            status: "idle",
          },
        ],
      }),
      "utf8",
    );

    expect(readRuntimeAgentsSnapshot(dir, T0)).toEqual({
      state: "ok",
      sources: ["dsh"],
      updatedAt: T0.toISOString(),
      expiresAt: new Date(T0.getTime() + RUNTIME_AGENTS_TTL_MS).toISOString(),
      ttlMs: RUNTIME_AGENTS_TTL_MS,
      agents: [
        {
          id: "legacy-main",
          model: "deepseek/v4",
          cwd: "/work/legacy",
          project: null,
          kind: "main",
          status: "idle",
          parentId: null,
          source: "dsh",
        },
      ],
    });
  });

  it("deduplicates same-source ids by newest update with deterministic ties", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-a", "codex", [
        agent("same-id", {
          model: "older/model",
          updatedAt: T0.toISOString(),
        }),
      ]),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-b", "codex", [
        agent("same-id", {
          model: "newer/model",
          updatedAt: new Date(T0.getTime() + 1_000).toISOString(),
        }),
      ]),
    );

    const result = readRuntimeAgentsSnapshot(dir, T0);
    expect(result.state).toBe("ok");
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0]?.model).toBe("newer/model");

    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-c", "pi", [agent("tie-id", { model: "pi/model" })]),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-d", "pi", [agent("tie-id", { model: "codex/model" })]),
    );
    const tied = readRuntimeAgentsSnapshot(dir, T0);
    expect(tied.agents.filter((entry) => entry.id === "tie-id")).toEqual([
      expect.objectContaining({ model: "codex/model" }),
    ]);
  });

  it("keeps a newer agent state when another writer only has a newer snapshot", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "writer-a",
        "codex",
        [
          agent("main", {
            model: "old/state",
            status: "idle",
            updatedAt: new Date(T0.getTime() - 86_400_000).toISOString(),
          }),
        ],
        new Date(T0.getTime() + 10_000),
      ),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer-b", "codex", [
        agent("main", {
          model: "new/state",
          status: "running",
          updatedAt: new Date(T0.getTime() + 1_000).toISOString(),
        }),
      ]),
    );

    expect(
      readRuntimeAgentsSnapshot(dir, new Date(T0.getTime() + 10_000)).agents,
    ).toEqual([
      expect.objectContaining({
        id: "main",
        model: "new/state",
        status: "running",
      }),
    ]);
  });

  it("distinguishes no snapshot from a valid empty snapshot", () => {
    const dir = tempDir();
    expect(readRuntimeAgentsSnapshot(dir, T0)).toEqual({
      state: "missing",
      agents: [],
      sources: [],
      updatedAt: null,
      expiresAt: null,
      ttlMs: RUNTIME_AGENTS_TTL_MS,
    });

    writeRuntimeAgentSnapshot(dir, snapshot("empty-writer", "pi", []));
    expect(readRuntimeAgentsSnapshot(dir, T0)).toEqual({
      state: "empty",
      agents: [],
      sources: ["pi"],
      updatedAt: T0.toISOString(),
      expiresAt: new Date(T0.getTime() + RUNTIME_AGENTS_TTL_MS).toISOString(),
      ttlMs: RUNTIME_AGENTS_TTL_MS,
    });
  });

  it("reports every fresh harness source, the newest snapshot time and the read TTL", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("pi-writer", "pi", [agent("pi-1")], T0),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "codex-writer",
        "codex",
        [agent("codex-1")],
        new Date(T0.getTime() + 25_000),
      ),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "second-pi-writer",
        "pi",
        [agent("pi-2")],
        new Date(T0.getTime() + 5_000),
      ),
    );

    const result = readRuntimeAgentsSnapshot(dir, T0, 30_000);
    expect(result.state).toBe("ok");
    expect(result.sources).toEqual(["codex", "pi"]);
    expect(result.updatedAt).toBe(
      new Date(T0.getTime() + 25_000).toISOString(),
    );
    expect(result.ttlMs).toBe(30_000);
    expect(result.agents.map((entry) => entry.id)).toEqual([
      "codex-1",
      "pi-1",
      "pi-2",
    ]);
  });

  it("reports the earliest writer expiry separately from the newest update", () => {
    const dir = tempDir();
    const piAt = new Date(T0.getTime() - 59_000);
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "pi-writer",
        "pi",
        [agent("pi-1", { updatedAt: piAt.toISOString() })],
        piAt,
      ),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("codex-writer", "codex", [agent("codex-1")], T0),
    );

    const result = readRuntimeAgentsSnapshot(dir, T0);
    expect(result.state).toBe("ok");
    expect(result.sources).toEqual(["codex", "pi"]);
    // The newest writer describes "when did we last hear anything"; the
    // earliest writer says how long the merged frame can stay live.
    expect(result.updatedAt).toBe(T0.toISOString());
    expect(result.expiresAt).toBe(new Date(T0.getTime() + 1_000).toISOString());
    expect(result.ttlMs).toBe(RUNTIME_AGENTS_TTL_MS);
  });

  it("keeps a valid empty writer's harness and time after other writers expire", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("pi-writer", "pi", [agent("pi-1")], T0),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("codex-empty", "codex", [], new Date(T0.getTime() + 40_000)),
    );

    const result = readRuntimeAgentsSnapshot(
      dir,
      new Date(T0.getTime() + 61_000),
    );
    expect(result).toMatchObject({
      state: "empty",
      agents: [],
      sources: ["codex"],
      updatedAt: new Date(T0.getTime() + 40_000).toISOString(),
      ttlMs: RUNTIME_AGENTS_TTL_MS,
    });
  });

  it("replaces one writer atomically without leaving temporary files", () => {
    const dir = tempDir();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("writer", "codex", [agent("before")]),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "writer",
        "codex",
        [agent("after")],
        new Date(T0.getTime() + 1_000),
      ),
    );

    const path = runtimeSnapshotPath(dir, "writer");
    const raw = JSON.parse(readFileSync(path, "utf8")) as RuntimeAgentSnapshot;
    expect(raw.agents.map((entry) => entry.agentId)).toEqual(["after"]);
    expect(readdirSync(join(dir, ".ukb", "runtime-agents"))).toEqual([
      basename(runtimeSnapshotPath(dir, "writer")),
    ]);
  });

  it("uses collision-resistant lowercase writer filenames on every filesystem", () => {
    const dir = tempDir();
    const ids = [
      "Session",
      "session",
      "session.",
      "session ",
      "CON",
      "con",
      "../escape",
      "a/b",
      "a\\b",
    ];
    const paths = ids.map((writerId) => runtimeSnapshotPath(dir, writerId));
    expect(
      new Set(paths.map((path) => basename(path).toLowerCase())).size,
    ).toBe(ids.length);
    for (const path of paths) {
      expect(basename(path)).toBe(basename(path).toLowerCase());
      expect(basename(path)).toMatch(/-[a-f0-9]{12}\.json$/u);
      expect(basename(path)).not.toMatch(/[. ]\.json$/u);
    }
    const now = new Date();
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "Session",
        "pi",
        [agent("upper", { updatedAt: now.toISOString() })],
        now,
      ),
    );
    writeRuntimeAgentSnapshot(
      dir,
      snapshot(
        "session",
        "pi",
        [agent("lower", { updatedAt: now.toISOString() })],
        now,
      ),
    );
    expect(
      readRuntimeAgentsSnapshot(dir).agents.map((entry) => entry.id),
    ).toEqual(["lower", "upper"]);
  });

  it("rejects invalid agent entries instead of silently writing an empty snapshot", () => {
    const dir = tempDir();
    const target = runtimeSnapshotPath(dir, "strict");
    writeRuntimeAgentSnapshot(dir, snapshot("strict", "pi", [agent("before")]));
    const before = readFileSync(target, "utf8");
    const invalidEntries = [
      null,
      {},
      { ...agent("bad"), status: "paused" },
      { ...agent("bad"), updatedAt: "not-a-date" },
      { ...agent("bad"), model: 42 },
    ];
    for (const entry of invalidEntries) {
      expect(() =>
        writeRuntimeAgentSnapshot(dir, {
          ...snapshot("strict", "pi", []),
          agents: [entry],
        } as unknown as RuntimeAgentSnapshot),
      ).toThrow(TypeError);
      expect(readFileSync(target, "utf8")).toBe(before);
    }
  });

  it("normalizes only agent timestamps further than the clock-skew window into the future", () => {
    const dir = tempDir();
    const future = new Date(T0.getTime() + 365 * 24 * 60 * 60_000);
    const ancient = new Date(T0.getTime() - 365 * 24 * 60 * 60_000);
    const boundary = new Date(T0.getTime() + 60_000);
    const beyondBoundary = new Date(T0.getTime() + 60_001);
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("clock", "pi", [
        agent("future", { updatedAt: future.toISOString() }),
        agent("ancient", { updatedAt: ancient.toISOString() }),
        agent("boundary", { updatedAt: boundary.toISOString() }),
        agent("beyond-boundary", {
          updatedAt: beyondBoundary.toISOString(),
        }),
        agent("within", {
          updatedAt: new Date(T0.getTime() + 30_000).toISOString(),
        }),
      ]),
    );
    const raw = JSON.parse(
      readFileSync(runtimeSnapshotPath(dir, "clock"), "utf8"),
    ) as RuntimeAgentSnapshot;
    expect(raw.agents.map((entry) => entry.updatedAt)).toEqual([
      T0.toISOString(),
      ancient.toISOString(),
      boundary.toISOString(),
      T0.toISOString(),
      new Date(T0.getTime() + 30_000).toISOString(),
    ]);
  });

  it("normalizes out-of-window timestamps when reading untrusted snapshots", () => {
    const dir = tempDir();
    const path = runtimeSnapshotPath(dir, "raw-clock");
    mkdirSync(join(dir, ".ukb", "runtime-agents"), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify(
        snapshot("raw-clock", "pi", [
          agent("future", {
            updatedAt: new Date(T0.getTime() + 86_400_000).toISOString(),
          }),
        ]),
      ),
    );
    const raw = JSON.parse(readFileSync(path, "utf8")) as RuntimeAgentSnapshot;
    expect(raw.agents[0]?.updatedAt).not.toBe(T0.toISOString());
    // The returned candidate is normalized, so it cannot permanently outrank a
    // newer writer solely by claiming a far-future timestamp.
    writeRuntimeAgentSnapshot(
      dir,
      snapshot("real-clock", "pi", [
        agent("future", {
          model: "real/model",
          updatedAt: new Date(T0.getTime() + 1_000).toISOString(),
        }),
      ]),
    );
    expect(readRuntimeAgentsSnapshot(dir, T0).agents).toEqual([
      expect.objectContaining({ id: "future", model: "real/model" }),
    ]);
  });
});

function exists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
