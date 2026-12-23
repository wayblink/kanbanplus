/**
 * Session-scoped runtime telemetry for Pi.
 *
 * Pi 1.7 exposes reliable session, model and turn lifecycle events, but no
 * authoritative child-agent lifecycle. This writer therefore reports exactly
 * one `main` agent per Pi session; guessing at subagents would make the live
 * command center less trustworthy than omitting them.
 *
 * The shared telemetry package is the preferred snapshot sink. A Pi install
 * can still be older than that package, or the package can fail to resolve; the
 * CLI `heartbeat` verb writes the exact same protocol, so this module also
 * provides that fallback instead of leaving the session absent from runtime
 * presence. Both implementations stay behind one argument contract and are
 * injectable so tests never need a real CLI or Pi host.
 */

import { execFile } from "node:child_process";
import type {
  RuntimeAgentSample,
  RuntimeAgentSnapshot,
} from "@wayblink/kanbanplus-telemetry";

export const PI_RUNTIME_SOURCE = "pi";
export const PI_HEARTBEAT_INTERVAL_MS = 15_000;
/**
 * How long `agent_end` waits before reporting idle. Retries, compaction or a
 * queued continuation may follow `agent_end`; while `isIdle()` says the agent
 * is still busy, confirmation backs off exponentially up to this cap. Pi
 * 0.31+ exposes `isIdle()`, but only Pi 0.80.4+ emits `agent_settled`, so older
 * hosts need this confirmation loop to reach idle once they become idle.
 */
export const PI_HEARTBEAT_AGENT_END_SETTLE_DELAY_MS = 50;
const PI_HEARTBEAT_AGENT_END_MAX_SETTLE_DELAY_MS = 1_000;
/** Short cap for a CLI fallback invocation, so a stuck process cannot pile up. */
export const PI_HEARTBEAT_CLI_TIMEOUT_MS = 3_000;
/** A single snapshot write (including a fallback CLI run) must not block Pi. */
export const PI_HEARTBEAT_WRITE_TIMEOUT_MS = 4_000;
/** Shutdown waits a little longer than one write, then gives up regardless. */
export const PI_HEARTBEAT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface PiRuntimeModel {
  readonly provider: string;
  readonly id: string;
}

export interface PiRuntimeContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly model?: PiRuntimeModel | null | undefined;
  /** Pi 0.31+; true when the agent is not streaming. */
  readonly isIdle?: (() => boolean) | undefined;
}

export interface PiRuntimeHeartbeatOptions {
  readonly write: (snapshot: RuntimeAgentSnapshot) => void | Promise<void>;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly pid?: number | undefined;
  readonly writeTimeoutMs?: number | undefined;
  readonly shutdownTimeoutMs?: number | undefined;
  readonly agentEndSettleDelayMs?: number | undefined;
}

export interface PiRuntimeHeartbeat {
  start(ctx: PiRuntimeContext): Promise<void>;
  model(ctx: PiRuntimeContext): Promise<void>;
  agentStart(ctx: PiRuntimeContext): Promise<void>;
  turnStart(ctx: PiRuntimeContext): Promise<void>;
  turnEnd(ctx: PiRuntimeContext): Promise<void>;
  agentEnd(ctx: PiRuntimeContext): Promise<void>;
  settled(ctx: PiRuntimeContext): Promise<void>;
  shutdown(): Promise<void>;
}

/** The slice of a Pi context that this module observes. */
export interface PiRuntimeEventContext {
  readonly cwd: string;
  readonly sessionManager: { readonly getSessionId: () => string };
  readonly model?: PiRuntimeModel | null | undefined;
  readonly isIdle?: (() => boolean) | undefined;
}

export type PiRuntimeEventName =
  | "session_start"
  | "session_shutdown"
  | "model_select"
  | "agent_start"
  | "turn_start"
  | "turn_end"
  | "agent_end"
  | "agent_settled";

export type PiRuntimeEventHandler = (
  event: unknown,
  ctx: PiRuntimeEventContext,
) => void | Promise<void>;

export type PiRuntimeEventRegistrar = (
  event: PiRuntimeEventName,
  handler: PiRuntimeEventHandler,
) => unknown;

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
    isIdle: ctx.isIdle,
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
 * Race one promise against a timer, cleaning the timer on either outcome.
 * The timer is unref'd: a pending timeout must never be what keeps Node alive.
 */
