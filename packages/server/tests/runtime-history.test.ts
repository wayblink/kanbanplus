import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeRuntimeAgentSnapshot } from "@wayblink/kanbanplus-telemetry";
import {
  createKanbanServer,
  startServer,
  type RunningServer,
} from "../src/server.js";
import {
  RUNTIME_HISTORY_RETENTION_MS,
  appendRuntimeHistorySample,
  pruneRuntimeHistory,
  readRuntimeHistory,
  runtimeHistoryDir,
  runtimeHistoryLockPath,
  runtimeHistoryPath,
  runtimeHistoryShardPath,
  sampleRuntimeHistory,
  startRuntimeHistorySampler,
} from "../src/runtime-history.js";

const dirs: string[] = [];
const running: RunningServer[] = [];

afterEach(async () => {
  await Promise.all(
    running.splice(0).map((server) => server.close().catch(() => undefined)),
  );
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kp-runtime-history-"));
  dirs.push(dir);
  return dir;
}

function allHistoryFilesText(dir: string): string {
  const shardDir = runtimeHistoryDir(dir);
  if (!existsSync(shardDir)) return "";
  return readdirSync(shardDir)
    .sort()
    .map((name) => `${name}\n${readFileSync(join(shardDir, name), "utf8")}`)
    .join("\n");
}

function snapshot(
  dir: string,
  now: Date,
  agents: Array<{
    agentId: string;
    status: "running" | "idle";
    project?: string | null;
    cwd?: string;
    kind?: "main" | "subagent";
    parentId?: string | null;
  }>,
  updatedAt: Date = now,
) {
  writeRuntimeAgentSnapshot(dir, {
    schemaVersion: 1,
    source: "pi",
    writerId: "history-test",
    updatedAt: updatedAt.toISOString(),
    agents: agents.map((agent) => ({
      agentId: agent.agentId,
      model: null,
      cwd: agent.cwd ?? "/work/unknown",
      project: agent.project,
      kind: agent.kind ?? "main",
      status: agent.status,
      updatedAt: updatedAt.toISOString(),
      parentId: agent.parentId ?? null,
    })),
  });
}

function dshMeta(dir: string) {
  const root = join(dir, ".ukb", "runtime-history-dsh");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "meta.json"),
    JSON.stringify({
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: new Date().toISOString(),
      retainedFrom: new Date(Date.now() - 30 * 86_400_000).toISOString(),
    }),
  );
}

const cards = [{ project: "using-kanban" }];

