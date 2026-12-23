import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeRuntimeAgentSnapshot } from "@wayblink/kanbanplus-telemetry";
import { startServer, type RunningServer } from "../src/server.js";
import {
  RUNTIME_HISTORY_RETENTION_MS,
  appendRuntimeHistorySample,
  pruneRuntimeHistory,
  readRuntimeHistory,
  runtimeHistoryLockPath,
  runtimeHistoryPath,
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
    source: "dsh",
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

const cards = [{ project: "using-kanban" }];

describe("runtime history capture", () => {
  it("writes an explicit gap marker when no runtime snapshot is present", () => {
    const dir = freshDir();
    const now = new Date();
    expect(sampleRuntimeHistory(dir, now, cards)).toBeNull();
    expect(readRuntimeHistory(dir, now)).toEqual([
      { ts: now.toISOString(), running: {}, missing: true },
    ]);
    const raw = JSON.parse(
      readFileSync(runtimeHistoryPath(dir), "utf8").trim(),
    ) as Record<string, unknown>;
    expect(raw).toEqual({
      schemaVersion: 1,
      ts: now.toISOString(),
      missing: true,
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
      { ts: now.toISOString(), running: {}, missing: true },
    ]);
  });

  it("records zero for a valid empty snapshot so zero is not a gap", () => {
    const dir = freshDir();
    const now = new Date();
    snapshot(dir, now, []);
    expect(sampleRuntimeHistory(dir, now, cards)).toEqual({
      ts: now.toISOString(),
      running: {},
    });
    expect(readRuntimeHistory(dir, now)).toHaveLength(1);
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
    expect(readFileSync(runtimeHistoryPath(dir), "utf8")).toContain(old);
  });

  it("does not prune while another writer holds the history lock", () => {
    const dir = freshDir();
    const newer = "2026-06-01T00:00:00.000Z";
    const older = "2026-05-01T00:00:00.000Z";
    appendRuntimeHistorySample(dir, { ts: older, running: { web: 1 } });
    appendRuntimeHistorySample(dir, { ts: newer, running: { web: 2 } });
    writeFileSync(runtimeHistoryLockPath(dir), "held-by-test", "utf8");
    try {
      expect(pruneRuntimeHistory(dir, Date.parse(newer))).toBe(0);
      expect(readFileSync(runtimeHistoryPath(dir), "utf8")).toContain(older);
    } finally {
      unlinkSync(runtimeHistoryLockPath(dir));
    }
    expect(pruneRuntimeHistory(dir, Date.parse(newer))).toBe(1);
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
    expect(existsSync(runtimeHistoryPath(dir))).toBe(false);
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
    const stop = startRuntimeHistorySampler({
      dir,
      cards: async () => [],
      intervalMs: 20,
      now: () => now,
    });
    try {
      const deadline = Date.now() + 3000;
      while (
        readFileSync(runtimeHistoryPath(dir), "utf8").includes(old) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(readFileSync(runtimeHistoryPath(dir), "utf8")).not.toContain(old);
      expect(readRuntimeHistory(dir, now)).toEqual([
        { ts: now.toISOString(), running: {}, missing: true },
      ]);
    } finally {
      stop();
    }
  });

  it("keeps samples appended by another process while pruning", async () => {
    const dir = freshDir();
    const path = runtimeHistoryPath(dir);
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
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      [
        ...oldLines,
        JSON.stringify({ schemaVersion: 1, ts: keepTs, running: { web: 2 } }),
        "",
      ].join("\n"),
    );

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
    expect(readFileSync(path, "utf8")).not.toContain(oldTs);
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
    const path = runtimeHistoryPath(secondDir);
    const frozen = existsSync(path) ? readFileSync(path, "utf8") : "";
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(existsSync(path) ? readFileSync(path, "utf8") : "").toBe(frozen);
  });
});
