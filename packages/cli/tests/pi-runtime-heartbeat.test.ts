import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readRuntimeAgentsSnapshot,
  runtimeSnapshotPath,
  type RuntimeAgentSnapshot,
} from "@wayblink/kanbanplus-telemetry";
import {
  PI_HEARTBEAT_AGENT_END_SETTLE_DELAY_MS,
  PI_HEARTBEAT_CLI_TIMEOUT_MS,
  PI_HEARTBEAT_INTERVAL_MS,
  PI_RUNTIME_SOURCE,
  buildHeartbeatCliArgs,
  createPiRuntimeCliFallbackWriter,
  createPiRuntimeHeartbeat,
  createPiRuntimeSnapshotWriter,
  registerPiRuntimeHeartbeat,
  type PiRuntimeCliExecutor,
  type PiRuntimeContext,
  type PiRuntimeEventContext,
  type PiRuntimeEventName,
  type PiRuntimeEventHandler,
} from "../../pi/extensions/using-kanban/runtime-heartbeat.js";

const context = (
  overrides: Partial<PiRuntimeContext> = {},
): PiRuntimeContext => ({
  sessionId: "session-a",
  cwd: "/work/repo",
  model: { provider: "anthropic", id: "claude-sonnet-4" },
  ...overrides,
});

const runningAgent = {
  agentId: "session-a",
  model: "anthropic/claude-sonnet-4",
  cwd: "/work/repo",
  kind: "main" as const,
  status: "running" as const,
  updatedAt: "2026-12-23T00:00:00.000Z",
};

const snapshot = (
  overrides: Partial<RuntimeAgentSnapshot> = {},
): RuntimeAgentSnapshot => ({
  schemaVersion: 1,
  source: PI_RUNTIME_SOURCE,
  writerId: "pi:42:session-a",
  updatedAt: "2026-12-23T00:00:00.000Z",
  agents: [runningAgent],
  ...overrides,
});

const runtimeEventContext = (
  overrides: Partial<PiRuntimeEventContext> = {},
): PiRuntimeEventContext => ({
  sessionManager: { getSessionId: () => "session-a" },
  cwd: "/work/repo",
  model: { provider: "anthropic", id: "claude-sonnet-4" },
  ...overrides,
});

const toRuntimeContext = (ctx: PiRuntimeEventContext): PiRuntimeContext => ({
  sessionId: ctx.sessionManager.getSessionId(),
  cwd: ctx.cwd,
  model: ctx.model ?? null,
  isIdle: ctx.isIdle,
});

