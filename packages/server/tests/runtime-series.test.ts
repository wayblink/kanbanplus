import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeRuntimeAgentSnapshot } from "@wayblink/kanbanplus-telemetry";
import {
  appendRuntimeHistorySample,
  runtimeHistoryDir,
} from "../src/runtime-history.js";
import { readRuntimeSeries } from "../src/runtime-series.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kp-runtime-series-"));
  dirs.push(dir);
  return dir;
}

function dshEvent(
  dir: string,
  sessionId: string,
  seq: number,
  type: "turn/start" | "turn/end" | "activity",
  ts: string,
  cwd = "/work/kanbanplus",
) {
  const path = join(
    runtimeHistoryDir(dir),
    "..",
    "runtime-history-dsh",
    `${ts.slice(0, 10)}.jsonl`,
  );
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    `\n${JSON.stringify({ schemaVersion: 1, sessionId, seq, type, ts, cwd })}\n`,
  );
}

function meta(dir: string, value: Record<string, unknown>, name = "meta.json") {
  const path = join(runtimeHistoryDir(dir), "..", "runtime-history-dsh", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

const cards = [{ project: "kanbanplus" }, { project: "other" }];
const T0 = Date.parse("2026-12-24T00:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

describe("hybrid runtime series", () => {
  it("keeps legacy totals before the sourced-sampler cutover", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, { ts: at(0), running: { kanbanplus: 2 } });
    appendRuntimeHistorySample(dir, {
      ts: at(30_000),
      running: {},
      source: "sampled",
    });
    dshEvent(dir, "s1", 1, "turn/start", at(30_000));
    dshEvent(dir, "s1", 2, "turn/end", at(60_000));
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toEqual([
      { ts: at(0), running: { kanbanplus: 2 } },
      { ts: at(30_000), running: { kanbanplus: 1 } },
      { ts: at(60_000), running: {} },
    ]);
  });

  it("adds exact DSH turn changes to non-DSH samples without double counting", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: { other: 1 },
      source: "sampled",
    });
    appendRuntimeHistorySample(dir, {
      ts: at(30_000),
      running: { other: 1 },
      source: "sampled",
    });
    dshEvent(dir, "s1", 1, "turn/start", at(5_000));
    dshEvent(dir, "s1", 2, "activity", at(20_000));
    dshEvent(dir, "s1", 3, "turn/end", at(25_000));
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    const series = readRuntimeSeries(dir, cards, new Date(at(60_000)));
    expect(series).toContainEqual({
      ts: at(5_000),
      running: { kanbanplus: 1, other: 1 },
    });
    expect(series).toContainEqual({ ts: at(25_000), running: { other: 1 } });
  });

  it("closes an open turn at now only while its DSH agent is still running", () => {
    const dir = freshDir();
    const now = new Date(at(60_000));
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      dshRunning: { kanbanplus: 2 },
      source: "sampled",
    });
    dshEvent(dir, "live", 1, "turn/start", at(10_000));
    dshEvent(dir, "dead", 1, "turn/start", at(10_000));
    dshEvent(dir, "dead", 2, "activity", at(20_000));
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    writeRuntimeAgentSnapshot(dir, {
      schemaVersion: 1,
      source: "dsh",
      writerId: "series-test",
      updatedAt: now.toISOString(),
      agents: [
        {
          agentId: "live",
          model: null,
          cwd: "/work/kanbanplus",
          kind: "main",
          status: "running",
          updatedAt: now.toISOString(),
        },
      ],
    });
    const series = readRuntimeSeries(dir, cards, now);
    // The dead session is known through its last activity, then the whole DSH
    // source becomes unknown instead of pretending it stopped at a guessed time.
    expect(series).toContainEqual({
      ts: at(10_000),
      running: { kanbanplus: 2 },
    });
    expect(series).toContainEqual({
      ts: at(20_001),
      running: {},
      missing: true,
    });
    expect(series).toContainEqual({
      ts: at(60_000),
      running: {},
      missing: true,
    });
  });

  it("does not invent a DSH zero when no complete cache exists", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      source: "sampled",
    });
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toEqual([
      { ts: at(0), running: {}, missing: true },
      { ts: at(45_001), running: {}, missing: true },
      { ts: at(60_000), running: {}, missing: true },
    ]);
  });

  it("falls back to sampled DSH counts when the event cache is unavailable", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: { other: 1 },
      dshRunning: { kanbanplus: 1 },
      source: "sampled",
    });
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toEqual([
      { ts: at(0), running: { kanbanplus: 1, other: 1 } },
      { ts: at(45_001), running: {}, missing: true },
      { ts: at(60_000), running: {}, missing: true },
    ]);
  });

  it("invalidates the DSH cache when a shard changes", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      dshRunning: {},
      source: "sampled",
    });
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(0),
      running: {},
    });
    dshEvent(dir, "s1", 1, "turn/start", at(5_000));
    dshEvent(dir, "s1", 2, "turn/end", at(10_000));
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(5_000),
      running: { kanbanplus: 1 },
    });
  });

  it("marks an orphaned turn end unknown instead of inventing a running prefix", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      dshRunning: {},
      source: "sampled",
    });
    dshEvent(dir, "s1", 2, "turn/end", at(10_000));
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    const series = readRuntimeSeries(dir, cards, new Date(at(60_000)));
    expect(series).toContainEqual({ ts: at(0), running: {}, missing: true });
    expect(series).toContainEqual({ ts: at(10_000), running: {} });
  });

  it("keeps activity without a retained turn start unknown", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      dshRunning: {},
      source: "sampled",
    });
    dshEvent(dir, "s1", 5, "activity", at(10_000));
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    const series = readRuntimeSeries(dir, cards, new Date(at(60_000)));
    expect(series).toContainEqual({ ts: at(0), running: {}, missing: true });
    expect(series).toContainEqual({
      ts: at(60_000),
      running: {},
      missing: true,
    });
  });

  it("keeps back-to-back turns continuous", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      dshRunning: {},
      source: "sampled",
    });
    dshEvent(dir, "s1", 1, "turn/start", at(5_000));
    dshEvent(dir, "s1", 2, "turn/end", at(10_000));
    dshEvent(dir, "s1", 3, "turn/start", at(10_000));
    dshEvent(dir, "s1", 4, "turn/end", at(20_000));
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    const series = readRuntimeSeries(dir, cards, new Date(at(60_000)));
    expect(series).toContainEqual({
      ts: at(5_000),
      running: { kanbanplus: 1 },
    });
    expect(series).toContainEqual({
      ts: at(10_000),
      running: { kanbanplus: 1 },
    });
    expect(series).toContainEqual({ ts: at(20_000), running: {} });
  });

  it("uses a live complete host across another host's later dispose", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      dshRunning: {},
      source: "sampled",
    });
    dshEvent(dir, "s1", 1, "turn/start", at(5_000));
    dshEvent(dir, "s1", 2, "turn/end", at(10_000));
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    meta(
      dir,
      {
        schemaVersion: 1,
        complete: true,
        active: false,
        disposed: true,
        pid: process.pid,
        completedAt: at(1),
        retainedFrom: at(-30 * 86_400_000),
        stoppedAt: at(50_000),
      },
      "meta-newer.json",
    );
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(5_000),
      running: { kanbanplus: 1 },
    });
  });

  it("falls back when any live host marker is incomplete", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: { other: 1 },
      dshRunning: { kanbanplus: 1 },
      source: "sampled",
    });
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    meta(
      dir,
      {
        schemaVersion: 1,
        complete: false,
        active: false,
        disposed: false,
        pid: process.pid,
        completedAt: at(1),
        retainedFrom: at(-30 * 86_400_000),
        stoppedAt: at(1),
        gapEndKnown: true,
      },
      "meta-failing.json",
    );
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(0),
      running: { kanbanplus: 1, other: 1 },
    });
  });

  it("falls back when a live host completed backfill but has no listener", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: { other: 1 },
      dshRunning: { kanbanplus: 1 },
      source: "sampled",
    });
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    meta(
      dir,
      {
        schemaVersion: 1,
        complete: true,
        active: false,
        disposed: false,
        pid: process.pid,
        completedAt: at(1),
        retainedFrom: at(-30 * 86_400_000),
        stoppedAt: at(1),
        gapEndKnown: true,
      },
      "meta-no-listener.json",
    );
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(0),
      running: { kanbanplus: 1, other: 1 },
    });
  });

  it("lets a later complete backfill supersede a disposed incomplete host", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: {},
      dshRunning: {},
      source: "sampled",
    });
    dshEvent(dir, "s1", 1, "turn/start", at(5_000));
    dshEvent(dir, "s1", 2, "turn/end", at(10_000));
    meta(
      dir,
      {
        schemaVersion: 1,
        complete: false,
        active: false,
        disposed: true,
        pid: process.pid,
        completedAt: at(1),
        retainedFrom: at(-30 * 86_400_000),
        stoppedAt: at(1),
        gapEndKnown: true,
      },
      "meta-failing.json",
    );
    meta(
      dir,
      {
        schemaVersion: 1,
        complete: true,
        active: true,
        disposed: false,
        pid: process.pid,
        completedAt: at(2),
        retainedFrom: at(-30 * 86_400_000),
      },
      "meta-recovered.json",
    );
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(5_000),
      running: { kanbanplus: 1 },
    });
  });

  it("does not let an earlier backfill supersede a crashed host with unknown gap end", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: { other: 1 },
      dshRunning: { kanbanplus: 1 },
      source: "sampled",
    });
    meta(
      dir,
      {
        schemaVersion: 1,
        complete: false,
        active: false,
        disposed: false,
        gapEndKnown: false,
        pid: 999_999_999,
        completedAt: at(1),
        retainedFrom: at(-30 * 86_400_000),
        stoppedAt: at(1),
      },
      "meta-crashed.json",
    );
    meta(
      dir,
      {
        schemaVersion: 1,
        complete: true,
        active: true,
        disposed: false,
        pid: process.pid,
        completedAt: at(2),
        retainedFrom: at(-30 * 86_400_000),
      },
      "meta-earlier-backfill.json",
    );
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(0),
      running: { kanbanplus: 1, other: 1 },
    });
  });

  it("treats a whole unreadable shard as unavailable instead of empty", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: { other: 1 },
      dshRunning: { kanbanplus: 1 },
      source: "sampled",
    });
    meta(dir, {
      schemaVersion: 1,
      complete: true,
      active: true,
      pid: process.pid,
      completedAt: at(0),
      retainedFrom: at(-30 * 86_400_000),
    });
    const shard = join(
      runtimeHistoryDir(dir),
      "..",
      "runtime-history-dsh",
      "2026-12-24.jsonl",
    );
    mkdirSync(shard, { recursive: true });
    expect(readRuntimeSeries(dir, cards, new Date(at(60_000)))).toContainEqual({
      ts: at(0),
      running: { kanbanplus: 1, other: 1 },
    });
  });

  it("falls back to fresh legacy samples after the sourced sampler stops", () => {
    const dir = freshDir();
    appendRuntimeHistorySample(dir, {
      ts: at(0),
      running: { other: 1 },
      source: "sampled",
    });
    appendRuntimeHistorySample(dir, {
      ts: at(60_000),
      running: { kanbanplus: 2, other: 1 },
    });
    expect(readRuntimeSeries(dir, cards, new Date(at(90_000)))).toContainEqual({
      ts: at(90_000),
      running: { kanbanplus: 2, other: 1 },
    });
  });
});
