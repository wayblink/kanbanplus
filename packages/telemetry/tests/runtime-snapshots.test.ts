import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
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
    expect(readdirSync(runtimeDir).sort()).toEqual([
      "claude-session.json",
      "codex-session.json",
    ]);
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
      agents: [
        {
          id: "legacy-main",
          model: "deepseek/v4",
          cwd: "/work/legacy",
          project: null,
          kind: "main",
          status: "idle",
          parentId: null,
        },
      ],
    });
  });

  it("deduplicates agent ids by newest agent update with deterministic ties", () => {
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
      snapshot("writer-b", "claude-code", [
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
      snapshot("writer-d", "codex", [
        agent("tie-id", { model: "codex/model" }),
      ]),
    );
    const tied = readRuntimeAgentsSnapshot(dir, T0);
    expect(tied.agents.filter((entry) => entry.id === "tie-id")).toEqual([
      expect.objectContaining({ model: "pi/model" }),
    ]);
  });

  it("distinguishes no snapshot from a valid empty snapshot", () => {
    const dir = tempDir();
    expect(readRuntimeAgentsSnapshot(dir, T0)).toEqual({
      state: "missing",
      agents: [],
    });

    writeRuntimeAgentSnapshot(dir, snapshot("empty-writer", "pi", []));
    expect(readRuntimeAgentsSnapshot(dir, T0)).toEqual({
      state: "empty",
      agents: [],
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
      "writer.json",
    ]);
  });
});