describe("runtime history capture", () => {
  it("writes an explicit gap marker when no runtime snapshot is present", () => {
    const dir = freshDir();
    const now = new Date();
    expect(sampleRuntimeHistory(dir, now, cards)).toBeNull();
    expect(readRuntimeHistory(dir, now)).toEqual([
      { ts: now.toISOString(), running: {}, missing: true, source: "sampled" },
    ]);
    const raw = JSON.parse(
      readFileSync(
        runtimeHistoryShardPath(dir, now.toISOString()),
        "utf8",
      ).trim(),
    ) as Record<string, unknown>;
    expect(raw).toEqual({
      schemaVersion: 1,
      ts: now.toISOString(),
      missing: true,
      source: "sampled",
    });
  });

  it("counts running agents by project and skips stale idle and unrelated agents", () => {
    const dir = freshDir();
    const now = new Date();
    snapshot(dir, now, [
      // cwd matches the known project dir suffix, just like buildInsights.
      { agentId: "main", status: "running", cwd: "/x/using-kanban-wt/7" },
      // Explicit project wins, and is normalized.
      { agentId: "web", status: "running", project: " Web ", cwd: "/x/misc" },
      // Idle agents (even an orchestrator) are not "running agents".
      { agentId: "idle", status: "idle", project: "using-kanban" },
      // Unknown cwd gets the untagged bucket.
      { agentId: "other", status: "running", cwd: "/x/elsewhere" },
    ]);
    const sample = sampleRuntimeHistory(dir, now, cards);
    expect(sample).not.toBeNull();
    expect(sample?.running).toEqual({
      "using-kanban": 1,
      web: 1,
      __none__: 1,
    });
    expect(readRuntimeHistory(dir)).toEqual([sample]);
  });

  it("ignores a snapshot past the 60s TTL", () => {
    const dir = freshDir();
    const now = new Date();
    const old = new Date(now.getTime() - 120_000);
    snapshot(
      dir,
      now,
      [{ agentId: "old", status: "running", project: "using-kanban" }],
      old,
    );
    expect(sampleRuntimeHistory(dir, now, cards)).toBeNull();
    expect(readRuntimeHistory(dir, now)).toEqual([
      { ts: now.toISOString(), running: {}, missing: true, source: "sampled" },
    ]);
  });

  it("records zero for a valid empty snapshot so zero is not a gap", () => {
    const dir = freshDir();
    const now = new Date();
    snapshot(dir, now, []);
    expect(sampleRuntimeHistory(dir, now, cards)).toEqual({
      ts: now.toISOString(),
      running: {},
      source: "sampled",
      dshRunning: {},
    });
    expect(readRuntimeHistory(dir, now)).toHaveLength(1);
  });

  it("excludes DSH agents from the sampled source", () => {
    const dir = freshDir();
    const now = new Date();
    writeRuntimeAgentSnapshot(dir, {
      schemaVersion: 1,
      source: "dsh",
      writerId: "dsh-test",
      updatedAt: now.toISOString(),
      agents: [
        {
          agentId: "dsh-main",
          model: null,
          cwd: "/work/web",
          kind: "main",
          status: "running",
          updatedAt: now.toISOString(),
        },
      ],
    });
    writeRuntimeAgentSnapshot(dir, {
      schemaVersion: 1,
      source: "pi",
      writerId: "pi-test",
      updatedAt: now.toISOString(),
      agents: [
        {
          agentId: "pi-main",
          model: null,
          cwd: "/work/web",
          kind: "main",
          status: "running",
          updatedAt: now.toISOString(),
        },
      ],
    });
    expect(
      sampleRuntimeHistory(dir, now, [{ project: "web" }])?.running,
    ).toEqual({
      web: 1,
    });
  });
});

