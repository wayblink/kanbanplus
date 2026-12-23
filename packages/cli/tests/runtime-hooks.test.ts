import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRuntimeAgentsSnapshot } from "@wayblink/kanbanplus-telemetry";
import { afterAll, describe, expect, it } from "vitest";
import { runCommand, type Io } from "../src/commands.js";
import {
  RUNTIME_HOOK_EVENTS,
  mapRuntimeHookEvent,
  runtimeHookWriterId,
} from "../src/runtime-hooks.js";

const hookScript = fileURLToPath(
  new URL("../hooks/runtime-heartbeat.mjs", import.meta.url),
);
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ukb-runtime-hook-test-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface HookHarness {
  dir: string;
  capture: string;
  config: string;
}

function makeHookHarness(options: { fail?: boolean } = {}): HookHarness {
  const dir = tempDir();
  const capture = join(dir, "calls.jsonl");
  const fakeCli = join(dir, "fake-cli.mjs");
  const config = join(dir, "cli.json");
  writeFileSync(
    fakeCli,
    [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
      options.fail ? "process.exit(1);" : "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    config,
    `${JSON.stringify({ command: process.execPath, args: [fakeCli] }, null, 2)}\n`,
    "utf8",
  );
  return { dir, capture, config };
}

function runHook(
  harness: HookHarness,
  source: "claude-code" | "codex",
  input: unknown,
  raw = false,
) {
  return spawnSync(
    process.execPath,
    [hookScript, "--source", source, "--cli-config", harness.config],
    {
      input: raw ? String(input) : JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, UKB_DIR: harness.dir },
      timeout: 5000,
    },
  );
}

function calls(harness: HookHarness): string[][] {
  if (!existsSync(harness.capture)) return [];
  return readFileSync(harness.capture, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function baseInput(event: string, extra: Record<string, unknown> = {}) {
  return {
    session_id: "session-1",
    cwd: "/work/project",
    hook_event_name: event,
    model: "test-model",
    ...extra,
  };
}

describe("runtime hook event mapping", () => {
  it("uses only official lifecycle events and maps turn boundaries", () => {
    expect(RUNTIME_HOOK_EVENTS).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "SessionEnd",
      "SubagentStart",
      "SubagentStop",
    ]);
    expect(mapRuntimeHookEvent("SessionStart", "main")).toEqual({
      status: "idle",
    });
    expect(mapRuntimeHookEvent("UserPromptSubmit", "main")).toEqual({
      status: "running",
    });
    expect(mapRuntimeHookEvent("PreToolUse", "main")).toEqual({
      status: "running",
    });
    expect(mapRuntimeHookEvent("PostToolUse", "subagent")).toEqual({
      status: "running",
    });
    expect(mapRuntimeHookEvent("Stop", "main")).toEqual({ status: "idle" });
    expect(mapRuntimeHookEvent("Stop", "subagent")).toEqual({
      status: "idle",
    });
    expect(mapRuntimeHookEvent("SessionEnd", "main")).toEqual({ clear: true });
    expect(mapRuntimeHookEvent("SubagentStop", "subagent")).toEqual({
      clear: true,
    });
    expect(mapRuntimeHookEvent("Notification", "main")).toBeNull();
  });

  it("keeps main sessions and subagents in separate writers", () => {
    expect(runtimeHookWriterId("claude-code", "s1")).toBe("claude-code:s1");
    expect(runtimeHookWriterId("claude-code", "s1", "a1")).toBe(
      "claude-code:s1:a1",
    );
    expect(runtimeHookWriterId("codex", "s1", "a1")).toBe("codex:s1:a1");
  });
});

