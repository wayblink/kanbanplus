/**
 * The executable boundary for a refused configuration.
 *
 * The refusal itself is unit-tested in options.test.ts; what matters here is
 * that `ukb-server` reports it as EX_CONFIG (78) instead of "the process
 * crashed" (1), so a supervisor can act on it.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const dirs: string[] = [];
const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A home directory that never inherits the developer's own auth switch. */
function isolatedEnv(home: string, extra: NodeJS.ProcessEnv = {}) {
  const { UKB_AUTH: _auth, ...rest } = process.env;
  return {
    ...rest,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    ...extra,
  };
}

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "ukb-server-bin-test-"));
  dirs.push(home);
  return home;
}

function writeConfig(home: string, config: Record<string, unknown>): void {
  const dir = join(home, ".config", "ukb");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(config), "utf8");
}

/** Start the server on a non-loopback bind and wait until it is listening. */
function waitForListening(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(`server did not start: stdout=${stdout} stderr=${stderr}`),
      );
    }, 5000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("using-kanban server listening on")) {
        clearTimeout(timer);
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (stdout.includes("using-kanban server listening on")) {
        resolve({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          `server exited before listening (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
        ),
      );
    });
  });
}

describe("the ukb-server executable", () => {
  it("exits 78 and names the board directory when a bind needs an account", () => {
    const dir = mkdtempSync(join(tmpdir(), "ukb-server-bin-test-"));
    dirs.push(dir);

    const result = spawnSync(
      process.execPath,
      [bin, "--dir", dir, "--host", "0.0.0.0", "--port", "0"],
      { encoding: "utf8" },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(78);
    expect(result.stderr).toContain(
      "refusing to bind 0.0.0.0 without accounts",
    );
    expect(result.stderr).toContain(join(dir, ".ukb"));
  });

  it("documents --auth, UKB_AUTH and the config boundary in --help", () => {
    const result = spawnSync(process.execPath, [bin, "--help"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--auth on|off");
    expect(result.stdout).toContain("UKB_AUTH");
    expect(result.stdout).toContain("config.auth");
    expect(result.stdout).toContain("--open-access");
  });

  it("rejects invalid --auth and UKB_AUTH values", () => {
    const home = tempHome();
    const flag = spawnSync(
      process.execPath,
      [bin, "--dir", home, "--auth", "maybe"],
      { encoding: "utf8", env: isolatedEnv(home) },
    );
    expect(flag.status).toBe(1);
    expect(flag.stderr).toMatch(/--auth.*"maybe".*on\|off/i);

    const env = spawnSync(process.execPath, [bin, "--dir", home], {
      encoding: "utf8",
      env: isolatedEnv(home, { UKB_AUTH: "maybe" }),
    });
    expect(env.status).toBe(1);
    expect(env.stderr).toMatch(/UKB_AUTH.*"maybe".*on\|off/i);
  });

  it("ignores config.auth so a personal file cannot open a non-loopback bind", () => {
    const home = tempHome();
    writeConfig(home, { auth: false });

    const ignored = spawnSync(
      process.execPath,
      [bin, "--dir", home, "--host", "0.0.0.0", "--port", "0"],
      { encoding: "utf8", env: isolatedEnv(home) },
    );
    expect(ignored.status).toBe(78);
    expect(ignored.stderr).toContain(
      "refusing to bind 0.0.0.0 without accounts",
    );
  });

  it("accepts the extended on/off aliases on the flag and environment", async () => {
    const flagHome = tempHome();
    // config.auth is ignored by the standalone server, so an explicit flag
    // still decides even when the file says on.
    writeConfig(flagHome, { auth: true });
    const flag = await waitForListening(
      [
        "--dir",
        flagHome,
        "--auth",
        "disable",
        "--host",
        "0.0.0.0",
        "--port",
        "0",
      ],
      isolatedEnv(flagHome),
    );
    expect(flag.stdout).toContain("using-kanban server listening on");

    const equalsHome = tempHome();
    const equals = await waitForListening(
      [
        "--dir",
        equalsHome,
        "--auth=disabled",
        "--host",
        "0.0.0.0",
        "--port",
        "0",
      ],
      isolatedEnv(equalsHome),
    );
    expect(equals.stdout).toContain("using-kanban server listening on");

    const envHome = tempHome();
    writeConfig(envHome, { auth: true });
    const env = await waitForListening(
      ["--dir", envHome, "--host", "0.0.0.0", "--port", "0"],
      isolatedEnv(envHome, { UKB_AUTH: "disabled" }),
    );
    expect(env.stdout).toContain("using-kanban server listening on");
  });
});