const createRuntimeHost = () => {
  const handlers = new Map<string, PiRuntimeEventHandler[]>();
  const events: PiRuntimeEventName[] = [];
  const on = (event: PiRuntimeEventName, handler: PiRuntimeEventHandler) => {
    events.push(event);
    handlers.set(event, [...(handlers.get(event) ?? []), handler]);
  };
  const emit = async (
    event: PiRuntimeEventName,
    ctx: PiRuntimeEventContext = runtimeEventContext(),
  ): Promise<void> => {
    for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
  };
  return { on, emit, events };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Pi runtime heartbeat", () => {
  it("maps session and turn lifecycle to idle/running without treating turn_end as final idle", async () => {
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });

    await heartbeat.start(context());
    await heartbeat.turnStart(context());
    await heartbeat.turnEnd(context());
    await heartbeat.settled(context());

    const snapshots = write.mock.calls.map(([snapshot]) => snapshot);
    expect(snapshots.map((snapshot) => snapshot.agents[0]?.status)).toEqual([
      "idle",
      "running",
      "running",
      "idle",
    ]);
    expect(
      snapshots.every((snapshot) => snapshot.source === PI_RUNTIME_SOURCE),
    ).toBe(true);
    expect(
      snapshots.every((snapshot) => snapshot.agents[0]?.kind === "main"),
    ).toBe(true);
    expect(snapshots[0]?.agents[0]).toMatchObject({
      agentId: "session-a",
      model: "anthropic/claude-sonnet-4",
      cwd: "/work/repo",
    });
    await heartbeat.shutdown();
  });

  it("updates the model while preserving the current running/idle state", async () => {
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });

    await heartbeat.start(context());
    await heartbeat.turnStart(context());
    await heartbeat.model(
      context({ model: { provider: "openai", id: "gpt-5" } }),
    );
    await heartbeat.settled(context({ model: null }));

    const snapshots = write.mock.calls.map(([snapshot]) => snapshot);
    expect(snapshots[2]?.agents[0]).toMatchObject({
      model: "openai/gpt-5",
      status: "running",
    });
    expect(snapshots[3]?.agents[0]).toMatchObject({
      model: null,
      status: "idle",
    });
    expect(new Set(snapshots.map((snapshot) => snapshot.writerId)).size).toBe(
      1,
    );
    await heartbeat.shutdown();
  });

  it("keeps duplicate lifecycle events idempotent", async () => {
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });

    await heartbeat.start(context());
    await heartbeat.start(context());
    await heartbeat.turnStart(context());
    await heartbeat.turnStart(context());
    await heartbeat.turnEnd(context());
    await heartbeat.turnEnd(context());

    expect(write).toHaveBeenCalledTimes(3);
    await heartbeat.shutdown();
  });

  it("swallows heartbeat failures and remains usable for later events", async () => {
    const failure = new Error("disk full");
    const write = vi
      .fn<(snapshot: RuntimeAgentSnapshot) => void>()
      .mockImplementationOnce(() => {
        throw failure;
      });
    const onError = vi.fn();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      onError,
      pid: 42,
    });

    await expect(heartbeat.start(context())).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(failure);
    await expect(heartbeat.turnStart(context())).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0].agents[0]?.status).toBe("running");
    await heartbeat.shutdown();
  });

  it("reserves an event key before queueing so concurrent duplicates write once", async () => {
    let release: (() => void) | undefined;
    const write =
      vi.fn<(snapshot: RuntimeAgentSnapshot) => void | Promise<void>>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });
    await heartbeat.start(context());
    write.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const first = heartbeat.turnStart(context());
    const duplicate = heartbeat.turnStart(context());
    await duplicate;
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    release?.();
    await first;
    expect(write).toHaveBeenCalledTimes(2);
    await heartbeat.shutdown();
  });

  it("rolls back the pending reservation when a write fails so the event can retry", async () => {
    let rejectWrite: ((error: Error) => void) | undefined;
    const write =
      vi.fn<(snapshot: RuntimeAgentSnapshot) => void | Promise<void>>();
    const onError = vi.fn();
    const heartbeat = createPiRuntimeHeartbeat({ write, onError, pid: 42 });
    await heartbeat.start(context());
    write.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectWrite = reject;
        }),
    );

    const first = heartbeat.turnStart(context());
    const duplicate = heartbeat.turnStart(context());
    await duplicate;
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    rejectWrite?.(new Error("disk full"));
    await first;
    expect(onError).toHaveBeenCalledTimes(1);

    await heartbeat.turnStart(context());
    expect(write).toHaveBeenCalledTimes(3);
    expect(write.mock.calls[2]?.[0].agents[0]?.status).toBe("running");
    await heartbeat.shutdown();
  });

  it("bounds a stuck write and keeps serving later events", async () => {
    const onError = vi.fn();
    const write = vi
      .fn<(snapshot: RuntimeAgentSnapshot) => void | Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>(() => {}));
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      onError,
      pid: 42,
      writeTimeoutMs: 25,
    });

    await heartbeat.start(context());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain("timed out");
    await heartbeat.turnStart(context());
    expect(write).toHaveBeenCalledTimes(2);
    await heartbeat.shutdown();
  });

  it("bounds shutdown when the clear write never settles", async () => {
    const write = vi
      .fn<(snapshot: RuntimeAgentSnapshot) => void | Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>(() => {}));
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      pid: 42,
      shutdownTimeoutMs: 25,
    });

    await heartbeat.start(context());
    const started = Date.now();
    await expect(heartbeat.shutdown()).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("clears the writer on shutdown and stops periodic refreshes", async () => {
    vi.useFakeTimers();
    let now = new Date("2026-12-23T00:00:00.000Z");
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      now: () => now,
      pid: 42,
    });

    await heartbeat.start(context());
    now = new Date("2026-12-23T00:00:15.000Z");
    await vi.advanceTimersByTimeAsync(PI_HEARTBEAT_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0].updatedAt).toBe(now.toISOString());

    await heartbeat.shutdown();
    expect(write.mock.calls[2]?.[0]).toMatchObject({
      writerId: "pi:42:session-a",
      agents: [],
    });
    await heartbeat.shutdown();
    await vi.advanceTimersByTimeAsync(PI_HEARTBEAT_INTERVAL_MS * 2);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it("keeps writer ids stable per session and isolates multiple sessions", async () => {
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });

    await heartbeat.start(context());
    await heartbeat.turnStart(context());
    await heartbeat.start(context({ sessionId: "session-b" }));

    const snapshots = write.mock.calls.map(([snapshot]) => snapshot);
    expect(snapshots[0]?.writerId).toBe("pi:42:session-a");
    expect(snapshots[1]?.writerId).toBe("pi:42:session-a");
    expect(snapshots[2]).toMatchObject({
      writerId: "pi:42:session-a",
      agents: [],
    });
    expect(snapshots[3]).toMatchObject({
      writerId: "pi:42:session-b",
      agents: [{ agentId: "session-b", kind: "main" }],
    });
    await heartbeat.shutdown();
  });

  it("does not resurrect a replacement session after shutdown races its clear", async () => {
    let finishClear = () => {};
    const write = vi
      .fn<(snapshot: RuntimeAgentSnapshot) => void | Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishClear = resolve;
          }),
      );
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });

    await heartbeat.start(context());
    const replacement = heartbeat.start(context({ sessionId: "session-b" }));
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    await heartbeat.shutdown();
    finishClear();
    await replacement;

    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0]).toMatchObject({
      writerId: "pi:42:session-a",
      agents: [],
    });
  });

  it("does not report idle from agent_end while Pi 1.7 is still retrying or compacting", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      pid: 42,
      agentEndSettleDelayMs: 50,
    });
    let idle = false;
    const ctx = context({ isIdle: () => idle });

    await heartbeat.start(ctx);
    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);
    await vi.advanceTimersByTimeAsync(50);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0].agents[0]?.status).toBe("running");

    idle = true;
    await heartbeat.settled(ctx);
    expect(write).toHaveBeenCalledTimes(3);
    expect(write.mock.calls[2]?.[0].agents[0]?.status).toBe("idle");
    await heartbeat.shutdown();
  });

  it("cancels the delayed agent_end confirmation when the agent or a turn starts again", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });
    const ctx = context();

    await heartbeat.start(ctx);
    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);
    await heartbeat.agentStart(ctx);
    await vi.advanceTimersByTimeAsync(100);
    expect(write.mock.calls.map(([value]) => value.agents[0]?.status)).toEqual([
      "idle",
      "running",
    ]);

    await heartbeat.agentEnd(ctx);
    await heartbeat.turnStart(ctx);
    await vi.advanceTimersByTimeAsync(100);
    expect(write.mock.calls.map(([value]) => value.agents[0]?.status)).toEqual([
      "idle",
      "running",
    ]);
    await heartbeat.shutdown();
  });

  it("keeps confirming idle on an old Pi without agent_settled until isIdle reports true", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      pid: 42,
      agentEndSettleDelayMs: 50,
    });
    let idle = false;
    let probes = 0;
    const ctx = context({
      isIdle: () => {
        probes += 1;
        return idle;
      },
    });
    const statuses = () =>
      write.mock.calls.map(([value]) => value.agents[0]?.status);

    await heartbeat.start(ctx);
    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);

    await vi.advanceTimersByTimeAsync(50);
    expect(probes).toBe(1);
    expect(statuses()).toEqual(["idle", "running"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(probes).toBe(2);
    expect(statuses()).toEqual(["idle", "running"]);

    idle = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(probes).toBe(3);
    expect(statuses()).toEqual(["idle", "running", "idle"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probes).toBe(3);
    expect(write).toHaveBeenCalledTimes(3);
    await heartbeat.shutdown();
  });

  it("caps the old-Pi confirmation backoff at one second", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      pid: 42,
      agentEndSettleDelayMs: 50,
    });
    let idle = false;
    const probeTimes: number[] = [];
    const ctx = context({
      isIdle: () => {
        probeTimes.push(Date.now());
        return idle;
      },
    });

    await heartbeat.start(ctx);
    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);
    await vi.advanceTimersByTimeAsync(5_000);

    const gaps = probeTimes
      .slice(1)
      .map((time, index) => time - (probeTimes[index] ?? 0));
    expect(gaps).toEqual([100, 200, 400, 800, 1_000, 1_000, 1_000]);

    idle = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeTimes).toHaveLength(9);
    expect(write.mock.calls.at(-1)?.[0].agents[0]?.status).toBe("idle");
    await heartbeat.shutdown();
  });

  it("keeps the latest model when a delayed agent_end confirmation writes idle", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      pid: 42,
      agentEndSettleDelayMs: 50,
    });
    const original = context({ isIdle: () => true });
    const updated = context({
      model: { provider: "openai", id: "gpt-5" },
      isIdle: () => true,
    });

    await heartbeat.start(original);
    await heartbeat.agentStart(original);
    await heartbeat.agentEnd(original);
    await heartbeat.model(updated);
    await vi.advanceTimersByTimeAsync(50);

    expect(write.mock.calls.at(-1)?.[0].agents[0]).toMatchObject({
      model: "openai/gpt-5",
      status: "idle",
    });
    await heartbeat.shutdown();
  });

  it("cancels the old-Pi confirmation loop when an agent starts again", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      pid: 42,
      agentEndSettleDelayMs: 50,
    });
    let idle = false;
    let probes = 0;
    const ctx = context({
      isIdle: () => {
        probes += 1;
        return idle;
      },
    });

    await heartbeat.start(ctx);
    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);
    await vi.advanceTimersByTimeAsync(50);
    expect(probes).toBe(1);
    // One periodic heartbeat plus one pending confirmation retry.
    expect(vi.getTimerCount()).toBe(2);

    await heartbeat.agentStart(ctx);
    expect(vi.getTimerCount()).toBe(1);
    idle = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probes).toBe(1);
    expect(write).toHaveBeenCalledTimes(2);
    await heartbeat.shutdown();
  });

  it("cancels the old-Pi confirmation loop on shutdown", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      pid: 42,
      agentEndSettleDelayMs: 50,
    });
    let idle = false;
    let probes = 0;
    const ctx = context({
      isIdle: () => {
        probes += 1;
        return idle;
      },
    });

    await heartbeat.start(ctx);
    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);
    await vi.advanceTimersByTimeAsync(50);
    expect(probes).toBe(1);
    expect(vi.getTimerCount()).toBe(2);

    await heartbeat.shutdown();
    expect(vi.getTimerCount()).toBe(0);
    idle = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probes).toBe(1);
    expect(write).toHaveBeenCalledTimes(3);
    expect(write.mock.calls[2]?.[0].agents).toEqual([]);
  });

  it.each([
    ["a Pi before 0.31 with no isIdle", context()],
    [
      "a Pi 1.7 context whose isIdle returns true",
      context({ isIdle: () => true }),
    ],
  ])(
    "falls back to idle after the agent_end delay on %s",
    async (_label, ctx) => {
      vi.useFakeTimers();
      const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
      const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });

      await heartbeat.start(ctx);
      await heartbeat.agentStart(ctx);
      await heartbeat.agentEnd(ctx);
      expect(write).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(49);
      expect(write).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(write).toHaveBeenCalledTimes(3);
      expect(write.mock.calls[2]?.[0].agents[0]?.status).toBe("idle");
      await heartbeat.shutdown();
    },
  );

  it("writes idle once when agent_end and agent_settled both arrive", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });
    const ctx = context();
    const statuses = () =>
      write.mock.calls.map(([value]) => value.agents[0]?.status);

    await heartbeat.start(ctx);
    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);
    await heartbeat.settled(ctx);
    expect(statuses()).toEqual(["idle", "running", "idle"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(write).toHaveBeenCalledTimes(3);

    await heartbeat.agentStart(ctx);
    await heartbeat.agentEnd(ctx);
    await vi.advanceTimersByTimeAsync(50);
    expect(statuses()).toEqual(["idle", "running", "idle", "running", "idle"]);
    await heartbeat.settled(ctx);
    expect(write).toHaveBeenCalledTimes(5);
    await heartbeat.shutdown();
  });

  it("keeps the final running state when running→idle→running overlaps an in-flight write", async () => {
    const write =
      vi.fn<(snapshot: RuntimeAgentSnapshot) => void | Promise<void>>();
    const heartbeat = createPiRuntimeHeartbeat({ write, pid: 42 });
    await heartbeat.start(context());
    let release: (() => void) | undefined;
    write.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const firstRunning = heartbeat.agentStart(context());
    const idle = heartbeat.settled(context());
    const secondRunning = heartbeat.turnStart(context());
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    release?.();
    await Promise.all([firstRunning, idle, secondRunning]);

    expect(write.mock.calls.map(([value]) => value.agents[0]?.status)).toEqual([
      "idle",
      "running",
      "idle",
      "running",
    ]);
    await heartbeat.shutdown();
  });
});