function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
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
  const writeTimeoutMs =
    options.writeTimeoutMs ?? PI_HEARTBEAT_WRITE_TIMEOUT_MS;
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? PI_HEARTBEAT_SHUTDOWN_TIMEOUT_MS;
  const agentEndSettleDelayMs =
    options.agentEndSettleDelayMs ?? PI_HEARTBEAT_AGENT_END_SETTLE_DELAY_MS;
  let active: ActiveSession | null = null;
  let writerId: string | null = null;
  let lastEventKey: string | null = null;
  let latestDesiredEventKey: string | null = null;
  let queue: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | null = null;
  let agentEndTimer: ReturnType<typeof setTimeout> | null = null;
  let lifecycle = 0;

  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // Diagnostics are best-effort too.
    }
  };

  /**
   * Serialize one write behind the previous one. The queue always advances even
   * when an operation fails or times out; callers learn success as a boolean so
   * dedupe reservations can be committed or rolled back without ever throwing.
   */
  const schedule = (
    operation: () => void | Promise<void>,
  ): Promise<boolean> => {
    const result = queue.then(operation);
    queue = result.then(
      () => undefined,
      (error: unknown) => {
        report(error);
      },
    );
    return result.then(
      () => true,
      () => false,
    );
  };

  const writeSnapshot = (snapshot: RuntimeAgentSnapshot): Promise<boolean> =>
    schedule(() =>
      withTimeout(
        Promise.resolve().then(() => options.write(snapshot)),
        writeTimeoutMs,
        `Pi runtime heartbeat write timed out after ${writeTimeoutMs}ms`,
      ),
    );

  const publish = (force = false, event = "refresh"): Promise<void> => {
    if (active === null || writerId === null) return Promise.resolve();
    const timestamp = now().toISOString();
    const snapshot = snapshotOf(
      writerId,
      [sampleOf(active.ctx, active.status, timestamp)],
      timestamp,
    );
    const key = eventKey(snapshot, event);
    if (!force) {
      // Only the latest desired state may suppress a repeat. Reserving every
      // in-flight key would let a running → idle → running sequence drop its
      // second running because the first running write has not finished yet.
      if (key === latestDesiredEventKey) return Promise.resolve();
      latestDesiredEventKey = key;
    }
    const generation = lifecycle;
    return writeSnapshot(snapshot).then((ok) => {
      // Only the newest lifecycle may claim "last written": a write that
      // finishes after a replacement session must not suppress that session's
      // first event.
      if (generation !== lifecycle) return;
      if (ok) lastEventKey = key;
      else if (latestDesiredEventKey === key) {
        // Nothing newer is waiting: roll the desired state back so an
        // identical event can be retried instead of being deduplicated away.
        latestDesiredEventKey = lastEventKey;
      }
    });
  };

  const stopTimer = (): void => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  const cancelAgentEndSettle = (): void => {
    if (agentEndTimer === null) return;
    clearTimeout(agentEndTimer);
    agentEndTimer = null;
  };

  const startTimer = (): void => {
    if (timer !== null) return;
    timer = setInterval(() => {
      void publish(true);
    }, PI_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
  };

  const clearWriter = (id: string): Promise<boolean> => {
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
      cancelAgentEndSettle();
      const generation = ++lifecycle;
      const normalized = normalizeContext(ctx);
      const nextWriterId = `pi:${pid}:${normalized.sessionId}`;
      if (active !== null && writerId !== null && writerId !== nextWriterId) {
        const previousWriterId = writerId;
        active = null;
        writerId = null;
        lastEventKey = null;
        latestDesiredEventKey = null;
        await clearWriter(previousWriterId);
        if (generation !== lifecycle) return;
      }
      active = { ctx: normalized, status: "idle" };
      writerId = nextWriterId;
      startTimer();
      await publish(false, "idle");
    },

    model(ctx) {
      if (active === null) return Promise.resolve();
      return update(ctx, active.status, "model");
    },

    agentStart(ctx) {
      if (active !== null && ctx.sessionId === active.ctx.sessionId) {
        cancelAgentEndSettle();
      }
      return update(ctx, "running", "running");
    },

    turnStart(ctx) {
      if (active !== null && ctx.sessionId === active.ctx.sessionId) {
        cancelAgentEndSettle();
      }
      return update(ctx, "running", "running");
    },

    turnEnd(ctx) {
      // Pi may immediately start another turn for tool results, retries or a
      // queued follow-up. The agent is still running; `agent_end` (every Pi)
      // and `agent_settled` (Pi 0.80.4+) are the final-idle signals. This
      // event label still refreshes the snapshot so a turn boundary is
      // observable.
      return update(ctx, "running", "turn-end");
    },

    agentEnd(ctx) {
      cancelAgentEndSettle();
      if (active === null || writerId === null) return Promise.resolve();
      if (ctx.sessionId !== active.ctx.sessionId) return Promise.resolve();
      const generation = lifecycle;
      const sessionId = ctx.sessionId;
      // `agent_end` is not the last word: retries, compaction and queued
      // continuations may run after it while `isIdle()` (Pi 0.31+) stays
      // false. Pi 0.80.4+ also emits `agent_settled`, but older hosts rely on
      // this probe alone, so keep backing off until it reports idle. Any new
      // run, settled event, session start or shutdown cancels the loop.
      const confirmIdle = (delay: number): void => {
        const handle = setTimeout(() => {
          agentEndTimer = null;
          if (generation !== lifecycle) return;
          if (active === null || writerId === null) return;
          const latest = active.ctx;
          if (latest.sessionId !== sessionId) return;
          let idle = true;
          try {
            if (typeof latest.isIdle === "function") {
              idle = latest.isIdle();
            } else if (typeof ctx.isIdle === "function") {
              idle = ctx.isIdle();
            }
          } catch (error) {
            // An unreadable probe is no better than an old host without one;
            // report it, then use the guarded idle fallback.
            report(error);
          }
          if (!idle) {
            confirmIdle(
              Math.min(delay * 2, PI_HEARTBEAT_AGENT_END_MAX_SETTLE_DELAY_MS),
            );
            return;
          }
          // Use the latest context: a model_select during this window must not
          // be overwritten by the older context captured at agent_end.
          void update(latest, "idle", "idle");
        }, delay);
        handle.unref?.();
        agentEndTimer = handle;
      };
      confirmIdle(agentEndSettleDelayMs);
      return Promise.resolve();
    },

    settled(ctx) {
      if (active !== null && ctx.sessionId === active.ctx.sessionId) {
        cancelAgentEndSettle();
      }
      return update(ctx, "idle", "idle");
    },

    async shutdown() {
      lifecycle += 1;
      cancelAgentEndSettle();
      stopTimer();
      const id = writerId;
      active = null;
      writerId = null;
      lastEventKey = null;
      latestDesiredEventKey = null;
      if (id !== null) {
        // A hung write (or a never-resolving import) must not hold Pi's exit.
        // The write timeout already unblocks the queue; this bounds the whole
        // shutdown as well.
        await withTimeout(
          clearWriter(id).then(() => undefined),
          shutdownTimeoutMs,
          `Pi runtime heartbeat shutdown timed out after ${shutdownTimeoutMs}ms`,
        ).catch(report);
      }
    },
  };
}