describe("runtime history file", () => {
  it("skips corrupt and invalid lines, sorts by time and keeps the last duplicate", () => {
    const dir = freshDir();
    const path = runtimeHistoryPath(dir);
    mkdirSync(dirname(path), { recursive: true });
    const t1 = "2026-06-01T10:00:00.000Z";
    const t2 = "2026-06-01T10:00:30.000Z";
    writeFileSync(
      path,
      [
        JSON.stringify({ schemaVersion: 1, ts: t2, running: { web: 1 } }),
        "not json at all",
        JSON.stringify({ schemaVersion: 1, ts: t2, running: { web: 2 } }),
        JSON.stringify({ schemaVersion: 1, ts: t1, running: { web: -1 } }),
        JSON.stringify({ schemaVersion: 1, ts: t1, running: { web: 0 } }),
        JSON.stringify({ schemaVersion: 1, ts: "yesterday", running: {} }),
        JSON.stringify({ schemaVersion: 1, ts: t1, running: { web: "x" } }),
        "",
      ].join("\n"),
    );
    const now = new Date("2026-06-02T00:00:00.000Z");
    expect(readRuntimeHistory(dir, now)).toEqual([
      { ts: t1, running: { web: 0 } },
      { ts: t2, running: { web: 2 } },
    ]);
  });

  it("prunes samples older than the cutoff and keeps the rest", () => {
    const dir = freshDir();
    const older = "2026-05-01T00:00:00.000Z";
    const newer = "2026-06-01T00:00:00.000Z";
    appendRuntimeHistorySample(dir, { ts: older, running: { web: 1 } });
    appendRuntimeHistorySample(dir, { ts: newer, running: { web: 2 } });
    expect(pruneRuntimeHistory(dir, Date.parse(newer))).toBe(1);
    const now = new Date("2026-06-02T00:00:00.000Z");
    expect(readRuntimeHistory(dir, now)).toEqual([
      { ts: newer, running: { web: 2 } },
    ]);
    // A second prune with nothing to remove leaves the file alone.
    expect(pruneRuntimeHistory(dir, Date.parse(newer))).toBe(0);
  });

  it("filters samples older than the retention window on read", () => {
    const dir = freshDir();
    const now = new Date("2026-06-30T00:00:00.000Z");
    const old = new Date(
      now.getTime() - RUNTIME_HISTORY_RETENTION_MS - 1,
    ).toISOString();
    const recent = new Date(now.getTime() - 60_000).toISOString();
    appendRuntimeHistorySample(dir, { ts: old, running: { web: 1 } });
    appendRuntimeHistorySample(dir, { ts: recent, running: { web: 2 } });
    expect(readRuntimeHistory(dir, now)).toEqual([
      { ts: recent, running: { web: 2 } },
    ]);
    // The long-range reader cannot see it even though pruning has not run.
    expect(readFileSync(runtimeHistoryShardPath(dir, old), "utf8")).toContain(
      old,
    );
  });

  it("still reads the legacy single-file log alongside day shards", () => {
    const dir = freshDir();
    const legacyTs = "2026-06-01T09:59:00.000Z";
    const shardTs = "2026-06-01T10:00:00.000Z";
    mkdirSync(dirname(runtimeHistoryPath(dir)), { recursive: true });
    writeFileSync(
      runtimeHistoryPath(dir),
      `${JSON.stringify({
        schemaVersion: 1,
        ts: legacyTs,
        running: { web: 1 },
      })}\n`,
      "utf8",
    );
    appendRuntimeHistorySample(dir, { ts: shardTs, running: { web: 2 } });
    expect(
      readRuntimeHistory(dir, new Date("2026-06-02T00:00:00.000Z")),
    ).toEqual([
      { ts: legacyTs, running: { web: 1 } },
      { ts: shardTs, running: { web: 2 } },
    ]);
  });

  it("recovers from a truncated tail without swallowing the next sample", () => {
    const dir = freshDir();
    const base = Date.parse("2026-06-01T10:00:00.000Z");
    const first = new Date(base).toISOString();
    const second = new Date(base + 30_000).toISOString();
    const third = new Date(base + 60_000).toISOString();
    appendRuntimeHistorySample(dir, { ts: first, running: { web: 1 } });
    // Simulate a crash between the JSON bytes and the record's newline.
    appendFileSync(
      runtimeHistoryShardPath(dir, first),
      `{"schemaVersion":1,"ts":"broken`,
      "utf8",
    );
    appendRuntimeHistorySample(dir, { ts: second, running: { web: 2 } });
    appendRuntimeHistorySample(dir, { ts: third, running: { web: 3 } });
    expect(readRuntimeHistory(dir, new Date(base + 120_000))).toEqual([
      { ts: first, running: { web: 1 } },
      { ts: second, running: { web: 2 } },
      { ts: third, running: { web: 3 } },
    ]);
  });

  it("starts every record on a new line even when another writer truncates concurrently", () => {
    const dir = freshDir();
    const base = Date.parse("2026-06-01T10:00:00.000Z");
    const first = new Date(base).toISOString();
    const second = new Date(base + 30_000).toISOString();
    const third = new Date(base + 60_000).toISOString();
    appendRuntimeHistorySample(dir, { ts: first, running: { web: 1 } });
    const path = runtimeHistoryShardPath(dir, first);
    expect(readFileSync(path, "utf8").startsWith("\n")).toBe(true);

    // Another writer's partial append lands after ours checked the tail but
    // before our write. A leading newline in every append keeps it isolated.
    const originalAppend = fs.appendFileSync;
    let injected = false;
    fs.appendFileSync = ((target, data, options) => {
      if (
        !injected &&
        target === path &&
        typeof data === "string" &&
        data.includes(second)
      ) {
        injected = true;
        originalAppend(target, '{"schemaVersion":1,"ts":"broken', "utf8");
      }
      return originalAppend(target, data, options);
    }) as typeof fs.appendFileSync;
    syncBuiltinESMExports();
    try {
      appendRuntimeHistorySample(dir, { ts: second, running: { web: 2 } });
      appendRuntimeHistorySample(dir, { ts: third, running: { web: 3 } });
    } finally {
      fs.appendFileSync = originalAppend;
      syncBuiltinESMExports();
    }
    expect(injected).toBe(true);
    expect(readRuntimeHistory(dir, new Date(base + 120_000))).toEqual([
      { ts: first, running: { web: 1 } },
      { ts: second, running: { web: 2 } },
      { ts: third, running: { web: 3 } },
    ]);
  });

  it("evicts cached shards once another process removed them from the directory", () => {
    const dir = freshDir();
    const other = freshDir();
    const day = "2026-05-01T00:00:00.000Z";
    appendRuntimeHistorySample(dir, { ts: day, running: { web: 1 } });
    appendRuntimeHistorySample(other, { ts: day, running: { web: 2 } });
    const gone = runtimeHistoryShardPath(dir, day);
    const kept = runtimeHistoryShardPath(other, day);
    const now = new Date("2026-05-15T00:00:00.000Z");
    expect(readRuntimeHistory(dir, now)).toHaveLength(1);
    expect(readRuntimeHistory(other, now)).toHaveLength(1);
    unlinkSync(gone);

    const deleteSpy = vi.spyOn(Map.prototype, "delete");
    try {
      expect(readRuntimeHistory(dir, now)).toEqual([]);
      expect(deleteSpy.mock.calls.some(([key]) => key === gone)).toBe(true);
      expect(deleteSpy.mock.calls.some(([key]) => key === kept)).toBe(false);
    } finally {
      deleteSpy.mockRestore();
    }
  });

  it("ignores a legacy lock file left by an older single-file writer", () => {
    const dir = freshDir();
    const older = "2026-05-01T00:00:00.000Z";
    const newer = "2026-06-01T00:00:00.000Z";
    appendRuntimeHistorySample(dir, { ts: older, running: { web: 1 } });
    appendRuntimeHistorySample(dir, { ts: newer, running: { web: 2 } });
    writeFileSync(runtimeHistoryLockPath(dir), "held-by-test", "utf8");
    try {
      expect(pruneRuntimeHistory(dir, Date.parse(newer))).toBe(1);
      expect(
        readRuntimeHistory(dir, new Date("2026-06-02T00:00:00.000Z")),
      ).toEqual([{ ts: newer, running: { web: 2 } }]);
      expect(existsSync(runtimeHistoryShardPath(dir, older))).toBe(false);
    } finally {
      unlinkSync(runtimeHistoryLockPath(dir));
    }
  });

  it("keeps every sample when concurrent writers prune past a stale lock", async () => {
    const dir = freshDir();
    const now = Date.now();
    const cutoff = now - RUNTIME_HISTORY_RETENTION_MS;
    // Two whole day shards sit fully outside the retention window.
    const expiredShards = [
      cutoff - 3 * 86_400_000,
      cutoff - 5 * 86_400_000,
    ].map((time) => {
      const ts = new Date(time).toISOString();
      const path = runtimeHistoryShardPath(dir, ts);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        `${Array.from({ length: 4 }, (_, index) =>
          JSON.stringify({
            schemaVersion: 1,
            ts: new Date(time + index * 1000).toISOString(),
            running: { web: index },
          }),
        ).join("\n")}\n`,
        "utf8",
      );
      return path;
    });
    // A crashed single-file writer's lock is stale. Current writers never wait
    // on it and never rewrite a shard another process is appending to.
    const lock = runtimeHistoryLockPath(dir);
    writeFileSync(lock, `${process.pid}:stale`, "utf8");
    const staleAt = new Date(now - 120_000);
    utimesSync(lock, staleAt, staleAt);

    const recentTs = new Date(now).toISOString();
    appendRuntimeHistorySample(dir, { ts: recentTs, running: { web: 1 } });

    const serverDist = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "dist",
      "index.js",
    );
    const goFile = join(dir, "go");
    const base = now + 1_000;
    const writerCount = 2;
    const perWriter = 25;
    const children = Array.from({ length: writerCount }, (_, writer) => {
      const script = [
        `import { appendRuntimeHistorySample, pruneRuntimeHistory } from ${JSON.stringify(pathToFileURL(serverDist).href)};`,
        `import { existsSync } from "node:fs";`,
        `const dir = ${JSON.stringify(dir)};`,
        `const start = ${base} + ${writer} * 100000;`,
        `const cutoff = ${cutoff};`,
        `process.stdout.write("ready\\n");`,
        `while (!existsSync(${JSON.stringify(goFile)})) await new Promise((resolve) => setTimeout(resolve, 1));`,
        `for (let i = 0; i < ${perWriter}; i += 1) {`,
        `  appendRuntimeHistorySample(dir, { ts: new Date(start + i).toISOString(), running: { web: i } });`,
        `  pruneRuntimeHistory(dir, cutoff);`,
        `}`,
      ].join("\n");
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("ready")) resolve();
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          reject(new Error(`writer exited before ready (${code}): ${stderr}`));
        });
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      return { child, ready, exited };
    });
    try {
      await Promise.all(children.map((child) => child.ready));
      writeFileSync(goFile, "go", "utf8");
      const allExited = Promise.all(children.map((child) => child.exited));
      let settled = false;
      void allExited.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      const deadline = Date.now() + 10_000;
      while (!settled && Date.now() < deadline) {
        pruneRuntimeHistory(dir, cutoff);
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (!settled) {
        for (const { child } of children) child.kill("SIGKILL");
      }
      expect(await allExited).toEqual(children.map(() => 0));

      for (const path of expiredShards) {
        expect(existsSync(path)).toBe(false);
      }
      const kept = readRuntimeHistory(dir, new Date(now));
      expect(kept).toHaveLength(1 + writerCount * perWriter);
      const expected = new Set<string>([recentTs]);
      for (let writer = 0; writer < writerCount; writer += 1) {
        for (let index = 0; index < perWriter; index += 1) {
          expected.add(new Date(base + writer * 100_000 + index).toISOString());
        }
      }
      expect(new Set(kept.map((sample) => sample.ts))).toEqual(expected);
    } finally {
      writeFileSync(goFile, "go", "utf8");
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    }
  });

  it("does not write after stop while cards() is still pending", async () => {
    const dir = freshDir();
    const now = new Date();
    snapshot(dir, now, [{ agentId: "one", status: "running", project: "web" }]);
    let releaseCards:
      ((value: readonly { project: string }[]) => void) | undefined;
    const pending = new Promise<readonly { project: string }[]>((resolve) => {
      releaseCards = resolve;
    });
    const stop = startRuntimeHistorySampler({
      dir,
      cards: () => pending,
      intervalMs: 3_600_000,
      now: () => now,
    });
    stop();
    releaseCards?.(cards);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(runtimeHistoryDir(dir))).toBe(false);
  });
});

