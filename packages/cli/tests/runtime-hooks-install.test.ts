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
import { fileURLToPath } from "node:url";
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

function makeIo(
  project: string,
  home: string,
  env: NodeJS.ProcessEnv = {},
): Io {
  return {
    cwd: project,
    env: { USER: "tester", ...env },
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

type InstalledHook = {
  command: string;
  timeout?: number;
  async?: boolean;
};

function runtimeHeartbeatHooks(
  hooks: Record<string, Array<{ hooks: InstalledHook[] }>>,
): InstalledHook[] {
  return Object.values(hooks)
    .flatMap((groups) => groups.flatMap((group) => group.hooks))
    .filter((hook) => hook.command.includes("runtime-heartbeat.mjs"));
}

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
        Array<{
          hooks: InstalledHook[];
        }>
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
    const installedHooks = runtimeHeartbeatHooks(settings.hooks);
    expect(installedHooks).toHaveLength(8);
    expect(installedHooks.every((hook) => hook.timeout === 2)).toBe(true);
    expect(installedHooks.some((hook) => "async" in hook)).toBe(false);
    for (const event of ["PreToolUse", "PostToolUse"]) {
      expect(settings.hooks[event]?.[0]?.hooks[0]?.async).toBeUndefined();
    }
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
        Array<{
          hooks: InstalledHook[];
        }>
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
    const installedHooks = runtimeHeartbeatHooks(payload.hooks);
    expect(installedHooks).toHaveLength(8);
    expect(installedHooks.every((hook) => hook.timeout === 2)).toBe(true);
    expect(installedHooks.some((hook) => "async" in hook)).toBe(false);
    for (const event of ["PreToolUse", "PostToolUse"]) {
      expect(payload.hooks[event]?.[0]?.hooks[0]?.async).toBeUndefined();
    }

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

  it("honors CODEX_HOME for both Codex MCP config and hooks, expanding ~", async () => {
    const project = tempDir();
    const home = tempDir();
    expect(
      await runCommand(
        ["init", "--for", "codex"],
        makeIo(project, home, { CODEX_HOME: "~/.codex-work" }),
      ),
    ).toBe(0);
    const hooksPath = join(home, ".codex-work", "hooks.json");
    const configPath = join(home, ".codex-work", "config.toml");
    expect(existsSync(hooksPath)).toBe(true);
    expect(existsSync(configPath)).toBe(true);
    const payload = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(payload.hooks.SessionStart?.[0]?.hooks[0]?.command).toContain(
      "--source codex",
    );
    expect(readFileSync(configPath, "utf8")).toContain(
      "[mcp_servers.using-kanban]",
    );
    expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(false);
    expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);
  });

  it("honors an absolute CODEX_HOME", async () => {
    const project = tempDir();
    const home = tempDir();
    const codexHome = join(tempDir(), "codex-absolute");
    expect(
      await runCommand(
        ["init", "--for", "codex"],
        makeIo(project, home, { CODEX_HOME: codexHome }),
      ),
    ).toBe(0);
    expect(existsSync(join(codexHome, "hooks.json"))).toBe(true);
    expect(existsSync(join(codexHome, "config.toml"))).toBe(true);
    expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(false);
  });

  it("ships the standalone heartbeat hook in the published package", () => {
    const manifest = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../package.json", import.meta.url)),
        "utf8",
      ),
    ) as { files?: string[] };
    expect(manifest.files).toContain("hooks");
    expect(
      existsSync(
        fileURLToPath(
          new URL("../hooks/runtime-heartbeat.mjs", import.meta.url),
        ),
      ),
    ).toBe(true);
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
