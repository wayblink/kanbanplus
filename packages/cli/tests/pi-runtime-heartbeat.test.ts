import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeAgentSnapshot } from "@wayblink/kanbanplus-telemetry";
import {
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
});

describe("Pi runtime heartbeat CLI fallback", () => {
  it("builds the full heartbeat contract for one running agent", () => {
    expect(buildHeartbeatCliArgs(snapshot(), "/tmp/board")).toEqual([
      "heartbeat",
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

  it("runs the CLI with a short timeout and stays silent when it fails", async () => {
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

    exec.mockRejectedValueOnce(new Error("ETIMEDOUT"));
    await expect(write(snapshot({ agents: [] }))).resolves.toBeUndefined();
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

  it("returns to idle on agent_end alone and deduplicates the later settled signal", async () => {
    const host = createRuntimeHost();
    const write = vi.fn<(snapshot: RuntimeAgentSnapshot) => void>();
    registerPiRuntimeHeartbeat(host.on, {
      write,
      context: toRuntimeContext,
      pid: 42,
    });

    await host.emit("session_start");
    await host.emit("agent_start");
    await host.emit("turn_start");
    await host.emit("turn_end");
    await host.emit("agent_end");

    const statuses = write.mock.calls.map(([value]) => value.agents[0]?.status);
    expect(statuses).toEqual(["idle", "running", "running", "idle"]);

    const idleWrites = write.mock.calls.length;
    await host.emit("agent_settled");
    expect(write).toHaveBeenCalledTimes(idleWrites);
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

  it("logs the first failure, then resets the latch after a successful write", async () => {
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
    expect(onError).toHaveBeenCalledTimes(2);
    await host.emit("session_shutdown");
  });
});