/** The shared telemetry module surface this writer depends on. */
export interface PiTelemetryModule {
  writeRuntimeAgentSnapshot(
    dir: string,
    snapshot: RuntimeAgentSnapshot,
  ): unknown;
}

export interface PiRuntimeSnapshotWriterOptions {
  /** Resolved per write so a long-lived session sees a changed UKB_DIR. */
  readonly dir: () => string;
  readonly importTelemetry: () => Promise<PiTelemetryModule>;
  readonly fallback: (snapshot: RuntimeAgentSnapshot) => Promise<void>;
}

/**
 * Prefer the shared telemetry package, but when it cannot be loaded at all,
 * write through the CLI fallback. A failure inside the shared writer is a real
 * write failure (disk, permissions) and is surfaced to the heartbeat's error
 * handler instead of being retried through another process.
 */
export function createPiRuntimeSnapshotWriter(
  options: PiRuntimeSnapshotWriterOptions,
): (snapshot: RuntimeAgentSnapshot) => Promise<void> {
  return async (snapshot) => {
    let telemetry: PiTelemetryModule;
    try {
      telemetry = await options.importTelemetry();
    } catch {
      await options.fallback(snapshot);
      return;
    }
    telemetry.writeRuntimeAgentSnapshot(options.dir(), snapshot);
  };
}

export interface PiRuntimeCliExecOptions {
  readonly timeoutMs: number;
}

export type PiRuntimeCliExecutor = (
  file: string,
  args: readonly string[],
  options: PiRuntimeCliExecOptions,
) => void | Promise<void>;

export interface PiRuntimeCliFallbackOptions {
  /** Returns null when no usable CLI exists; resolution is retried per write. */
  readonly bin: () => string | null | undefined;
  readonly dir: () => string;
  readonly exec?: PiRuntimeCliExecutor | undefined;
  readonly timeoutMs?: number | undefined;
}

function defaultCliExec(
  file: string,
  args: readonly string[],
  options: PiRuntimeCliExecOptions,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: options.timeoutMs, windowsHide: true },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

/**
 * Translate one snapshot into the `ukb heartbeat` contract (`commands.ts`
 * `runHeartbeat`). Clear mode and agent mode are mutually exclusive, so a
 * shutdown snapshot must never carry `--agent-id`.
 *
 * `--server=` (empty) is deliberate: `heartbeat` is a LOCAL_ONLY verb, and
 * without an explicit empty flag an inherited `UKB_SERVER` or `config.server`
 * would make the CLI refuse to run and silently strand the session. An empty
 * `--server` overrides both and selects the local store.
 */
