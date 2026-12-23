import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildInsights, type Card } from "@wayblink/kanbanplus-core";
import {
  RUNTIME_AGENTS_TTL_MS,
  readRuntimeAgentsSnapshot,
  runtimeSnapshotPath,
  writeRuntimeAgentSnapshot,
  type RuntimeAgentSnapshot,
} from "@wayblink/kanbanplus-telemetry";
import {
  PI_HEARTBEAT_AGENT_END_SETTLE_DELAY_MS,
  createPiRuntimeSnapshotWriter,
  registerPiRuntimeHeartbeat,
  type PiRuntimeEventContext,
  type PiRuntimeEventHandler,
  type PiRuntimeEventName,
  type PiRuntimeHeartbeat,
} from "../../pi/extensions/using-kanban/runtime-heartbeat.js";
import { runCommand, type Io } from "../src/commands.js";

const hookScript = fileURLToPath(
  new URL("../hooks/runtime-heartbeat.mjs", import.meta.url),
);

const DSH_WRITER = "dsh:4242:integration";
const PI_PID = 4243;
const PI_WRITER = `pi:${PI_PID}:pi-session`;
const PI_AGENT = "pi-session";
const CLAUDE_MAIN_WRITER = "claude-code:claude-session";
const CLAUDE_SUB_WRITER = "claude-code:claude-session:claude-sub";
const CODEX_WRITER = "codex:codex-session";

const tempDirs = new Set<string>();

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ukb-multi-harness-"));
  tempDirs.add(dir);
  return dir;
}

function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  tempDirs.delete(dir);
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function ioOf(dir: string): Io {
  return {
    cwd: dir,
    env: { USER: "tester", UKB_MACHINE_NAME: "tester", UKB_DIR: dir },
    stdout: () => {},
    stderr: () => {},
  };
}