describe("runtime history sampler", () => {
  it("prunes month-old history even when there is no telemetry", async () => {
    const dir = freshDir();
    const now = new Date("2026-06-30T00:00:00.000Z");
    const old = new Date(
      now.getTime() - RUNTIME_HISTORY_RETENTION_MS - 1,
    ).toISOString();
    appendRuntimeHistorySample(dir, { ts: old, running: { web: 1 } });
    const oldShard = runtimeHistoryShardPath(dir, old);
    const stop = startRuntimeHistorySampler({
      dir,
      cards: async () => [],
      intervalMs: 20,
      now: () => now,
    });
    try {
      const deadline = Date.now() + 3000;
      while (existsSync(oldShard) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(oldShard)).toBe(false);
      expect(readRuntimeHistory(dir, now)).toEqual([
        {
          ts: now.toISOString(),
          running: {},
          missing: true,
          source: "sampled",
        },
      ]);
    } finally {
      stop();
    }
  });

  it("keeps samples appended by another process while pruning", async () => {
    const dir = freshDir();
    const now = Date.now();
    const cutoff = now - RUNTIME_HISTORY_RETENTION_MS;
    const oldStart = cutoff - 24 * 60 * 60 * 1000;
    const oldTs = new Date(oldStart).toISOString();
    const keepTs = new Date(cutoff + 60_000).toISOString();
    const oldLines = Array.from({ length: 3000 }, (_, index) =>
      JSON.stringify({
        schemaVersion: 1,
        ts: new Date(oldStart + index).toISOString(),
        running: { web: 1 },
      }),
    );
    const oldShard = runtimeHistoryShardPath(dir, oldTs);
    mkdirSync(dirname(oldShard), { recursive: true });
    writeFileSync(oldShard, `${oldLines.join("\n")}\n`, "utf8");
    appendRuntimeHistorySample(dir, { ts: keepTs, running: { web: 2 } });

    const serverDist = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "dist",
      "index.js",
    );
    const doneFile = join(dir, "writer-done");
    const script = [
      `import { appendRuntimeHistorySample } from ${JSON.stringify(pathToFileURL(serverDist).href)};`,
      `import { writeFileSync } from "node:fs";`,
      `const dir = ${JSON.stringify(dir)};`,
      `const start = Date.now();`,
      `process.stdout.write("ready\\n");`,
      `for (let i = 0; i < 80; i += 1) {`,
      `  appendRuntimeHistorySample(dir, { ts: new Date(start + i).toISOString(), running: { web: i } });`,
      `  await new Promise((resolve) => setTimeout(resolve, 1));`,
      `}`,
      `writeFileSync(${JSON.stringify(doneFile)}, "done");`,
    ].join("\n");
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (!existsSync(doneFile)) {
          reject(new Error(`writer exited early (${code}): ${stderr}`));
        }
      });
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    await ready;

    let pruned = 0;
    const deadline = Date.now() + 5000;
    while (!existsSync(doneFile) && Date.now() < deadline) {
      pruned += pruneRuntimeHistory(dir, cutoff);
    }
    if (!existsSync(doneFile)) {
      child.kill("SIGKILL");
      await exited;
      throw new Error(`writer did not finish: ${stderr}`);
    }
    expect(await exited).toBe(0);
    expect(pruned).toBe(3000);
    const kept = readRuntimeHistory(dir, new Date(now));
    expect(kept).toHaveLength(81);
    expect(kept.some((sample) => sample.ts === keepTs)).toBe(true);
    expect(existsSync(oldShard)).toBe(false);
  });
});