describe("installed runtime heartbeat hook", () => {
  it("maps Claude Code turn events and preserves the SessionStart model", () => {
    const harness = makeHookHarness();
    expect(
      runHook(harness, "claude-code", baseInput("SessionStart")).status,
    ).toBe(0);
    expect(
      runHook(
        harness,
        "claude-code",
        baseInput("UserPromptSubmit", { model: undefined }),
      ).status,
    ).toBe(0);
    expect(
      runHook(harness, "claude-code", baseInput("Stop", { model: undefined }))
        .status,
    ).toBe(0);

    const recorded = calls(harness);
    expect(recorded).toHaveLength(3);
    expect(recorded[0]).toEqual(
      expect.arrayContaining([
        "heartbeat",
        "--writer-id",
        "claude-code:session-1",
        "--source",
        "claude-code",
        "--agent-id",
        "main",
        "--kind",
        "main",
        "--status",
        "idle",
        "--model",
        "test-model",
        "--cwd",
        "/work/project",
      ]),
    );
    expect(flag(recorded[1]!, "--status")).toBe("running");
    expect(flag(recorded[1]!, "--model")).toBe("test-model");
    expect(flag(recorded[2]!, "--status")).toBe("idle");
    expect(flag(recorded[2]!, "--model")).toBe("test-model");
  });

  it("maps Codex subagent events without overwriting the main writer", () => {
    const harness = makeHookHarness();
    runHook(harness, "codex", baseInput("SessionStart"));
    runHook(
      harness,
      "codex",
      baseInput("SubagentStart", { agent_id: "agent-7" }),
    );
    runHook(
      harness,
      "codex",
      baseInput("SubagentStop", { agent_id: "agent-7" }),
    );

    const recorded = calls(harness);
    expect(flag(recorded[0]!, "--writer-id")).toBe("codex:session-1");
    expect(flag(recorded[1]!, "--writer-id")).toBe("codex:session-1:agent-7");
    expect(flag(recorded[1]!, "--agent-id")).toBe("agent-7");
    expect(flag(recorded[1]!, "--kind")).toBe("subagent");
    expect(flag(recorded[1]!, "--status")).toBe("running");
    expect(flag(recorded[2]!, "--writer-id")).toBe("codex:session-1:agent-7");
    expect(recorded[2]).toContain("--clear=true");
  });

  it("clears only the ending session and removes its cached metadata", () => {
    const harness = makeHookHarness();
    runHook(harness, "claude-code", baseInput("SessionStart"));
    runHook(
      harness,
      "claude-code",
      baseInput("SessionEnd", { session_id: "session-2" }),
    );

    const recorded = calls(harness);
    expect(flag(recorded[1]!, "--writer-id")).toBe("claude-code:session-2");
    expect(recorded[1]).toContain("--clear=true");
    const stateDir = join(harness.dir, ".ukb", "runtime-hook-state");
    expect(existsSync(stateDir)).toBe(true);
    expect(readdirSync(stateDir)).toHaveLength(1);
  });

  it("does not conflict when two sessions heartbeat concurrently", async () => {
    const harness = makeHookHarness();
    const run = (sessionId: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [hookScript, "--source", "codex", "--cli-config", harness.config],
          {
            env: { ...process.env, UKB_DIR: harness.dir },
            stdio: ["pipe", "ignore", "ignore"],
          },
        );
        child.on("error", reject);
        child.on("close", resolve);
        child.stdin.end(
          JSON.stringify(
            baseInput("UserPromptSubmit", { session_id: sessionId }),
          ),
        );
      });

    await Promise.all([run("session-a"), run("session-b")]);
    const writers = calls(harness).map((args) => flag(args, "--writer-id"));
    expect(writers.sort()).toEqual(["codex:session-a", "codex:session-b"]);
  });

  it("fails open on malformed input, missing fields, unknown events and CLI errors", () => {
    const malformed = makeHookHarness();
    expect(runHook(malformed, "claude-code", "{not json", true).status).toBe(0);
    expect(runHook(malformed, "claude-code", { cwd: "/work" }).status).toBe(0);
    expect(
      runHook(malformed, "claude-code", baseInput("Notification")).status,
    ).toBe(0);
    expect(calls(malformed)).toEqual([]);

    const failing = makeHookHarness({ fail: true });
    const result = runHook(failing, "codex", baseInput("UserPromptSubmit"));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it("expires runtime status after the telemetry TTL instead of pretending it is live", async () => {
    const dir = tempDir();
    const io: Io = {
      cwd: dir,
      env: { UKB_DIR: dir, USER: "tester" },
      stdout: () => {},
      stderr: () => {},
    };
    expect(
      await runCommand(
        [
          "heartbeat",
          "--writer-id",
          "claude-code:expired",
          "--source",
          "claude-code",
          "--agent-id",
          "main",
          "--status",
          "running",
        ],
        io,
      ),
    ).toBe(0);
    expect(readRuntimeAgentsSnapshot(dir).agents).toHaveLength(1);
    expect(
      readRuntimeAgentsSnapshot(dir, new Date(Date.now() + 60_001)).state,
    ).toBe("missing");
  });
});
