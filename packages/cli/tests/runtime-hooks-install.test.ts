import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runCommand, type Io } from "../src/commands.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ukb-runtime-install-test-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeIo(project: string, home: string): Io {
  return {
    cwd: project,
    env: { USER: "tester" },
    home,
    stdout: () => {},
    stderr: () => {},
  };
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, contents, "utf8");
  }
}

const installedScript = (home: string) =>
  join(home, ".config", "ukb", "hooks", "runtime-heartbeat.mjs");
const installedCli = (home: string) =>
  join(home, ".config", "ukb", "hooks", "cli.json");

describe("runtime hook installers", () => {
  it("installs Claude Code hooks without dropping existing settings and is byte-idempotent", async () => {
    const project = tempDir();
    const home = tempDir();
    writeFiles(project, {
      ".claude/settings.json": JSON.stringify(
        {
          permissions: { allow: ["Read"] },
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "echo existing" }] }],
          },
        },
        null,
        2,
      ),
    });

    expect(
      await runCommand(["init", "--for", "claude-code"], makeIo(project, home)),
    ).toBe(0);
    const settingsPath = join(project, ".claude", "settings.json");
    const first = readFileSync(settingsPath, "utf8");
    const settings = JSON.parse(first) as {
      permissions: { allow: string[] };
      hooks: Record<
        string,
        Array<{ hooks: Array<{ command: string; timeout?: number }> }>
      >;
    };
    expect(settings.permissions.allow).toEqual(["Read"]);
    expect(
      settings.hooks.Stop?.some((group) =>
        group.hooks.some((hook) => hook.command === "echo existing"),
      ),
    ).toBe(true);
    expect(settings.hooks.SessionStart?.[0]?.hooks[0]?.command).toContain(
      "runtime-heartbeat.mjs",
    );
    expect(settings.hooks.SessionStart?.[0]?.hooks[0]?.command).toContain(
      "--source claude-code",
    );
    expect(settings.hooks.SessionStart?.[0]?.hooks[0]?.timeout).toBe(2);
    expect(existsSync(installedScript(home))).toBe(true);
    expect(existsSync(installedCli(home))).toBe(true);

    writeFileSync(installedScript(home), "stale\n", "utf8");
    expect(
      await runCommand(["init", "--for", "claude-code"], makeIo(project, home)),
    ).toBe(0);
    expect(readFileSync(settingsPath, "utf8")).toBe(first);
    expect(readFileSync(installedScript(home), "utf8")).not.toBe("stale\n");
  });

  it("merges Codex user hooks, preserves other hooks and is byte-idempotent", async () => {
    const project = tempDir();
    const home = tempDir();
    writeFiles(home, {
      ".codex/hooks.json": JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "echo existing" }] }],
          },
        },
        null,
        2,
      ),
    });

    expect(
      await runCommand(["init", "--for", "codex"], makeIo(project, home)),
    ).toBe(0);
    const hooksPath = join(home, ".codex", "hooks.json");
    const first = readFileSync(hooksPath, "utf8");
    const payload = JSON.parse(first) as {
      hooks: Record<
        string,
        Array<{ hooks: Array<{ command: string; timeout?: number }> }>
      >;
    };
    expect(
      payload.hooks.Stop?.some((group) =>
        group.hooks.some((hook) => hook.command === "echo existing"),
      ),
    ).toBe(true);
    expect(payload.hooks.SubagentStart?.[0]?.hooks[0]?.command).toContain(
      "--source codex",
    );
    expect(payload.hooks.SessionEnd?.[0]?.hooks[0]?.timeout).toBe(2);

    expect(
      await runCommand(["init", "--for", "codex"], makeIo(project, home)),
    ).toBe(0);
    expect(readFileSync(hooksPath, "utf8")).toBe(first);
  });

  it("writes no hook files during a dry run", async () => {
    const project = tempDir();
    const home = tempDir();
    expect(
      await runCommand(
        ["init", "--for", "claude-code", "--dry-run"],
        makeIo(project, home),
      ),
    ).toBe(0);
    expect(existsSync(join(project, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(installedScript(home))).toBe(false);
    expect(existsSync(installedCli(home))).toBe(false);
  });

  it("refuses to clobber malformed hook settings", async () => {
    const project = tempDir();
    const home = tempDir();
    writeFiles(project, { ".claude/settings.json": "{not json" });
    await expect(
      runCommand(["init", "--for", "claude-code"], makeIo(project, home)),
    ).rejects.toThrow(/not valid JSON/);
    expect(
      readFileSync(join(project, ".claude", "settings.json"), "utf8"),
    ).toBe("{not json");
  });
});