describe("Pi runtime heartbeat CLI fallback", () => {
  it("builds the full heartbeat contract for one running agent", () => {
    expect(buildHeartbeatCliArgs(snapshot(), "/tmp/board")).toEqual([
      "heartbeat",
      "--server=",
      "--writer-id",
      "pi:42:session-a",
      "--source",
      "pi",
      "--agent-id",
      "session-a",
      "--kind",
      "main",
      "--status",
      "running",
      "--model",
      "anthropic/claude-sonnet-4",
      "--cwd",
      "/work/repo",
      "--dir",
      "/tmp/board",
    ]);
  });

  it("omits --model when the agent has none", () => {
    const args = buildHeartbeatCliArgs(
      snapshot({ agents: [{ ...runningAgent, model: null }] }),
    );
    expect(args).not.toContain("--model");
    expect(args).toContain("--cwd");
  });

  it("uses clear mode without agent flags when there are no agents", () => {
    const args = buildHeartbeatCliArgs(snapshot({ agents: [] }), "/tmp/board");
    expect(args).toEqual([
      "heartbeat",
      "--server=",
      "--writer-id",
      "pi:42:session-a",
      "--source",
      "pi",
      "--clear=true",
      "--dir",
      "/tmp/board",
    ]);
    expect(args).not.toContain("--agent-id");
    expect(args).not.toContain("--agents-json");
  });

  it("uses --agents-json when a snapshot carries several agents", () => {
    const agents = [
      runningAgent,
      { ...runningAgent, agentId: "child", kind: "subagent" as const },
    ];
    const args = buildHeartbeatCliArgs(snapshot({ agents }));
    const index = args.indexOf("--agents-json");
    expect(index).toBeGreaterThan(-1);
    expect(JSON.parse(args[index + 1] ?? "")).toEqual(agents);
  });

  it("runs the CLI with a short timeout and propagates its failures", async () => {
    const exec = vi.fn<PiRuntimeCliExecutor>().mockResolvedValue(undefined);
    const write = createPiRuntimeCliFallbackWriter({
      bin: () => "/nowhere/ukb",
      dir: () => "/tmp/board",
      exec,
    });

    await expect(write(snapshot())).resolves.toBeUndefined();
    expect(exec).toHaveBeenCalledWith(
      "/nowhere/ukb",
      buildHeartbeatCliArgs(snapshot(), "/tmp/board"),
      { timeoutMs: PI_HEARTBEAT_CLI_TIMEOUT_MS },
    );
    expect(PI_HEARTBEAT_CLI_TIMEOUT_MS).toBeLessThanOrEqual(5000);

    const timedOut = new Error("ETIMEDOUT");
    exec.mockRejectedValueOnce(timedOut);
    await expect(write(snapshot({ agents: [] }))).rejects.toBe(timedOut);
  });

  it("turns a failing CLI fallback into onError without throwing out of the heartbeat", async () => {
    vi.useFakeTimers();
    const failure = new Error(
      "a local-only command cannot use a remote transport",
    );
    const onError = vi.fn();
    const write = createPiRuntimeCliFallbackWriter({
      bin: () => "/nowhere/ukb",
      dir: () => "/tmp/board",
      exec: vi.fn<PiRuntimeCliExecutor>().mockRejectedValue(failure),
    });
    const heartbeat = createPiRuntimeHeartbeat({
      write,
      onError,
      pid: 42,
    });

    await expect(heartbeat.start(context())).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(failure);
    await expect(heartbeat.agentStart(context())).resolves.toBeUndefined();
    await heartbeat.agentEnd(context());
    await vi.advanceTimersByTimeAsync(50);
    await expect(heartbeat.shutdown()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips execution when no CLI is available", async () => {
    const exec = vi.fn<PiRuntimeCliExecutor>();
    const write = createPiRuntimeCliFallbackWriter({
      bin: () => null,
      dir: () => "/tmp/board",
      exec,
    });

    await expect(write(snapshot())).resolves.toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("Pi runtime snapshot writer", () => {
  it("falls back to the CLI heartbeat when the shared telemetry package cannot load", async () => {
    const fallback = vi
      .fn<(snapshot: RuntimeAgentSnapshot) => Promise<void>>()
      .mockResolvedValue(undefined);
    const write = createPiRuntimeSnapshotWriter({
      dir: () => "/tmp/board",
      importTelemetry: () =>
        Promise.reject(
          new Error("Cannot find package '@wayblink/kanbanplus-telemetry'"),
        ),
      fallback,
    });

    await expect(write(snapshot())).resolves.toBeUndefined();
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith(snapshot());
  });

  it("uses the shared telemetry writer when it loads", async () => {
    const writeRuntimeAgentSnapshot = vi.fn();
    const fallback = vi.fn<(snapshot: RuntimeAgentSnapshot) => Promise<void>>();
    const write = createPiRuntimeSnapshotWriter({
      dir: () => "/tmp/board",
      importTelemetry: async () => ({ writeRuntimeAgentSnapshot }),
      fallback,
    });

    const value = snapshot();
    await write(value);
    expect(writeRuntimeAgentSnapshot).toHaveBeenCalledWith("/tmp/board", value);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("surfaces a shared writer failure instead of hiding it behind the fallback", async () => {
    const failure = new Error("disk full");
    const fallback = vi.fn<(snapshot: RuntimeAgentSnapshot) => Promise<void>>();
    const write = createPiRuntimeSnapshotWriter({
      dir: () => "/tmp/board",
      importTelemetry: async () => ({
        writeRuntimeAgentSnapshot: () => {
          throw failure;
        },
      }),
      fallback,
    });

    await expect(write(snapshot())).rejects.toBe(failure);
    expect(fallback).not.toHaveBeenCalled();
  });
});

describe("Pi runtime heartbeat wiring", () => {
  it("registers every lifecycle event directly, including both final-idle signals", () => {
    const host = createRuntimeHost();
    registerPiRuntimeHeartbeat(host.on, {
      write: vi.fn<(snapshot: RuntimeAgentSnapshot) => void>(),
      context: toRuntimeContext,
      pid: 42,
    });

    expect(host.events).toEqual([
      "session_start",
      "model_select",
      "agent_start",
      "turn_start",
      "turn_end",
      "agent_end",
      "agent_settled",
      "session_shutdown",
    ]);
  });

  it("returns to idle after the agent_end confirmation and deduplicates the later settled signal", async () => {
    vi.useFakeTimers();
    const host = createRuntimeHost();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    registerPiRuntimeHeartbeat(host.on, {
      write,
      context: toRuntimeContext,
      pid: 42,
      agentEndSettleDelayMs: 50,
    });

    await host.emit("session_start");
    await host.emit("agent_start");
    await host.emit("turn_start");
    await host.emit("turn_end");
    await host.emit("agent_end");

    const statuses = write.mock.calls.map(([value]) => value.agents[0]?.status);
    expect(statuses).toEqual(["idle", "running", "running"]);
    await vi.advanceTimersByTimeAsync(50);
    expect(write.mock.calls.map(([value]) => value.agents[0]?.status)).toEqual([
      "idle",
      "running",
      "running",
      "idle",
    ]);

    const idleWrites = write.mock.calls.length;
    await host.emit("agent_settled");
    expect(write).toHaveBeenCalledTimes(idleWrites);
    await host.emit("session_shutdown");
  });

  it("waits for settled when the Pi 1.7 context is still busy after agent_end", async () => {
    vi.useFakeTimers();
    const host = createRuntimeHost();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    registerPiRuntimeHeartbeat(host.on, {
      write,
      context: toRuntimeContext,
      pid: 42,
    });

    await host.emit(
      "session_start",
      runtimeEventContext({ isIdle: () => false }),
    );
    await host.emit(
      "agent_start",
      runtimeEventContext({ isIdle: () => false }),
    );
    await host.emit("agent_end", runtimeEventContext({ isIdle: () => false }));
    await vi.advanceTimersByTimeAsync(100);
    expect(write.mock.calls.map(([value]) => value.agents[0]?.status)).toEqual([
      "idle",
      "running",
    ]);

    await host.emit(
      "agent_settled",
      runtimeEventContext({ isIdle: () => true }),
    );
    expect(write.mock.calls.map(([value]) => value.agents[0]?.status)).toEqual([
      "idle",
      "running",
      "idle",
    ]);
    await host.emit("session_shutdown");
  });

  it("unrefs the periodic heartbeat timer so it cannot hold Pi open", async () => {
    vi.useFakeTimers();
    const originalSetInterval = globalThis.setInterval;
    const unref = vi.fn();
    vi.spyOn(globalThis, "setInterval").mockImplementation(((
      handler: Parameters<typeof setInterval>[0],
      timeout?: number,
    ) => {
      const handle = originalSetInterval(handler, timeout);
      const realUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unref();
        realUnref?.();
        return handle;
      };
      return handle;
    }) as typeof setInterval);
    const host = createRuntimeHost();
    registerPiRuntimeHeartbeat(host.on, {
      write: vi.fn<(snapshot: RuntimeAgentSnapshot) => void>(),
      context: toRuntimeContext,
      pid: 42,
    });

    await host.emit("session_start");
    expect(unref).toHaveBeenCalledTimes(1);
    await host.emit("session_shutdown");
  });

  it("unrefs the agent_end confirmation timer so it cannot hold Pi open", async () => {
    vi.useFakeTimers();
    const originalSetTimeout = globalThis.setTimeout;
    const unref = vi.fn();
    const delays: Array<number | undefined> = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: Parameters<typeof setTimeout>[0],
      timeout?: number,
    ) => {
      delays.push(timeout);
      const handle = originalSetTimeout(handler, timeout);
      const realUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unref();
        realUnref?.();
        return handle;
      };
      return handle;
    }) as typeof setTimeout);
    const host = createRuntimeHost();
    registerPiRuntimeHeartbeat(host.on, {
      write: vi.fn<(snapshot: RuntimeAgentSnapshot) => void>(),
      context: toRuntimeContext,
      pid: 42,
    });

    await host.emit("session_start");
    await host.emit("agent_start");
    const unrefsBeforeAgentEnd = unref.mock.calls.length;
    await host.emit("agent_end");
    expect(unref.mock.calls.length).toBe(unrefsBeforeAgentEnd + 1);
    expect(delays.at(-1)).toBe(PI_HEARTBEAT_AGENT_END_SETTLE_DELAY_MS);
    await vi.advanceTimersByTimeAsync(50);
    await host.emit("session_shutdown");
  });

  it("logs the first failure, then resets the latch after a successful write", async () => {
    vi.useFakeTimers();
    const host = createRuntimeHost();
    let failing = true;
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>(() => {
      if (failing) throw new Error("disk full");
    });
    const onError = vi.fn();
    registerPiRuntimeHeartbeat(host.on, {
      write,
      context: toRuntimeContext,
      onError,
      pid: 42,
    });

    await host.emit("session_start");
    expect(onError).toHaveBeenCalledTimes(1);
    await host.emit("agent_start");
    expect(onError).toHaveBeenCalledTimes(1);

    failing = false;
    await host.emit("turn_end");
    failing = true;
    await host.emit("agent_end");
    await vi.advanceTimersByTimeAsync(50);
    expect(onError).toHaveBeenCalledTimes(2);
    await host.emit("session_shutdown");
  });
});

describe("Pi runtime heartbeat CLI fallback with the real executable", () => {
  const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
  let dir: string | undefined;
  const previousServer = process.env.UKB_SERVER;

  afterEach(() => {
    if (previousServer === undefined) delete process.env.UKB_SERVER;
    else process.env.UKB_SERVER = previousServer;
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("forces the local transport so heartbeat and clear succeed while UKB_SERVER is set", async () => {
    dir = mkdtempSync(join(tmpdir(), "ukb-pi-heartbeat-"));
    const boardDir = dir;
    process.env.UKB_SERVER = "http://127.0.0.1:9999";
    const write = createPiRuntimeCliFallbackWriter({
      bin: () => bin,
      dir: () => boardDir,
      timeoutMs: 10_000,
    });

    await write(snapshot());
    const written = JSON.parse(
      readFileSync(runtimeSnapshotPath(boardDir, "pi:42:session-a"), "utf8"),
    ) as RuntimeAgentSnapshot;
    expect(written).toMatchObject({
      source: "pi",
      writerId: "pi:42:session-a",
      agents: [
        {
          agentId: "session-a",
          kind: "main",
          status: "running",
          cwd: "/work/repo",
        },
      ],
    });
    const running = readRuntimeAgentsSnapshot(boardDir);
    expect(running.state).toBe("ok");
    expect(running.agents).toEqual([
      expect.objectContaining({ id: "session-a", status: "running" }),
    ]);

    await write(snapshot({ agents: [] }));
    expect(
      JSON.parse(
        readFileSync(runtimeSnapshotPath(boardDir, "pi:42:session-a"), "utf8"),
      ),
    ).toMatchObject({ writerId: "pi:42:session-a", agents: [] });
    expect(readRuntimeAgentsSnapshot(boardDir)).toMatchObject({
      state: "empty",
      agents: [],
    });
  });
});
