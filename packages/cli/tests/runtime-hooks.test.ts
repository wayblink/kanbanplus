import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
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
  env: NodeJS.ProcessEnv = {},
) {
  return spawnSync(
    process.execPath,
    [hookScript, "--source", source, "--cli-config", harness.config],
    {
      input: raw ? String(input) : JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, UKB_DIR: harness.dir, ...env },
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
        "session-1",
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
    expect(flag(recorded[1]!, "--agent-id")).toBe("session-1:agent-7");
    expect(flag(recorded[1]!, "--parent-id")).toBe("session-1");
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

  it("keeps two concurrent main sessions and a subagent distinct in the real telemetry merge", async () => {
    const harness = makeHookHarness();
    const run = (input: Record<string, unknown>) =>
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
        child.stdin.end(JSON.stringify(input));
      });

    await Promise.all([
      run(baseInput("UserPromptSubmit", { session_id: "session-a" })),
      run(baseInput("SessionStart", { session_id: "session-b" })),
      run(
        baseInput("SubagentStart", {
          session_id: "session-a",
          agent_id: "agent-7",
        }),
      ),
    ]);

    const captured = calls(harness);
    expect(captured).toHaveLength(3);
    const byWriter = new Map(
      captured.map((args) => [flag(args, "--writer-id"), args]),
    );
    const io: Io = {
      cwd: harness.dir,
      env: { UKB_DIR: harness.dir, USER: "tester" },
      stdout: () => {},
      stderr: () => {},
    };
    // Replay in the order that used to overwrite session-a: its running
    // heartbeat first, then session-b's idle heartbeat.
    for (const writer of [
      "codex:session-a",
      "codex:session-b",
      "codex:session-a:agent-7",
    ]) {
      const args = byWriter.get(writer);
      expect(args).toBeDefined();
      expect(await runCommand(args!, io)).toBe(0);
    }

    const snapshot = readRuntimeAgentsSnapshot(harness.dir);
    expect(snapshot.state).toBe("ok");
    expect(snapshot.agents).toHaveLength(3);
    expect(snapshot.agents.map((agent) => agent.id).sort()).toEqual([
      "session-a",
      "session-a:agent-7",
      "session-b",
    ]);
    const byId = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
    expect(byId.get("session-a")).toMatchObject({
      source: "codex",
      kind: "main",
      status: "running",
      parentId: null,
    });
    expect(byId.get("session-b")).toMatchObject({
      source: "codex",
      kind: "main",
      status: "idle",
    });
    expect(byId.get("session-a:agent-7")).toMatchObject({
      source: "codex",
      kind: "subagent",
      status: "running",
      parentId: "session-a",
    });
  });

  it("writes one agent when the same lifecycle event is delivered twice", async () => {
    const harness = makeHookHarness();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(
        runHook(harness, "claude-code", baseInput("UserPromptSubmit")).status,
      ).toBe(0);
    }
    const recorded = calls(harness);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toEqual(recorded[1]);

    const io: Io = {
      cwd: harness.dir,
      env: { UKB_DIR: harness.dir, USER: "tester" },
      stdout: () => {},
      stderr: () => {},
    };
    for (const args of recorded) expect(await runCommand(args, io)).toBe(0);
    const snapshot = readRuntimeAgentsSnapshot(harness.dir);
    expect(snapshot.agents).toHaveLength(1);
    expect(snapshot.agents[0]).toMatchObject({
      id: "session-1",
      kind: "main",
      status: "running",
    });
  });

  it("clears namespaced subagents and sessions without touching other writers", async () => {
    const harness = makeHookHarness();
    runHook(
      harness,
      "claude-code",
      baseInput("UserPromptSubmit", { session_id: "session-a" }),
    );
    runHook(
      harness,
      "claude-code",
      baseInput("SessionStart", { session_id: "session-b" }),
    );
    runHook(
      harness,
      "claude-code",
      baseInput("SubagentStart", {
        session_id: "session-a",
        agent_id: "agent-7",
      }),
    );
    runHook(
      harness,
      "claude-code",
      baseInput("SubagentStop", {
        session_id: "session-a",
        agent_id: "agent-7",
      }),
    );
    runHook(
      harness,
      "claude-code",
      baseInput("SessionEnd", { session_id: "session-a" }),
    );

    const recorded = calls(harness);
    expect(recorded).toHaveLength(5);
    const io: Io = {
      cwd: harness.dir,
      env: { UKB_DIR: harness.dir, USER: "tester" },
      stdout: () => {},
      stderr: () => {},
    };
    const ids = () =>
      readRuntimeAgentsSnapshot(harness.dir)
        .agents.map((agent) => agent.id)
        .sort();
    for (const args of recorded.slice(0, 3)) {
      expect(await runCommand(args, io)).toBe(0);
    }
    expect(ids()).toEqual(["session-a", "session-a:agent-7", "session-b"]);

    // SubagentStop clears only session-a's subagent.
    expect(await runCommand(recorded[3]!, io)).toBe(0);
    expect(ids()).toEqual(["session-a", "session-b"]);

    // SessionEnd clears only session-a, never the still-live session-b.
    expect(await runCommand(recorded[4]!, io)).toBe(0);
    expect(ids()).toEqual(["session-b"]);
  });

  it("fails open on malformed input, missing fields, unknown events and CLI errors", () => {
    const malformed = makeHookHarness();
    const invalidJson = runHook(malformed, "claude-code", "{not json", true);
    expect(invalidJson.status).toBe(0);
    expect(invalidJson.stdout).toBe("");
    expect(invalidJson.stderr).toBe("");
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

  it("falls back to kb then ukb on PATH when the recorded CLI script is gone", () => {
    const harness = makeHookHarness();
    writeFileSync(
      harness.config,
      `${JSON.stringify(
        {
          command: process.execPath,
          args: [join(harness.dir, "removed", "dist", "bin.js")],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const binDir = tempDir();
    const captures = {
      kb: join(binDir, "kb-calls.jsonl"),
      ukb: join(binDir, "ukb-calls.jsonl"),
    };
    const writeBin = (name: "kb" | "ukb") => {
      const path = join(binDir, name);
      writeFileSync(
        path,
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs";',
          `appendFileSync(${JSON.stringify(captures[name])}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(path, 0o755);
    };
    const fallbackCalls = (path: string): string[][] =>
      existsSync(path)
        ? readFileSync(path, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as string[])
        : [];
    const env = { PATH: binDir };

    writeBin("kb");
    writeBin("ukb");
    const viaKb = runHook(
      harness,
      "codex",
      baseInput("UserPromptSubmit"),
      false,
      env,
    );
    expect(viaKb.status).toBe(0);
    expect(viaKb.stdout).toBe("");
    expect(viaKb.stderr).toBe("");
    expect(fallbackCalls(captures.kb)).toHaveLength(1);
    expect(fallbackCalls(captures.kb)[0]).toContain("heartbeat");
    expect(fallbackCalls(captures.ukb)).toEqual([]);

    rmSync(join(binDir, "kb"));
    const viaUkb = runHook(
      harness,
      "codex",
      baseInput("UserPromptSubmit"),
      false,
      env,
    );
    expect(viaUkb.status).toBe(0);
    expect(fallbackCalls(captures.ukb)).toHaveLength(1);
    expect(fallbackCalls(captures.ukb)[0]).toContain("heartbeat");
    expect(fallbackCalls(captures.ukb)[0]).toContain("codex:session-1");
  });

  it("does not fall back to PATH when the recorded CLI script exits non-zero", () => {
    const harness = makeHookHarness({ fail: true });
    const binDir = tempDir();
    const capture = join(binDir, "fallback-calls.jsonl");
    for (const name of ["kb", "ukb"]) {
      const path = join(binDir, name);
      writeFileSync(
        path,
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs";',
          `appendFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(path, 0o755);
    }

    const result = runHook(
      harness,
      "codex",
      baseInput("UserPromptSubmit"),
      false,
      { PATH: binDir },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(calls(harness)).toHaveLength(1);
    expect(existsSync(capture)).toBe(false);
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