function snapshotOf(dir: string, writerId: string): RuntimeAgentSnapshot {
  return JSON.parse(
    readFileSync(runtimeSnapshotPath(dir, writerId), "utf8"),
  ) as RuntimeAgentSnapshot;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function card(
  id: number,
  project: string,
  overrides: Partial<Card> = {},
): Card {
  return {
    id,
    title: `card ${id}`,
    body: null,
    state: "todo",
    assignee: null,
    reviewer: null,
    project,
    subproject: null,
    priority: "normal",
    blockedBy: [],
    blocks: [],
    parent: null,
    children: [],
    notes: [],
    createdBy: "tester",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    revision: 1,
    ...overrides,
  };
}

/** Minimal shapes of the DSH writer's host-facing API. */
interface DshAgent {
  id: string;
  status?: string;
  options?: { model?: string };
  session?: {
    header?: { cwd?: string; origin?: string; parentSession?: string };
  };
  model?: { current?: () => { provider?: string; model?: string } };
}

interface DshReporter {
  start(): void;
  report(): boolean;
  dispose(): void;
}

interface DshLiveAgentsModule {
  createDshRuntimeReporter(options: {
    dir: string;
    agents: { list: () => DshAgent[] };
    writerId?: string;
    intervalMs?: number;
  }): DshReporter;
}

let dshModule: DshLiveAgentsModule | undefined;

async function loadDshLiveAgents(): Promise<DshLiveAgentsModule> {
  dshModule ??= (await import(
    new URL("../../dsh/src/live-agents.js", import.meta.url).href
  )) as DshLiveAgentsModule;
  return dshModule;
}

/**
 * The DSH bundle's real conversion: a main session and a subagent, one model
 * from `model.current()` and one from its `options.model` fallback. The main
 * agent is idle but orchestrates its running child.
 */
function dshAgents(): DshAgent[] {
  return [
    {
      id: "dsh-main",
      status: "idle",
      options: { model: "deepseek-v4.1-flash-working" },
      session: { header: { cwd: "/work/alpha" } },
    },
    {
      id: "dsh-sub",
      status: "running",
      session: {
        header: {
          cwd: "/work/alpha",
          origin: "subagent",
          parentSession: "dsh-main",
        },
      },
      model: {
        current: () => ({
          provider: "deepseek",
          model: "deepseek-v4.1-flash-working",
        }),
      },
    },
  ];
}

interface HookInput {
  session_id: string;
  hook_event_name: string;
  cwd?: string;
  model?: string;
  agent_id?: string;
}

interface PiRuntimeHost {
  emit(event: PiRuntimeEventName, ctx: PiRuntimeEventContext): Promise<void>;
  readonly events: PiRuntimeEventName[];
  readonly errors: unknown[];
  readonly heartbeat: PiRuntimeHeartbeat;
}

function piContext(
  overrides: Partial<PiRuntimeEventContext> = {},
): PiRuntimeEventContext {
  return {
    sessionManager: { getSessionId: () => PI_AGENT },
    cwd: "/work/beta",
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    ...overrides,
  };
}

/**
 * Minimal fake Pi host wired to the extension's real heartbeat registration and
 * snapshot writer (the same wiring as
 * `packages/pi/extensions/using-kanban/index.ts`). Only Pi's event emitter is
 * replaced; the production `runtime-heartbeat.ts` maps every lifecycle event
 * and writes the snapshot.
 */
function createPiRuntimeHost(dir: string): PiRuntimeHost {
  const handlers = new Map<PiRuntimeEventName, PiRuntimeEventHandler[]>();
  const events: PiRuntimeEventName[] = [];
  const errors: unknown[] = [];
  const write = createPiRuntimeSnapshotWriter({
    dir: () => dir,
    importTelemetry: () => import("@wayblink/kanbanplus-telemetry"),
    fallback: async () => {
      throw new Error("expected the shared telemetry writer in-process");
    },
  });
  const heartbeat = registerPiRuntimeHeartbeat(
    (event, handler) => {
      events.push(event);
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    {
      write,
      context: (ctx) => {
        const isIdle = ctx.isIdle;
        return {
          sessionId: ctx.sessionManager.getSessionId(),
          cwd: ctx.cwd,
          model: ctx.model ?? null,
          ...(typeof isIdle === "function" ? { isIdle: () => isIdle() } : {}),
        };
      },
      onError: (error) => {
        errors.push(error);
      },
      pid: PI_PID,
    },
  );
  return {
    events,
    errors,
    heartbeat,
    async emit(event, ctx) {
      for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
    },
  };
}

interface HookHarness {
  config: string;
  capture: string;
}

let hookSequence = 0;

/**
 * The hook script spawns the CLI synchronously with a 1.5s cap. Under a busy
 * parallel test run that cap makes a real child process flaky, so capture its
 * exact arguments and replay the real `runCommand` in-process, matching the
 * established runtime-hooks tests. The hook's event mapping and the CLI's
 * heartbeat write are still the production implementations.
 *
 * Every invocation gets its own capture/config pair so concurrent hook
 * processes never race on a shared append log.
 */
function writeHookConfig(dir: string): HookHarness {
  const tag = `${process.pid}-${++hookSequence}`;
  const capture = join(dir, `hook-calls-${tag}.jsonl`);
  const fakeCli = join(dir, `capture-kb-${tag}.mjs`);
  writeFileSync(
    fakeCli,
    [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    ].join("\n"),
    "utf8",
  );
  const config = join(dir, `hook-cli-${tag}.json`);
  writeFileSync(
    config,
    `${JSON.stringify({ command: process.execPath, args: [fakeCli] }, null, 2)}\n`,
    "utf8",
  );
  return { config, capture };
}

/** Spawn the installed hook asynchronously so all harnesses can overlap. */
function spawnHook(
  config: string,
  source: "claude-code" | "codex",
  input: HookInput,
  dir: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [hookScript, "--source", source, "--cli-config", config],
      {
        env: { ...process.env, UKB_DIR: dir },
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hook timed out for ${source}:${input.session_id}`));
    }, 10_000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`hook exited with ${code}: ${stderr}`));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/** Runs the installed hook exactly as Claude Code / Codex would: JSON on stdin. */
async function runHook(
  dir: string,
  source: "claude-code" | "codex",
  input: HookInput,
): Promise<void> {
  const harness = writeHookConfig(dir);
  await spawnHook(harness.config, source, input, dir);
  const calls = readFileSync(harness.capture, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  expect(calls).toHaveLength(1);
  const args = JSON.parse(calls[0]!) as string[];
  expect(await runCommand(args, ioOf(dir))).toBe(0);
}

interface SeededBoard {
  agents: DshAgent[];
  reporter: DshReporter;
  pi: PiRuntimeHost;
  dispose(): Promise<void>;
}

/**
 * Starts all four real writers against one board directory, concurrently:
 * DSH reporter (in-process), the real Pi extension heartbeat wired to a fake
 * Pi event host, and Claude Code / Codex through their standalone hook script.
 */
async function seedFourHarnesses(dir: string): Promise<SeededBoard> {
  const { createDshRuntimeReporter } = await loadDshLiveAgents();
  const agents = dshAgents();
  const reporter = createDshRuntimeReporter({
    dir,
    writerId: DSH_WRITER,
    intervalMs: 60_000,
    agents: { list: () => agents },
  });
  const pi = createPiRuntimeHost(dir);
  try {
    await Promise.all([
      (async () => {
        reporter.start();
      })(),
      (async () => {
        await pi.emit("session_start", piContext());
        await pi.emit("agent_start", piContext());
        await pi.emit("turn_start", piContext());
        await pi.emit("turn_end", piContext());
      })(),
      runHook(dir, "claude-code", {
        hook_event_name: "UserPromptSubmit",
        session_id: "claude-session",
        cwd: "/work/alpha",
        model: "claude-opus-4",
      }),
      runHook(dir, "claude-code", {
        hook_event_name: "SubagentStart",
        session_id: "claude-session",
        agent_id: "claude-sub",
        cwd: "/work/alpha-wt/7",
        model: "gpt-5-codex",
      }),
      runHook(dir, "codex", {
        hook_event_name: "SessionStart",
        session_id: "codex-session",
        cwd: "/work/beta",
        model: "gpt-5-codex",
      }),
    ]);
    expect(pi.errors).toEqual([]);
    return {
      agents,
      reporter,
      pi,
      async dispose() {
        reporter.dispose();
        await pi.heartbeat.shutdown();
      },
    };
  } catch (error) {
    reporter.dispose();
    await pi.heartbeat.shutdown();
    throw error;
  }
}

describe("four-harness runtime telemetry", () => {
  it("writes independent files, merges them, and attributes agents to projects", async () => {
    const dir = makeTempDir();
    let seeded: SeededBoard | undefined;
    try {
      seeded = await seedFourHarnesses(dir);
      expect(seeded.pi.events).toEqual([
        "session_start",
        "model_select",
        "agent_start",
        "turn_start",
        "turn_end",
        "agent_end",
        "agent_settled",
        "session_shutdown",
      ]);

      const runtime = readRuntimeAgentsSnapshot(dir);
      expect(runtime.state).toBe("ok");
      expect(
        runtime.agents.map(
          ({
            source,
            id,
            kind,
            status,
            model,
            cwd,
            parentId,
          }: {
            source: string;
            id: string;
            kind: string;
            status: string;
            model: string | null;
            cwd: string | null;
            parentId: string | null;
          }) => ({ source, id, kind, status, model, cwd, parentId }),
        ),
      ).toEqual([
        {
          source: "claude-code",
          id: "claude-session",
          kind: "main",
          status: "running",
          model: "claude-opus-4",
          cwd: "/work/alpha",
          parentId: null,
        },
        {
          source: "claude-code",
          id: "claude-session:claude-sub",
          kind: "subagent",
          status: "running",
          model: "gpt-5-codex",
          cwd: "/work/alpha-wt/7",
          parentId: "claude-session",
        },
        {
          source: "codex",
          id: "codex-session",
          kind: "main",
          status: "idle",
          model: "gpt-5-codex",
          cwd: "/work/beta",
          parentId: null,
        },
        {
          source: "dsh",
          id: "dsh-main",
          kind: "main",
          status: "idle",
          model: "deepseek-v4.1-flash-working",
          cwd: "/work/alpha",
          parentId: null,
        },
        {
          source: "dsh",
          id: "dsh-sub",
          kind: "subagent",
          status: "running",
          model: "deepseek/deepseek-v4.1-flash-working",
          cwd: "/work/alpha",
          parentId: "dsh-main",
        },
        {
          source: "pi",
          id: "pi-session",
          kind: "main",
          status: "running",
          model: "anthropic/claude-sonnet-4",
          cwd: "/work/beta",
          parentId: null,
        },
      ]);

      // One file per writer: Claude Code's main and subagent are separate
      // writers, DSH, Pi and Codex each own one more. No harness overwrote
      // another harness's file.
      const runtimeDir = join(dir, ".ukb", "runtime-agents");
      const files = readdirSync(runtimeDir)
        .filter((name) => name.endsWith(".json"))
        .sort();
      expect(files).toHaveLength(5);
      expect(
        files
          .map(
            (name) =>
              (
                JSON.parse(readFileSync(join(runtimeDir, name), "utf8")) as {
                  writerId: string;
                }
              ).writerId,
          )
          .sort(),
      ).toEqual(
        [
          CLAUDE_MAIN_WRITER,
          CLAUDE_SUB_WRITER,
          CODEX_WRITER,
          DSH_WRITER,
          PI_WRITER,
        ].sort(),
      );
      for (const writerId of [
        CLAUDE_MAIN_WRITER,
        CLAUDE_SUB_WRITER,
        CODEX_WRITER,
        DSH_WRITER,
        PI_WRITER,
      ]) {
        expect(existsSync(runtimeSnapshotPath(dir, writerId))).toBe(true);
      }

      const cards = [card(1, "alpha"), card(2, "beta")];
      const all = buildInsights({
        events: [],
        cards,
        liveAgents: runtime.agents,
        now: new Date(),
      });
      expect(all.live).toMatchObject({
        source: "runtime",
        activeAgents: 5,
        runningAgents: 4,
        orchestratingAgents: 1,
        mainAgents: 3,
        subagents: 2,
        idleAgents: 1,
      });
      expect(all.live.models).toEqual([
        { family: "deepseek", label: "DeepSeek", agents: 2, cards: 0 },
        { family: "claude", label: "Claude", agents: 2, cards: 0 },
        { family: "gpt", label: "GPT", agents: 1, cards: 0 },
      ]);

      // `cwd` falls back to project slugs known from cards; the
      // `/work/alpha-wt/7` worktree belongs to `alpha`.
      const alpha = buildInsights({
        events: [],
        cards,
        liveAgents: runtime.agents,
        project: "alpha",
        now: new Date(),
      });
      expect(alpha.live).toMatchObject({
        source: "runtime",
        activeAgents: 4,
        runningAgents: 3,
        orchestratingAgents: 1,
        mainAgents: 2,
        subagents: 2,
        idleAgents: 0,
      });
      const beta = buildInsights({
        events: [],
        cards,
        liveAgents: runtime.agents,
        project: "beta",
        now: new Date(),
      });
      expect(beta.live).toMatchObject({
        source: "runtime",
        activeAgents: 1,
        runningAgents: 1,
        orchestratingAgents: 0,
        mainAgents: 1,
        subagents: 0,
        idleAgents: 1,
      });
    } finally {
      await seeded?.dispose();
      removeTempDir(dir);
    }
  });

  it("keeps the other harness files intact after Pi clears and refreshes them concurrently", async () => {
    const dir = makeTempDir();
    let seeded: SeededBoard | undefined;
    try {
      seeded = await seedFourHarnesses(dir);
      const board = seeded;

      // The real Pi extension writer transitions on lifecycle events. With no
      // usable `isIdle()`, agent_end falls back to idle after the settle delay.
      await board.pi.emit("agent_end", piContext());
      await vi.waitFor(
        () => {
          expect(snapshotOf(dir, PI_WRITER).agents[0]?.status).toBe("idle");
        },
        { timeout: 2_000, interval: 5 },
      );

      // Start a new run, arm the delayed agent_end confirmation, and shut down
      // before it fires. session_shutdown must clear the writer and cancel the
      // pending confirmation so it cannot resurrect a non-empty snapshot.
      await board.pi.emit("agent_start", piContext());
      await board.pi.emit("agent_end", piContext());
      await board.pi.emit("session_shutdown", piContext());
      expect(snapshotOf(dir, PI_WRITER).agents).toEqual([]);
      const piCleared = readFileSync(
        runtimeSnapshotPath(dir, PI_WRITER),
        "utf8",
      );

      // Refresh the DSH, Claude Code and Codex writers concurrently (DSH's
      // report is synchronous; hooks are real child processes) with new
      // non-empty payloads. Each writer must update only its own file.
      const refreshedWriters = [
        CLAUDE_MAIN_WRITER,
        CLAUDE_SUB_WRITER,
        CODEX_WRITER,
        DSH_WRITER,
      ];
      const beforeRefresh = new Map(
        refreshedWriters.map((writerId) => [
          writerId,
          readFileSync(runtimeSnapshotPath(dir, writerId), "utf8"),
        ]),
      );
      board.agents[0] = {
        ...dshAgents()[0]!,
        session: { header: { cwd: "/work/alpha-refreshed" } },
      };

      const dshRefreshed = await Promise.all([
        Promise.resolve().then(() => board.reporter.report()),
        runHook(dir, "claude-code", {
          hook_event_name: "UserPromptSubmit",
          session_id: "claude-session",
          cwd: "/work/alpha-refreshed",
          model: "claude-opus-4-1",
        }),
        runHook(dir, "claude-code", {
          hook_event_name: "PreToolUse",
          session_id: "claude-session",
          agent_id: "claude-sub",
          cwd: "/work/alpha-wt/7-refreshed",
          model: "gpt-5-codex",
        }),
        runHook(dir, "codex", {
          hook_event_name: "Stop",
          session_id: "codex-session",
          cwd: "/work/beta-refreshed",
          model: "gpt-5.1-codex",
        }),
      ]);
      expect(dshRefreshed[0]).toBe(true);

      // Wait past the cancelled agent_end fallback deadline, then verify the
      // cleared Pi writer was not resurrected by its old timer.
      await delay(PI_HEARTBEAT_AGENT_END_SETTLE_DELAY_MS + 75);
      expect(readFileSync(runtimeSnapshotPath(dir, PI_WRITER), "utf8")).toBe(
        piCleared,
      );

      for (const writerId of refreshedWriters) {
        const snapshot = snapshotOf(dir, writerId);
        expect(snapshot.writerId).toBe(writerId);
        expect(
          readFileSync(runtimeSnapshotPath(dir, writerId), "utf8"),
        ).not.toBe(beforeRefresh.get(writerId));
      }
      expect(
        snapshotOf(dir, DSH_WRITER).agents.map(({ agentId, cwd }) => ({
          agentId,
          cwd,
        })),
      ).toEqual([
        { agentId: "dsh-main", cwd: "/work/alpha-refreshed" },
        { agentId: "dsh-sub", cwd: "/work/alpha" },
      ]);
      expect(
        snapshotOf(dir, CLAUDE_MAIN_WRITER).agents.map(
          ({ agentId, cwd, model }) => ({ agentId, cwd, model }),
        ),
      ).toEqual([
        {
          agentId: "claude-session",
          cwd: "/work/alpha-refreshed",
          model: "claude-opus-4-1",
        },
      ]);
      expect(
        snapshotOf(dir, CLAUDE_SUB_WRITER).agents.map(
          ({ agentId, cwd, model }) => ({ agentId, cwd, model }),
        ),
      ).toEqual([
        {
          agentId: "claude-session:claude-sub",
          cwd: "/work/alpha-wt/7-refreshed",
          model: "gpt-5-codex",
        },
      ]);
      expect(
        snapshotOf(dir, CODEX_WRITER).agents.map(
          ({ agentId, cwd, model, status }) => ({
            agentId,
            cwd,
            model,
            status,
          }),
        ),
      ).toEqual([
        {
          agentId: "codex-session",
          cwd: "/work/beta-refreshed",
          model: "gpt-5.1-codex",
          status: "idle",
        },
      ]);
      expect(
        readdirSync(join(dir, ".ukb", "runtime-agents")).filter((name) =>
          name.endsWith(".json"),
        ),
      ).toHaveLength(5);

      const mergedAfterRefresh = readRuntimeAgentsSnapshot(dir);
      expect(mergedAfterRefresh.state).toBe("ok");
      expect(
        mergedAfterRefresh.agents.map((agent) => `${agent.source}:${agent.id}`),
      ).toEqual([
        "claude-code:claude-session",
        "claude-code:claude-session:claude-sub",
        "codex:codex-session",
        "dsh:dsh-main",
        "dsh:dsh-sub",
      ]);

      // Claude Code's SessionEnd clears the main writer; SubagentStop clears
      // the child. Neither touches the already refreshed DSH or Codex files.
      const dshAfterRefresh = readFileSync(
        runtimeSnapshotPath(dir, DSH_WRITER),
        "utf8",
      );
      const codexAfterRefresh = readFileSync(
        runtimeSnapshotPath(dir, CODEX_WRITER),
        "utf8",
      );
      await Promise.all([
        runHook(dir, "claude-code", {
          hook_event_name: "SessionEnd",
          session_id: "claude-session",
          cwd: "/work/alpha-refreshed",
          model: "claude-opus-4-1",
        }),
        runHook(dir, "claude-code", {
          hook_event_name: "SubagentStop",
          session_id: "claude-session",
          agent_id: "claude-sub",
          cwd: "/work/alpha-wt/7-refreshed",
          model: "gpt-5-codex",
        }),
      ]);
      for (const writerId of [CLAUDE_MAIN_WRITER, CLAUDE_SUB_WRITER]) {
        expect(snapshotOf(dir, writerId).agents).toEqual([]);
      }
      for (const [writerId, content] of [
        [DSH_WRITER, dshAfterRefresh],
        [CODEX_WRITER, codexAfterRefresh],
      ] as const) {
        expect(readFileSync(runtimeSnapshotPath(dir, writerId), "utf8")).toBe(
          content,
        );
      }

      const merged = readRuntimeAgentsSnapshot(dir);
      expect(merged.state).toBe("ok");
      expect(
        merged.agents.map((agent) => `${agent.source}:${agent.id}`),
      ).toEqual(["codex:codex-session", "dsh:dsh-main", "dsh:dsh-sub"]);
      const insights = buildInsights({
        events: [],
        cards: [card(1, "alpha"), card(2, "beta")],
        liveAgents: merged.agents,
        now: new Date(),
      });
      expect(insights.live).toMatchObject({
        source: "runtime",
        activeAgents: 2,
        runningAgents: 1,
        orchestratingAgents: 1,
        mainAgents: 1,
        subagents: 1,
        idleAgents: 1,
      });
      expect(insights.live.models).toEqual([
        { family: "deepseek", label: "DeepSeek", agents: 2, cards: 0 },
      ]);

      // Fresh snapshots with zero merged agents are `empty`, not `missing`:
      // they stay runtime telemetry and do not fall back to board estimates.
      await Promise.all([
        runHook(dir, "codex", {
          hook_event_name: "SessionEnd",
          session_id: "codex-session",
          cwd: "/work/beta-refreshed",
          model: "gpt-5.1-codex",
        }),
        Promise.resolve().then(() => board.reporter.dispose()),
      ]);
      for (const writerId of [CODEX_WRITER, DSH_WRITER, PI_WRITER]) {
        expect(snapshotOf(dir, writerId).agents).toEqual([]);
      }
      const empty = readRuntimeAgentsSnapshot(dir);
      expect(empty).toMatchObject({ state: "empty", agents: [] });
      const emptyInsights = buildInsights({
        events: [],
        cards: [card(1, "alpha"), card(2, "beta")],
        liveAgents: empty.agents,
        now: new Date(),
      });
      expect(emptyInsights.live).toMatchObject({
        source: "runtime",
        activeAgents: 0,
      });
    } finally {
      await seeded?.dispose();
      removeTempDir(dir);
    }
  });

  it("drops expired snapshots and merges the legacy file by (source, agentId)", async () => {
    const dir = makeTempDir();
    try {
      const captured = new Date();
      const legacyUpdatedAt = new Date(
        captured.getTime() - 1_000,
      ).toISOString();
      const staleUpdatedAt = new Date(
        captured.getTime() - RUNTIME_AGENTS_TTL_MS - 1_000,
      ).toISOString();

      // Fresh multi-writer entry for `(dsh, shared-main)`.
      expect(
        await runCommand(
          [
            "heartbeat",
            "--writer-id",
            "dsh:fresh",
            "--source",
            "dsh",
            "--agent-id",
            "shared-main",
            "--kind",
            "main",
            "--status",
            "running",
            "--model",
            "deepseek-v4.1-flash-working",
            "--cwd",
            "/work/alpha",
          ],
          ioOf(dir),
        ),
      ).toBe(0);

      const stalePath = writeRuntimeAgentSnapshot(dir, {
        schemaVersion: 1,
        source: "codex",
        writerId: "codex:stale",
        updatedAt: staleUpdatedAt,
        agents: [
          {
            agentId: "codex-stale",
            model: "gpt-5-codex",
            cwd: "/work/alpha",
            kind: "main",
            status: "running",
            updatedAt: staleUpdatedAt,
          },
        ],
      });

      mkdirSync(join(dir, ".ukb"), { recursive: true });
      const legacyPath = join(dir, ".ukb", "live-agents.json");
      writeFileSync(
        legacyPath,
        `${JSON.stringify(
          {
            updatedAt: legacyUpdatedAt,
            agents: [
              {
                id: "shared-main",
                model: "gpt-5-codex",
                cwd: "/work/alpha",
                kind: "main",
                status: "idle",
              },
              {
                id: "legacy-sub",
                model: "gemini-2.5-pro",
                cwd: "/work/alpha-wt/7",
                kind: "subagent",
                status: "running",
                parentId: "shared-main",
              },
            ],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      const merged = readRuntimeAgentsSnapshot(dir);
      expect(merged.state).toBe("ok");
      expect(merged.agents).toEqual([
        {
          id: "legacy-sub",
          source: "dsh",
          model: "gemini-2.5-pro",
          cwd: "/work/alpha-wt/7",
          project: null,
          kind: "subagent",
          status: "running",
          parentId: "shared-main",
        },
        {
          id: "shared-main",
          source: "dsh",
          model: "deepseek-v4.1-flash-working",
          cwd: "/work/alpha",
          project: null,
          kind: "main",
          status: "running",
          parentId: null,
        },
      ]);
      // The stale writer never leaks into the merged view and its managed file
      // is removed. The legacy file is read-only and stays where it was.
      expect(existsSync(stalePath)).toBe(false);
      expect(existsSync(legacyPath)).toBe(true);

      const future = new Date(Date.now() + RUNTIME_AGENTS_TTL_MS + 5_000);
      const expired = readRuntimeAgentsSnapshot(dir, future);
      expect(expired).toMatchObject({ state: "missing", agents: [] });
      expect(existsSync(runtimeSnapshotPath(dir, "dsh:fresh"))).toBe(false);

      // The server and CLI pass `undefined` for a missing snapshot, which is
      // what makes Insights fall back to board-derived owners.
      const fallback = buildInsights({
        events: [],
        cards: [card(1, "alpha", { state: "doing", assignee: "board-owner" })],
        liveAgents: expired.state === "missing" ? undefined : expired.agents,
        now: future,
      });
      expect(fallback.live).toMatchObject({
        source: "board",
        activeAgents: 1,
      });
    } finally {
      removeTempDir(dir);
    }
  });
});
