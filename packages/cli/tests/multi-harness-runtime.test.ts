import { spawnSync } from "node:child_process";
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
import { afterAll, describe, expect, it } from "vitest";
import { buildInsights, type Card } from "@wayblink/kanbanplus-core";
import {
  RUNTIME_AGENTS_TTL_MS,
  readRuntimeAgentsSnapshot,
  runtimeSnapshotPath,
  writeRuntimeAgentSnapshot,
} from "@wayblink/kanbanplus-telemetry";
import { runCommand, type Io } from "../src/commands.js";

const hookScript = fileURLToPath(
  new URL("../hooks/runtime-heartbeat.mjs", import.meta.url),
);

const DSH_WRITER = "dsh:4242:integration";
const PI_WRITER = "pi:4243:pi-session";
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

interface HookHarness {
  config: string;
  capture: string;
  consumed: number;
}

/**
 * The hook script spawns the CLI synchronously with a 1.5s cap. Under a busy
 * parallel test run that cap makes a real child process flaky, so capture its
 * exact arguments and replay the real `runCommand` in-process, matching the
 * established runtime-hooks tests. The hook's event mapping and the CLI's
 * heartbeat write are still the production implementations.
 */
function writeHookConfig(dir: string): HookHarness {
  const capture = join(dir, "hook-calls.jsonl");
  const fakeCli = join(dir, "capture-kb.mjs");
  writeFileSync(
    fakeCli,
    [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    ].join("\n"),
    "utf8",
  );
  const config = join(dir, "hook-cli.json");
  writeFileSync(
    config,
    `${JSON.stringify({ command: process.execPath, args: [fakeCli] }, null, 2)}\n`,
    "utf8",
  );
  return { config, capture, consumed: 0 };
}

/** Runs the installed hook exactly as Claude Code / Codex would: JSON on stdin. */
async function runHook(
  dir: string,
  harness: HookHarness,
  source: "claude-code" | "codex",
  input: HookInput,
): Promise<void> {
  const result = spawnSync(
    process.execPath,
    [hookScript, "--source", source, "--cli-config", harness.config],
    {
      input: JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, UKB_DIR: dir },
      timeout: 10_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const calls = existsSync(harness.capture)
    ? readFileSync(harness.capture, "utf8").trim().split("\n").filter(Boolean)
    : [];
  expect(calls).toHaveLength(harness.consumed + 1);
  const args = JSON.parse(calls[harness.consumed]!) as string[];
  harness.consumed += 1;
  expect(await runCommand(args, ioOf(dir))).toBe(0);
}

interface SeededBoard {
  dispose(): void;
  hooks: HookHarness;
}

/**
 * Starts all four real writers against one board directory:
 * DSH reporter (in-process), Pi through the CLI heartbeat its extension falls
 * back to, and Claude Code / Codex through their standalone hook script.
 */
async function seedFourHarnesses(dir: string): Promise<SeededBoard> {
  const { createDshRuntimeReporter } = await loadDshLiveAgents();
  const reporter = createDshRuntimeReporter({
    dir,
    writerId: DSH_WRITER,
    intervalMs: 60_000,
    agents: { list: dshAgents },
  });
  reporter.start();
  try {
    const hooks = writeHookConfig(dir);
    const code = await runCommand(
      [
        "heartbeat",
        "--writer-id",
        PI_WRITER,
        "--source",
        "pi",
        "--agent-id",
        PI_AGENT,
        "--kind",
        "main",
        "--status",
        "running",
        "--model",
        "anthropic/claude-sonnet-4",
        "--cwd",
        "/work/beta",
      ],
      ioOf(dir),
    );
    expect(code).toBe(0);
    await runHook(dir, hooks, "claude-code", {
      hook_event_name: "UserPromptSubmit",
      session_id: "claude-session",
      cwd: "/work/alpha",
      model: "claude-opus-4",
    });
    await runHook(dir, hooks, "claude-code", {
      hook_event_name: "SubagentStart",
      session_id: "claude-session",
      agent_id: "claude-sub",
      cwd: "/work/alpha-wt/7",
      model: "gpt-5-codex",
    });
    await runHook(dir, hooks, "codex", {
      hook_event_name: "SessionStart",
      session_id: "codex-session",
      cwd: "/work/beta",
      model: "gpt-5-codex",
    });
    return { dispose: () => reporter.dispose(), hooks };
  } catch (error) {
    reporter.dispose();
    throw error;
  }
}

describe("four-harness runtime telemetry", () => {
  it("writes independent files, merges them, and attributes agents to projects", async () => {
    const dir = makeTempDir();
    let seeded: SeededBoard | undefined;
    try {
      seeded = await seedFourHarnesses(dir);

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
      seeded?.dispose();
      removeTempDir(dir);
    }
  });

  it("keeps the other three harness files intact after one harness clears", async () => {
    const dir = makeTempDir();
    let seeded: SeededBoard | undefined;
    try {
      seeded = await seedFourHarnesses(dir);
      const writers = [
        CLAUDE_MAIN_WRITER,
        CLAUDE_SUB_WRITER,
        CODEX_WRITER,
        DSH_WRITER,
        PI_WRITER,
      ];
      const before = new Map(
        writers.map((writerId) => [
          writerId,
          readFileSync(runtimeSnapshotPath(dir, writerId), "utf8"),
        ]),
      );

      // `kb heartbeat --clear` empties only the Pi writer.
      await runCommand(
        [
          "heartbeat",
          "--writer-id",
          PI_WRITER,
          "--source",
          "pi",
          "--clear=true",
        ],
        ioOf(dir),
      );
      expect(
        (
          JSON.parse(
            readFileSync(runtimeSnapshotPath(dir, PI_WRITER), "utf8"),
          ) as { agents: unknown[] }
        ).agents,
      ).toEqual([]);
      for (const writerId of writers.filter((id) => id !== PI_WRITER)) {
        expect(readFileSync(runtimeSnapshotPath(dir, writerId), "utf8")).toBe(
          before.get(writerId),
        );
      }
      expect(
        readRuntimeAgentsSnapshot(dir).agents.map(
          (agent) => `${agent.source}:${agent.id}`,
        ),
      ).toEqual([
        "claude-code:claude-session",
        "claude-code:claude-session:claude-sub",
        "codex:codex-session",
        "dsh:dsh-main",
        "dsh:dsh-sub",
      ]);

      // Claude Code's SessionEnd clears the main writer; SubagentStop clears
      // the child. Neither touches DSH, Pi or Codex.
      await runHook(dir, seeded.hooks, "claude-code", {
        hook_event_name: "SessionEnd",
        session_id: "claude-session",
        cwd: "/work/alpha",
        model: "claude-opus-4",
      });
      await runHook(dir, seeded.hooks, "claude-code", {
        hook_event_name: "SubagentStop",
        session_id: "claude-session",
        agent_id: "claude-sub",
        cwd: "/work/alpha-wt/7",
        model: "gpt-5-codex",
      });
      for (const writerId of [CLAUDE_MAIN_WRITER, CLAUDE_SUB_WRITER]) {
        expect(
          (
            JSON.parse(
              readFileSync(runtimeSnapshotPath(dir, writerId), "utf8"),
            ) as { agents: unknown[] }
          ).agents,
        ).toEqual([]);
      }
      for (const writerId of [DSH_WRITER, CODEX_WRITER]) {
        expect(readFileSync(runtimeSnapshotPath(dir, writerId), "utf8")).toBe(
          before.get(writerId),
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
    } finally {
      seeded?.dispose();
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
      expect(expired).toEqual({ state: "missing", agents: [] });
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
