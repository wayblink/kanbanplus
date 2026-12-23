import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeAgentSnapshot } from "@wayblink/kanbanplus-telemetry";
import {
  PI_HEARTBEAT_INTERVAL_MS,
  PI_RUNTIME_SOURCE,
  createPiRuntimeHeartbeat,
  type PiRuntimeContext,
} from "../../pi/extensions/using-kanban/runtime-heartbeat.js";

const context = (
  overrides: Partial<PiRuntimeContext> = {},
): PiRuntimeContext => ({
  sessionId: "session-a",
  cwd: "/work/repo",
  model: { provider: "anthropic", id: "claude-sonnet-4" },
  ...overrides,
});

afterEach(() => {
  vi.useRealTimers();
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
