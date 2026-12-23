/**
 * Session-scoped runtime telemetry for Pi.
 *
 * Pi 1.7 exposes reliable session, model and turn lifecycle events, but no
 * authoritative child-agent lifecycle. This writer therefore reports exactly
 * one `main` agent per Pi session; guessing at subagents would make the live
 * command center less trustworthy than omitting them.
 */

import type {
  RuntimeAgentSample,
  RuntimeAgentSnapshot,
} from "@wayblink/kanbanplus-telemetry";

export const PI_RUNTIME_SOURCE = "pi";
export const PI_HEARTBEAT_INTERVAL_MS = 15_000;

export interface PiRuntimeModel {
  readonly provider: string;
  readonly id: string;
}

export interface PiRuntimeContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly model?: PiRuntimeModel | null | undefined;
}

export interface PiRuntimeHeartbeatOptions {
  readonly write: (snapshot: RuntimeAgentSnapshot) => void | Promise<void>;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly pid?: number | undefined;
}

export interface PiRuntimeHeartbeat {
  start(ctx: PiRuntimeContext): Promise<void>;
  model(ctx: PiRuntimeContext): Promise<void>;
  turnStart(ctx: PiRuntimeContext): Promise<void>;
  turnEnd(ctx: PiRuntimeContext): Promise<void>;
  settled(ctx: PiRuntimeContext): Promise<void>;
  shutdown(): Promise<void>;
}

interface ActiveSession {
  readonly ctx: PiRuntimeContext;
  status: "running" | "idle";
}

function normalizeContext(ctx: PiRuntimeContext): PiRuntimeContext {
  return {
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    model: ctx.model
      ? { provider: ctx.model.provider, id: ctx.model.id }
      : null,
  };
}

function sampleOf(
  ctx: PiRuntimeContext,
  status: "running" | "idle",
  updatedAt: string,
): RuntimeAgentSample {
  return {
    agentId: ctx.sessionId,
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
    cwd: ctx.cwd,
    kind: "main",
    status,
    updatedAt,
  };
}

function snapshotOf(
  writerId: string,
  agents: readonly RuntimeAgentSample[],
  now: string,
): RuntimeAgentSnapshot {
  return {
    schemaVersion: 1,
    source: PI_RUNTIME_SOURCE,
    writerId,
    updatedAt: now,
    agents,
  };
}

function eventKey(snapshot: RuntimeAgentSnapshot, event: string): string {
  return JSON.stringify({
    event,
    writerId: snapshot.writerId,
    agents: snapshot.agents.map(({ updatedAt: _updatedAt, ...agent }) => agent),
  });
}

/**
 * Create one writer bound to a Pi session. Calls are serialized so a shutdown
 * clear cannot be overtaken by an earlier asynchronous write, and every failure
 * is contained: telemetry must never take down the extension it observes.
 */
export function createPiRuntimeHeartbeat(
  options: PiRuntimeHeartbeatOptions,
): PiRuntimeHeartbeat {
  const now = options.now ?? (() => new Date());
  const pid = options.pid ?? process.pid;
  let active: ActiveSession | null = null;
  let writerId: string | null = null;
  let lastEventKey: string | null = null;
  let queue: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | null = null;
  let lifecycle = 0;

  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // Diagnostics are best-effort too.
    }
  };

  const enqueue = (operation: () => void | Promise<void>): Promise<void> => {
    const result = queue.then(operation);
    queue = result.catch(report);
    return result.catch(report);
  };

  const writeSnapshot = (snapshot: RuntimeAgentSnapshot): Promise<void> =>
    enqueue(() => options.write(snapshot));

  const publish = (force = false, event = "refresh"): Promise<void> => {
    if (active === null || writerId === null) return Promise.resolve();
    const timestamp = now().toISOString();
    const snapshot = snapshotOf(
      writerId,
      [sampleOf(active.ctx, active.status, timestamp)],
      timestamp,
    );
    const key = eventKey(snapshot, event);
    if (!force && key === lastEventKey) return Promise.resolve();
    return writeSnapshot(snapshot).then(() => {
      lastEventKey = key;
    });
  };

  const stopTimer = (): void => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  const startTimer = (): void => {
    if (timer !== null) return;
    timer = setInterval(() => {
      void publish(true);
    }, PI_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
  };

  const clearWriter = (id: string): Promise<void> => {
    const timestamp = now().toISOString();
    return writeSnapshot(snapshotOf(id, [], timestamp));
  };

  const update = (
    ctx: PiRuntimeContext,
    status: "running" | "idle",
    event: string,
  ): Promise<void> => {
    if (active === null || writerId === null) return Promise.resolve();
    if (ctx.sessionId !== active.ctx.sessionId) return Promise.resolve();
    active = { ctx: normalizeContext(ctx), status };
    return publish(false, event);
  };

  return {
    async start(ctx) {
      const generation = ++lifecycle;
      const normalized = normalizeContext(ctx);
      const nextWriterId = `pi:${pid}:${normalized.sessionId}`;
      if (active !== null && writerId !== null && writerId !== nextWriterId) {
        const previousWriterId = writerId;
        active = null;
        writerId = null;
        lastEventKey = null;
        await clearWriter(previousWriterId);
        if (generation !== lifecycle) return;
      }
      active = { ctx: normalized, status: "idle" };
      writerId = nextWriterId;
      startTimer();
      await publish(false, "start");
    },

    model(ctx) {
      if (active === null) return Promise.resolve();
      return update(ctx, active.status, "model");
    },

    turnStart(ctx) {
      return update(ctx, "running", "turn-start");
    },

    turnEnd(ctx) {
      // Pi may immediately start another turn for tool results, retries or a
      // queued follow-up. `agent_settled` is the official final-idle signal.
      return update(ctx, "running", "turn-end");
    },

    settled(ctx) {
      return update(ctx, "idle", "settled");
    },

    async shutdown() {
      lifecycle += 1;
      stopTimer();
      const id = writerId;
      active = null;
      writerId = null;
      lastEventKey = null;
      if (id !== null) await clearWriter(id);
    },
  };
}