describe("GET /api/insights runtime series", () => {
  it("serves the sampled series scoped to the pulse window and project", async () => {
    const dir = freshDir();
    const now = new Date();
    const base = now.getTime() - 90 * 60_000;
    appendRuntimeHistorySample(dir, {
      ts: new Date(base).toISOString(),
      running: { web: 2, api: 5 },
    });
    appendRuntimeHistorySample(dir, {
      ts: new Date(base + 30_000).toISOString(),
      running: { web: 3, api: 5 },
    });
    appendRuntimeHistorySample(dir, {
      ts: new Date(base + 150_000).toISOString(),
      running: { web: 1, api: 5 },
    });
    const server = await startServer({ dir, token: "test-token" });
    running.push(server);
    const url = new URL(`http://127.0.0.1:${server.port}/api/insights`);
    url.searchParams.set("token", "test-token");
    url.searchParams.set("project", "web");
    url.searchParams.set("pulseFrom", new Date(base).toISOString());
    url.searchParams.set("pulseTo", new Date(base + 150_000).toISOString());
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      project: string;
      runtimeSeries: {
        intervalMs: number;
        segments: Array<Array<{ ts: string; running: number }>>;
      };
    };
    expect(body.project).toBe("web");
    expect(body.runtimeSeries.intervalMs).toBe(30_000);
    expect(
      body.runtimeSeries.segments.map((segment) =>
        segment.map((point) => point.running),
      ),
    ).toEqual([[2, 3], [1]]);
  });

  it("samples periodically while the server runs, without a browser", async () => {
    const dir = freshDir();
    dshMeta(dir);
    snapshot(dir, new Date(), [
      { agentId: "one", status: "running", project: "web" },
    ]);
    const server = await startServer({
      dir,
      token: "test-token",
      runtimeHistoryIntervalMs: 20,
    });
    running.push(server);
    const readSeries = async () => {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/insights?token=test-token`,
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        runtimeSeries: {
          segments: Array<Array<{ ts: string; running: number }>>;
        };
      };
    };
    const waitFor = async (
      predicate: (body: Awaited<ReturnType<typeof readSeries>>) => boolean,
    ) => {
      const deadline = Date.now() + 3000;
      for (;;) {
        const body = await readSeries();
        if (predicate(body)) return body;
        if (Date.now() > deadline) {
          throw new Error(
            `timed out waiting for sampled series: ${JSON.stringify(body.runtimeSeries)}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    await waitFor((body) => {
      const points = body.runtimeSeries.segments.flat();
      return points.length > 0 && points[points.length - 1]?.running === 1;
    });
    // Change the live snapshot and prove the background sampler picks it up.
    snapshot(dir, new Date(), [
      { agentId: "one", status: "running", project: "web" },
      { agentId: "two", status: "running", project: "web" },
    ]);
    await waitFor((body) => {
      const points = body.runtimeSeries.segments.flat();
      return points[points.length - 1]?.running === 2;
    });
  });

  it("closes the sampler when listen fails with EADDRINUSE", async () => {
    const firstDir = freshDir();
    const blocker = await startServer({
      dir: firstDir,
      token: "test-token",
      runtimeHistoryIntervalMs: 3_600_000,
    });
    running.push(blocker);
    const secondDir = freshDir();
    snapshot(secondDir, new Date(), [
      { agentId: "one", status: "running", project: "web" },
    ]);
    await expect(
      startServer({
        dir: secondDir,
        token: "test-token",
        port: blocker.port,
        runtimeHistoryIntervalMs: 10,
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    // Let the initial (in-flight) tick settle, then prove no timer is still
    // appending samples after a failed listen.
    await new Promise((resolve) => setTimeout(resolve, 30));
    const frozen = allHistoryFilesText(secondDir);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(allHistoryFilesText(secondDir)).toBe(frozen);
  });

  it("stops the sampler when an embedder closes the bare HTTP server", async () => {
    const dir = freshDir();
    snapshot(dir, new Date(), [
      { agentId: "one", status: "running", project: "web" },
    ]);
    const { server } = createKanbanServer({
      dir,
      token: "test-token",
      runtimeHistoryIntervalMs: 20,
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const deadline = Date.now() + 3000;
    while (allHistoryFilesText(dir) === "" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(allHistoryFilesText(dir)).not.toBe("");
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    // Let an already-running tick settle, then prove the timer no longer fires.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const frozen = allHistoryFilesText(dir);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(allHistoryFilesText(dir)).toBe(frozen);
  });
});