export function buildHeartbeatCliArgs(
  snapshot: RuntimeAgentSnapshot,
  dir?: string,
): string[] {
  const args: string[] = [
    "heartbeat",
    "--server=",
    "--writer-id",
    snapshot.writerId,
    "--source",
    snapshot.source,
  ];

  if (snapshot.agents.length === 0) {
    args.push("--clear=true");
  } else if (snapshot.agents.length === 1) {
    const agent = snapshot.agents[0];
    if (agent !== undefined) {
      args.push(
        "--agent-id",
        agent.agentId,
        "--kind",
        agent.kind,
        "--status",
        agent.status,
      );
      if (agent.model !== null) args.push("--model", agent.model);
      args.push("--cwd", agent.cwd);
    }
  } else {
    args.push("--agents-json", JSON.stringify(snapshot.agents));
  }

  if (dir !== undefined && dir !== "") args.push("--dir", dir);
  return args;
}

/**
 * CLI fallback. A missing binary is skipped, but a real execution failure
 * (non-zero exit, timeout) rejects: the heartbeat's serialized writer contains
 * it and reports it through `onError`, while swallowing it here would leave a
 * remote-configured session with no snapshot and no diagnostic at all.
 */
export function createPiRuntimeCliFallbackWriter(
  options: PiRuntimeCliFallbackOptions,
): (snapshot: RuntimeAgentSnapshot) => Promise<void> {
  const exec = options.exec ?? defaultCliExec;
  const timeoutMs = options.timeoutMs ?? PI_HEARTBEAT_CLI_TIMEOUT_MS;
  return async (snapshot) => {
    const bin = options.bin();
    if (bin === null || bin === undefined || bin === "") return;
    await exec(bin, buildHeartbeatCliArgs(snapshot, options.dir()), {
      timeoutMs,
    });
  };
}

export interface PiRuntimeWiringOptions {
  readonly write: (snapshot: RuntimeAgentSnapshot) => void | Promise<void>;
  readonly context: (ctx: PiRuntimeEventContext) => PiRuntimeContext;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly pid?: number | undefined;
  readonly writeTimeoutMs?: number | undefined;
  readonly shutdownTimeoutMs?: number | undefined;
  readonly agentEndSettleDelayMs?: number | undefined;
}

/**
 * Register the runtime heartbeat on a Pi-compatible event emitter.
 *
 * `agent_start` / `agent_end` exist on every Pi version; `isIdle()` is
 * available from Pi 0.31 and `agent_settled` from Pi 0.80.4. Register both
 * final-idle events directly. Pi does not throw for an unknown event name, so
 * a `try { on("agent_settled") } catch` probe can never detect an older host —
 * it only hides a real registration failure. `agent_end` schedules a
 * confirmation that consults the host's `isIdle()` and backs off while it
 * reports busy, so a retry or compaction window is not reported as idle.
 * Hosts that lack `agent_settled` still reach idle through that confirmation
 * once `isIdle()` turns true; a host that emits both is deduplicated by the
 * writer.
 *
 * The first failure is logged once; the next successful write clears the latch
 * so a later, unrelated failure is visible again.
 */
export function registerPiRuntimeHeartbeat(
  on: PiRuntimeEventRegistrar,
  options: PiRuntimeWiringOptions,
): PiRuntimeHeartbeat {
  let failed = false;
  const heartbeat = createPiRuntimeHeartbeat({
    write: async (snapshot) => {
      await options.write(snapshot);
      failed = false;
    },
    onError: (error) => {
      if (failed) return;
      failed = true;
      try {
        options.onError?.(error);
      } catch {
        // Diagnostics are best-effort too.
      }
    },
    now: options.now,
    pid: options.pid,
    writeTimeoutMs: options.writeTimeoutMs,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    agentEndSettleDelayMs: options.agentEndSettleDelayMs,
  });

  const ctxOf = (ctx: PiRuntimeEventContext): PiRuntimeContext =>
    options.context(ctx);

  on("session_start", async (_event, ctx) => {
    await heartbeat.start(ctxOf(ctx));
  });
  on("model_select", async (_event, ctx) => {
    await heartbeat.model(ctxOf(ctx));
  });
  on("agent_start", async (_event, ctx) => {
    await heartbeat.agentStart(ctxOf(ctx));
  });
  on("turn_start", async (_event, ctx) => {
    await heartbeat.turnStart(ctxOf(ctx));
  });
  on("turn_end", async (_event, ctx) => {
    await heartbeat.turnEnd(ctxOf(ctx));
  });
  on("agent_end", async (_event, ctx) => {
    await heartbeat.agentEnd(ctxOf(ctx));
  });
  on("agent_settled", async (_event, ctx) => {
    await heartbeat.settled(ctxOf(ctx));
  });
  on("session_shutdown", async () => {
    await heartbeat.shutdown();
  });

  return heartbeat;
}
