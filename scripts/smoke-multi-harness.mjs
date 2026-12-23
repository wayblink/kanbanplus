#!/usr/bin/env node
/* global document -- these callbacks run inside the Playwright page, not Node */
/**
 * Cross-harness runtime-telemetry acceptance smoke.
 *
 * Stages:
 *   A. No snapshot: Insights must say "Board estimated" / "Doing owners
 *      (estimated)", never "Runtime live".
 *   B. Four harnesses report at the same time through their real paths — the
 *      DSH reporter, the Pi heartbeat module, and the installed Claude Code
 *      and Codex hook commands. HTTP, the CLI pulse and a headless browser
 *      must agree on the merged runtime row, its harness sources and counts.
 *   B2. The server's 30s sampler has written today's UTC shard; the pulse
 *      exposes the sampled running count with gaps preserved.
 *   C1. Real Claude Code SubagentStop + SessionEnd clear its two writers:
 *      Claude's agents, counts and model contribution are excluded on the next
 *      successful read while the other three harnesses keep reporting. The
 *      fresh empty writers stay in `sources` until their TTL expires (the
 *      protocol invariant).
 *   C2. Those cleared snapshots are aged past 60s: the reader prunes them and
 *      the closed harness leaves `sources`; the other harnesses stay intact.
 *   D. Read-only presence check of the host's installed harnesses. No
 *      host binary is executed and no interactive client or external account
 *      is started.
 *
 * This joins the host ADAPTER entry points (the DSH reporter, the Pi heartbeat
 * module and the installed Claude Code / Codex hook commands), not four
 * interactive clients. It needs Node 26, a built workspace and Playwright
 * Chromium; run `pnpm -r build` first.
 *
 * Everything runs inside a throwaway directory with an isolated HOME and
 * USERPROFILE. The real ~/.ukb, ~/.config/ukb and harness config are never
 * used. Temporary `kb web` runs from an empty temp cwd behind random-token
 * auth. Cleanup is awaited before `[PASS]`; a cleanup (or interrupt) failure
 * makes the process exit non-zero. Remote Selenium variables
 * (`SELENIUM_REMOTE_URL` / `SELENIUM_REMOTE_HEADERS` /
 * `SELENIUM_REMOTE_CAPABILITIES`) are refused before any temp directory is
 * written: Playwright must launch a local isolated Chromium, never a remote
 * browser session.
 *
 * Run: node scripts/smoke-multi-harness.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/cli/dist/bin.js");
const CLI_HOOK = join(ROOT, "packages/cli/hooks/runtime-heartbeat.mjs");
const WEB_DIST = join(ROOT, "packages/web/dist/index.html");
const TELEMETRY_DIST = join(ROOT, "packages/telemetry/dist/index.js");
const DSH_LIVE = join(ROOT, "packages/dsh/src/live-agents.js");
const PI_HEARTBEAT = join(
  ROOT,
  "packages/pi/extensions/using-kanban/runtime-heartbeat.ts",
);
const HOST_PATH = process.env.PATH ?? "";
const PROJECT = "demo";
const TTL_MS = 60_000;
const REMOTE_SELENIUM_ENV_KEYS = [
  "SELENIUM_REMOTE_URL",
  "SELENIUM_REMOTE_HEADERS",
  "SELENIUM_REMOTE_CAPABILITIES",
];
const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const TEMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"];

const HOST_HARNESSES = ["pi", "claude", "codex"];

let workDir = null;
let parentTempEnvBackup = null;
let server = null;
let browser = null;
let browserLaunchPromise = null;
let dshReporter = null;
let piHeartbeat = null;
let exitCode = 0;
let interruptedBy = null;
let interrupted = false;
let cleanupPromise = null;
/**
 * Children observed leaving through `exit`/`close`, and children that never
 * spawned at all (a pid-less `error`). Once spawn succeeded an `error` event
 * — for example from a failed `kill()` — is never evidence of exit.
 */
const exitedChildren = new WeakSet();
const spawnFailedChildren = new WeakSet();

function log(message = "") {
  console.log(message);
}

function stage(name, title) {
  assertNotInterrupted();
  log(`\n[${name}] ${title}`);
}

function ok(message) {
  log(`  ✓ ${message}`);
}

function delay(ms) {
  assertNotInterrupted();
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/** Called before every new resource; a signal must stop the main flow. */
function assertNotInterrupted() {
  if (interrupted) {
    throw new Error(
      `interrupted by ${interruptedBy ?? "signal"}; refusing to start more work`,
    );
  }
}

function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Playwright creates playwright-artifacts-* and playwright_chromiumdev_profile-*
 * through os.tmpdir() in this parent process before validating the browser
 * executable. Point every temp-dir lookup at the throwaway workdir so a failed
 * launch cannot leave anything in the system temp directory.
 */
function isolateParentTempEnv(dir) {
  parentTempEnvBackup = {};
  for (const key of TEMP_ENV_KEYS) {
    parentTempEnvBackup[key] = process.env[key];
    process.env[key] = dir;
  }
}

function restoreParentTempEnv() {
  if (parentTempEnvBackup === null) return;
  for (const key of TEMP_ENV_KEYS) {
    const original = parentTempEnvBackup[key];
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  parentTempEnvBackup = null;
}

function findOnPath(name) {
  for (const dir of HOST_PATH.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function formatLocalClock(timestamp) {
  const date = new Date(timestamp);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function isChildGone(child) {
  return (
    child.exitCode !== null ||
    child.signalCode !== null ||
    exitedChildren.has(child) ||
    (child.pid === undefined && spawnFailedChildren.has(child))
  );
}

/** Version from a package.json next to (or one level above) an executable. */
function readPackageVersion(executable) {
  try {
    const real = realpathSync(executable);
    for (const candidate of [
      join(dirname(real), "package.json"),
      join(dirname(real), "..", "package.json"),
    ]) {
      if (!existsSync(candidate)) continue;
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      if (typeof parsed.version === "string" && parsed.version !== "") {
        return typeof parsed.name === "string" && parsed.name !== ""
          ? `${parsed.name}@${parsed.version}`
          : parsed.version;
      }
    }
  } catch {
    // A missing/unreadable package.json just means "version unknown".
  }
  return null;
}

/** Read the XML plist as text; do not launch plutil or any other host tool. */
function readAppVersion(plistPath) {
  try {
    const text = readFileSync(plistPath, "utf8");
    const match = text.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u,
    );
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Stop a spawned child and wait for its real `exit`/`close` event. SIGKILL is
 * a fallback, not a promise: we still wait for the process to be gone, and
 * reject cleanup if it does not exit — the caller then refuses to report PASS.
 * Only a pid-less `error` (spawn never completed) means "no process"; after a
 * successful spawn an `error` such as a failed `kill()` is recorded as a
 * cleanup failure and never mistaken for proof that the child exited.
 */
function stopServer(child) {
  if (!child || isChildGone(child)) return Promise.resolve();
  return new Promise((resolveStop, rejectStop) => {
    let settled = false;
    let graceTimer = null;
    let killTimer = null;
    let stopError = null;
    const recordError = (label, error) => {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `${label}: ${detail}`;
      stopError = stopError
        ? new Error(`${stopError.message}; ${message}`)
        : new Error(message);
    };
    const onGone = () => {
      exitedChildren.add(child);
      finish(stopError ?? undefined);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (graceTimer !== null) clearTimeout(graceTimer);
      if (killTimer !== null) clearTimeout(killTimer);
      child.off("exit", onGone);
      child.off("close", onGone);
      child.off("error", onError);
      if (error) rejectStop(error);
      else resolveStop();
    };
    const onError = (error) => {
      if (child.pid === undefined) {
        // The spawn itself failed, so there is no process to wait for.
        spawnFailedChildren.add(child);
        recordError("spawn", error);
        finish(stopError);
        return;
      }
      // A running child may emit `error` when a signal cannot be delivered
      // (EPERM, for example). It is still alive: keep waiting for exit/close.
      recordError("stop", error);
    };
    child.once("exit", onGone);
    child.once("close", onGone);
    child.on("error", onError);
    try {
      child.kill("SIGTERM");
    } catch (error) {
      recordError("SIGTERM", error);
    }
    graceTimer = setTimeout(() => {
      if (settled) return;
      if (isChildGone(child)) {
        onGone();
        return;
      }
      try {
        child.kill("SIGKILL");
      } catch (error) {
        recordError("SIGKILL", error);
      }
      killTimer = setTimeout(() => {
        if (settled) return;
        if (isChildGone(child)) {
          onGone();
          return;
        }
        finish(
          stopError
            ? new Error(
                `kb web (pid ${child.pid ?? "unknown"}) did not exit after SIGKILL (${stopError.message})`,
              )
            : new Error(
                `kb web (pid ${child.pid ?? "unknown"}) did not exit after SIGKILL`,
              ),
        );
      }, 5_000);
    }, 5_000);
    if (isChildGone(child)) onGone();
  });
}

/**
 * One ordered, idempotent cleanup pass shared by normal completion, failure
 * and signal handlers. Each step is awaited; errors are collected and force a
 * non-zero exit instead of being logged as an afterthought.
 */
function runCleanup() {
  if (cleanupPromise !== null) return cleanupPromise;
  cleanupPromise = (async () => {
    const errors = [];
    const step = async (name, action, successMessage) => {
      try {
        await action();
        log(`[cleanup] ${successMessage}`);
      } catch (error) {
        exitCode = 1;
        const detail =
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error);
        errors.push(`${name}: ${detail}`);
        log(`[cleanup] ${name} FAILED: ${detail}`);
      }
    };
    await step(
      "Pi heartbeat shutdown",
      async () => {
        const heartbeat = piHeartbeat;
        piHeartbeat = null;
        if (heartbeat) await heartbeat.shutdown();
      },
      "Pi heartbeat stopped",
    );
    await step(
      "DSH reporter dispose",
      () => {
        const reporter = dshReporter;
        dshReporter = null;
        if (reporter) reporter.dispose();
      },
      "DSH reporter disposed",
    );
    await step(
      "browser close",
      async () => {
        // An interrupt can arrive after chromium.launch() started but before
        // it resolved. Await that in-flight promise first so the browser it
        // creates is closed instead of leaking past cleanup.
        const pendingLaunch = browserLaunchPromise;
        browserLaunchPromise = null;
        let launchedFromPending = null;
        let pendingError = null;
        if (pendingLaunch) {
          try {
            launchedFromPending = await pendingLaunch;
          } catch (error) {
            pendingError = error;
          }
        }
        const current = browser;
        browser = null;
        const target = current ?? launchedFromPending;
        if (target) await target.close();
        if (pendingError) {
          throw new Error(
            `chromium.launch() failed while cleanup awaited it: ${
              pendingError instanceof Error
                ? pendingError.message
                : String(pendingError)
            }`,
          );
        }
      },
      "browser closed",
    );
    await step(
      "kb web stop",
      async () => {
        const child = server;
        server = null;
        if (!child) return;
        await stopServer(child);
        assert.ok(
          isChildGone(child),
          `kb web (pid ${child.pid ?? "unknown"}) is still running after stop`,
        );
      },
      "kb web exited and was awaited",
    );
    if (workDir) {
      const dir = workDir;
      await step(
        "remove throwaway workdir",
        () => {
          rmSync(dir, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
          assert.equal(
            existsSync(dir),
            false,
            `${dir} still exists after removal`,
          );
          workDir = null;
        },
        `removed throwaway workdir ${dir}`,
      );
    }
    if (errors.length > 0) {
      exitCode = 1;
      log(`[cleanup] finished with ${errors.length} error(s)`);
    } else {
      log("[cleanup] all resources stopped; throwaway workdir is gone");
    }
    return errors;
  })();
  return cleanupPromise;
}

function handleSignal(signal) {
  if (interruptedBy !== null) {
    // A second interrupt means the operator wants out immediately.
    process.exit(1);
  }
  interrupted = true;
  interruptedBy = signal;
  exitCode = 1;
  log(`\n[interrupt] ${signal} received; cleaning up in order`);
  void runCleanup().then(() => {
    console.error(`\n[FAIL] interrupted by ${signal}`);
    process.exit(exitCode === 0 ? 1 : exitCode);
  });
}

const signalHandlers = new Map();
for (const signal of INTERRUPT_SIGNALS) {
  const handler = () => handleSignal(signal);
  signalHandlers.set(signal, handler);
  process.on(signal, handler);
}

function removeSignalHandlers() {
  for (const [signal, handler] of signalHandlers) {
    process.off(signal, handler);
  }
  signalHandlers.clear();
}

async function main() {
  // Playwright turns these variables into a remote Selenium session before
  // launching Chromium. Refuse before any temp directory or file is created;
  // this smoke must only ever start a local, isolated browser.
  const remoteSeleniumKeys = REMOTE_SELENIUM_ENV_KEYS.filter((key) => {
    const value = process.env[key];
    return typeof value === "string" && value !== "";
  });
  if (remoteSeleniumKeys.length > 0) {
    throw new Error(
      `refusing to run the smoke: ${remoteSeleniumKeys.join(
        ", ",
      )} is set, so Playwright would connect to a remote Selenium browser instead of launching an isolated local Chromium. Unset ${
        remoteSeleniumKeys.length === 1 ? "it" : "them"
      } and rerun. No temporary directory or browser session was created.`,
    );
  }
  assertNotInterrupted();
  if (process.platform === "win32") {
    // HOME/XDG do not isolate Windows; USERPROFILE/HOMEDRIVE/HOMEPATH and
    // APPDATA/LOCALAPPDATA would each need proof. Refuse before writing
    // anything rather than risk touching the operator's real harness config.
    throw new Error(
      "smoke-multi-harness requires a POSIX host: Windows HOME/USERPROFILE isolation is not verified; refusing before creating any temporary files",
    );
  }
  for (const required of [
    CLI,
    CLI_HOOK,
    WEB_DIST,
    TELEMETRY_DIST,
    DSH_LIVE,
    PI_HEARTBEAT,
  ]) {
    assert.ok(
      existsSync(required),
      `missing ${required}; run \`pnpm -r build\` before this smoke`,
    );
  }
  workDir = mkdtempSync(join(tmpdir(), "kb-multi-harness-smoke-"));
  assert.ok(
    workDir.startsWith(tmpdir()),
    "smoke workdir must stay under tmpdir",
  );
  const boardDir = join(workDir, "board");
  const projectDir = join(workDir, "project");
  const homeDir = join(workDir, "home");
  const webCwd = join(workDir, "web");
  for (const dir of [
    boardDir,
    projectDir,
    homeDir,
    webCwd,
    join(projectDir, PROJECT),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  // Never let the smoke inherit the operator's server, credentials, storage
  // or harness config location. Node's os.homedir() prefers USERPROFILE on
  // Windows, while HOME + XDG_* cover POSIX; set both and clear the Windows
  // drive/path pair so no child can fall back to the real user's profile.
  // UKB_DIR points every child at the temporary board.
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("UKB_") || key === "DATABASE_URL") delete childEnv[key];
  }
  delete childEnv.CODEX_HOME;
  delete childEnv.HOMEDRIVE;
  delete childEnv.HOMEPATH;
  Object.assign(childEnv, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_STATE_HOME: join(homeDir, ".local", "state"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    UKB_DIR: boardDir,
    UKB_AGENT: "smoke-3907",
    UKB_AGENT_TYPE: "agent",
    UKB_MACHINE_NAME: "smoke-3907",
    UKB_OWNER: "smoke-3907",
  });
  // The browser gets its own isolated environment, with every remote-browser
  // variable removed again in case something mutated process.env after the
  // startup refusal above.
  const browserEnv = { ...process.env };
  for (const key of REMOTE_SELENIUM_ENV_KEYS) delete browserEnv[key];
  Object.assign(browserEnv, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_STATE_HOME: join(homeDir, ".local", "state"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
  });

  const telemetry = await import(pathToFileURL(TELEMETRY_DIST).href);
  const {
    readRuntimeAgentsSnapshot,
    runtimeSnapshotPath,
    writeRuntimeAgentSnapshot,
  } = telemetry;
  const { createDshRuntimeReporter } = await import(
    pathToFileURL(DSH_LIVE).href
  );
  const { createPiRuntimeHeartbeat } = await import(
    pathToFileURL(PI_HEARTBEAT).href
  );

  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch (error) {
    throw new Error(
      `Playwright is not installed (${error instanceof Error ? error.message : String(error)}). ` +
        "Run `pnpm install --frozen-lockfile` first.",
    );
  }
  // Check the executable before launching: Playwright would otherwise create
  // its temp directories in the parent first and only then fail the launch.
  const chromiumExecutable = chromium.executablePath();
  if (!isExecutableFile(chromiumExecutable)) {
    throw new Error(
      `Playwright Chromium is missing or not executable at ${chromiumExecutable}. ` +
        "Run `pnpm exec playwright install chromium` and retry this smoke. " +
        "No browser profile was created.",
    );
  }

  const runCli = (args, options = {}) => {
    assertNotInterrupted();
    const result = spawnSync(process.execPath, [CLI, ...args], {
      cwd: projectDir,
      env: childEnv,
      encoding: "utf8",
      timeout: 30_000,
      ...options,
    });
    if (result.error) {
      throw new Error(`kb ${args.join(" ")} failed: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `kb ${args.join(" ")} exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    }
    return result.stdout;
  };

  const hookDir = join(homeDir, ".config", "ukb", "hooks");
  const claudeSettingsPath = join(projectDir, ".claude", "settings.json");
  const codexSettingsPath = join(homeDir, ".codex", "hooks.json");

  // Install the real hooks into the isolated project/home. `init` also records
  // the CLI invocation used by the hooks; both harnesses call the same script
  // with their own --source.
  runCli(["init", "--for", "claude-code", "--local", "--project", projectDir]);
  runCli(["init", "--for", "codex", "--local", "--project", projectDir]);
  assert.ok(
    existsSync(join(hookDir, "runtime-heartbeat.mjs")),
    "Claude Code / Codex init did not install runtime-heartbeat.mjs",
  );
  assert.ok(
    existsSync(join(hookDir, "cli.json")),
    "init did not write the hook CLI invocation",
  );
  for (const [label, path] of [
    ["Claude Code", claudeSettingsPath],
    ["Codex", codexSettingsPath],
  ]) {
    const settings = JSON.parse(readFileSync(path, "utf8"));
    const events = Object.keys(settings.hooks ?? {}).sort();
    assert.deepEqual(
      events,
      [
        "PostToolUse",
        "PreToolUse",
        "SessionEnd",
        "SessionStart",
        "Stop",
        "SubagentStart",
        "SubagentStop",
        "UserPromptSubmit",
      ],
      `${label} hooks.json/settings.json must contain the eight lifecycle events`,
    );
    for (const event of events) {
      const groups = settings.hooks[event];
      const hook = groups
        .flatMap((group) => group.hooks ?? [])
        .find(
          (candidate) =>
            typeof candidate.command === "string" &&
            candidate.command.includes("runtime-heartbeat.mjs"),
        );
      assert.ok(hook, `${label} ${event} has no runtime-heartbeat command`);
      assert.equal(hook.type, "command", `${label} ${event} hook type`);
      assert.equal(hook.timeout, 2, `${label} ${event} hook timeout`);
      assert.notEqual(
        hook.async,
        true,
        `${label} ${event} must stay synchronous so a late hook cannot overwrite a cleared writer`,
      );
    }
  }
  ok(
    "installed 8 synchronous hooks each for Claude Code and Codex into the isolated HOME",
  );

  const hookCommandFor = (settingsPath, event) => {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    for (const group of settings.hooks?.[event] ?? []) {
      for (const hook of group.hooks ?? []) {
        if (
          typeof hook.command === "string" &&
          hook.command.includes("runtime-heartbeat.mjs")
        ) {
          return hook.command;
        }
      }
    }
    throw new Error(`no runtime hook command for ${event} in ${settingsPath}`);
  };

  const runHook = (settingsPath, event, payload) => {
    assertNotInterrupted();
    const command = hookCommandFor(settingsPath, event);
    const result = spawnSync(command, {
      shell: true,
      cwd: projectDir,
      env: childEnv,
      input: `${JSON.stringify(payload)}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.error) {
      throw new Error(`${event} hook failed to start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `${event} hook exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    }
  };

  const runtimeDir = join(boardDir, ".ukb", "runtime-agents");
  const snapshotFiles = () => {
    if (!existsSync(runtimeDir)) return [];
    return readdirSync(runtimeDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const path = join(runtimeDir, name);
        return { path, snapshot: JSON.parse(readFileSync(path, "utf8")) };
      });
  };
  const snapshotOf = (writerId) => {
    const path = runtimeSnapshotPath(boardDir, writerId);
    assert.ok(existsSync(path), `missing snapshot for writer ${writerId}`);
    return JSON.parse(readFileSync(path, "utf8"));
  };
  /** The freshness pair the reader derives from the fresh writer files. */
  const freshTimeline = () => {
    const fresh = snapshotFiles().filter(
      (file) => Date.parse(file.snapshot.updatedAt) >= Date.now() - TTL_MS,
    );
    if (fresh.length === 0) return null;
    return {
      updatedAt: new Date(
        Math.max(...fresh.map((file) => Date.parse(file.snapshot.updatedAt))),
      ).toISOString(),
      expiresAt: new Date(
        Math.min(
          ...fresh.map((file) => Date.parse(file.snapshot.updatedAt) + TTL_MS),
        ),
      ).toISOString(),
    };
  };
  const historyDir = join(boardDir, ".ukb", "runtime-history");
  const shardNameForTimestamp = (ts) =>
    `${new Date(ts).toISOString().slice(0, 10)}.jsonl`;
  /**
   * Read every shard in the temporary board and pin each record to the shard
   * named after its own UTC timestamp. Any mix-up is a hard failure, not a
   * silent pass through whatever files happen to exist.
   */
  const readHistoryRecords = () => {
    if (!existsSync(historyDir)) return [];
    const records = [];
    const names = readdirSync(historyDir)
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name))
      .sort();
    for (const name of names) {
      const text = readFileSync(join(historyDir, name), "utf8");
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        const record = JSON.parse(line);
        assert.equal(record.schemaVersion, 1, `${name} schemaVersion`);
        assert.ok(
          Number.isFinite(Date.parse(record.ts)),
          `${name} has an invalid ts ${JSON.stringify(record.ts)}`,
        );
        assert.equal(
          new Date(record.ts).toISOString().slice(0, 10),
          name.slice(0, 10),
          `sample ts ${record.ts} must live in the shard named after its UTC day`,
        );
        records.push({ ...record, file: name });
      }
    }
    return records;
  };
  const appendHistoryRecord = (record) => {
    mkdirSync(historyDir, { recursive: true });
    appendFileSync(
      join(historyDir, shardNameForTimestamp(record.ts)),
      `${JSON.stringify(record)}\n`,
      "utf8",
    );
  };

  const hookCwd = join(projectDir, PROJECT);
  const claudeMain = "claude-smoke-session";
  const claudeSub = "claude-sub";
  const codexMain = "codex-smoke-session";
  const dshWriter = "dsh:3907:smoke";
  const claudeMainWriter = `claude-code:${claudeMain}`;
  const claudeSubWriter = `claude-code:${claudeMain}:${claudeSub}`;
  const codexWriter = `codex:${codexMain}`;

  // Seed a Doing card so stage A has a real board-derived owner. This happens
  // before any harness writes a snapshot.
  runCli(["add", "Runtime fallback acceptance card", "--project", PROJECT]);
  runCli([
    "claim",
    "1",
    "--agent",
    "dev-1",
    "--agent-type",
    "agent",
    "--model",
    "deepseek/deepseek-v4.1-flash-working",
  ]);

  // Accounts make reads token-gated even on loopback, so `--auth on` really
  // protects `/api/insights` instead of leaving the loopback read exemption
  // open. The token and password are fresh for every run and never logged.
  const token = randomBytes(16).toString("hex");
  const password = randomBytes(16).toString("hex");
  runCli(["user", "add", "smoke", "--password-stdin"], {
    input: `${password}\n`,
  });

  // Start the real built `kb web` process on an OS-assigned loopback port,
  // from an empty temporary cwd so its default doc roots never include the
  // real repository. Capture the real token-bearing banner URL.
  let serverStdout = "";
  let serverStderr = "";
  let serverRuntimeError = null;
  const serverUrl = await new Promise((resolveUrl, rejectUrl) => {
    let settled = false;
    let timer = null;
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (error) rejectUrl(error);
      else resolveUrl(url);
    };
    assertNotInterrupted();
    server = spawn(
      process.execPath,
      [
        CLI,
        "web",
        "--dir",
        boardDir,
        "--port",
        "0",
        "--no-open",
        "--auth",
        "on",
        "--token",
        token,
      ],
      { cwd: webCwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    const child = server;
    child.once("exit", () => exitedChildren.add(child));
    child.once("close", () => exitedChildren.add(child));
    child.on("error", (error) => {
      if (child.pid === undefined) {
        // Spawn never completed: there is no process to wait for.
        spawnFailedChildren.add(child);
        serverRuntimeError = error;
        finish(
          new Error(
            `kb web failed to spawn: ${error.message}\nstdout: ${serverStdout}\nstderr: ${serverStderr}`,
          ),
        );
        return;
      }
      // Once spawned, an error (for example a failed kill during cleanup) is
      // not evidence that the process exited. Cleanup records it and awaits
      // exit/close; the URL wait stays governed by exit/close/timeout.
      serverRuntimeError = error;
    });
    child.once("exit", (code, signal) => {
      finish(
        new Error(
          `kb web exited before reporting a URL (code ${code}, signal ${signal})\nstdout: ${serverStdout}\nstderr: ${serverStderr}`,
        ),
      );
    });
    child.once("close", (code, signal) => {
      finish(
        new Error(
          `kb web closed before reporting a URL (code ${code}, signal ${signal})\nstdout: ${serverStdout}\nstderr: ${serverStderr}`,
        ),
      );
    });
    timer = setTimeout(() => {
      finish(
        new Error(
          `kb web did not print its URL within 20s\nstdout: ${serverStdout}\nstderr: ${serverStderr}`,
        ),
      );
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      serverStdout += chunk;
      const match = serverStdout.match(/KanbanPlus\s+—\s+(https?:\/\/\S+)/u);
      if (match) finish(null, match[1]);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      serverStderr += chunk;
    });
  });
  assert.equal(
    new URL(serverUrl).searchParams.get("token"),
    token,
    "the captured kb web banner URL must carry the generated random token",
  );
  const serverOrigin = new URL(serverUrl).origin;
  {
    const denied = await fetch(
      `${serverOrigin}/api/insights?days=30&tz=Asia%2FShanghai`,
    );
    await denied.body?.cancel();
    assert.equal(
      denied.status,
      401,
      "GET /api/insights without a token must be rejected (no anonymous read)",
    );
  }
  ok(
    `real kb web is listening at ${serverOrigin} from a temp cwd; random-token URL captured, tokenless GET /api/insights → 401`,
  );
  assert.equal(serverRuntimeError, null, "kb web emitted an early error");

  assertNotInterrupted();
  const pwTmpDir = join(workDir, "playwright-tmp");
  mkdirSync(pwTmpDir, { recursive: true });
  isolateParentTempEnv(pwTmpDir);
  Object.assign(browserEnv, {
    TMPDIR: pwTmpDir,
    TMP: pwTmpDir,
    TEMP: pwTmpDir,
  });
  browserLaunchPromise = chromium.launch({
    headless: true,
    // Playwright installs its own SIGINT handler that exits(130) before our
    // cleanup can finish. Keep signal ownership in this script only.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    // Never inherit remote Selenium settings, and keep browser state in the
    // same throwaway HOME/XDG tree as the rest of the smoke.
    env: browserEnv,
  });
  let launchedBrowser;
  try {
    launchedBrowser = await browserLaunchPromise;
  } catch (error) {
    browserLaunchPromise = null;
    throw error;
  }
  // If a signal arrived while launch was in flight, cleanup owns closing the
  // browser it just resolved; do not let the main flow acquire more resources.
  assertNotInterrupted();
  browser = launchedBrowser;
  browserLaunchPromise = null;
  assertNotInterrupted();
  const context = await browser.newContext({
    locale: "en-US",
    timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
  });
  assertNotInterrupted();
  const page = await context.newPage();
  assertNotInterrupted();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  // Evidence from the page's own wire, not from an independent Node fetch:
  // every /api/insights response the browser actually received, its receive
  // time and decoded body, plus any failed request.
  const insightsResponses = [];
  const insightsRequestFailures = [];
  let nextInsightsResponseId = 1;
  const isInsightsApiUrl = (rawUrl) => {
    try {
      return new URL(rawUrl).pathname === "/api/insights";
    } catch {
      return false;
    }
  };
  page.on("response", (response) => {
    if (!isInsightsApiUrl(response.url())) return;
    const entry = {
      id: nextInsightsResponseId++,
      url: response.url(),
      status: response.status(),
      receivedAt: Date.now(),
      body: null,
      bodyError: null,
      settled: null,
    };
    entry.settled = response
      .json()
      .then((body) => {
        entry.body = body;
      })
      .catch((error) => {
        entry.bodyError =
          error instanceof Error ? error.message : String(error);
      });
    insightsResponses.push(entry);
  });
  page.on("requestfailed", (request) => {
    if (!isInsightsApiUrl(request.url())) return;
    insightsRequestFailures.push({
      url: request.url(),
      failedAt: Date.now(),
      failure: request.failure()?.errorText ?? "unknown",
    });
  });
  /** Wait until every captured response body has been decoded. */
  const settledInsightsResponses = async () => {
    await Promise.all(insightsResponses.map((entry) => entry.settled));
    return insightsResponses;
  };
  /**
   * Reload the insights page and return the first response index that may
   * belong to this navigation. Callers must match only
   * `insightsResponses.slice(sinceIdx)` so a response received for an older
   * reload can never be credited to the current cockpit.
   */
  const reloadInsights = async () => {
    const sinceIdx = insightsResponses.length;
    assertNotInterrupted();
    await page.reload({ waitUntil: "domcontentloaded" });
    return sinceIdx;
  };
  const insightsUrl = `${serverUrl}#/insights`;

  const fetchInsights = async () => {
    assertNotInterrupted();
    const response = await fetch(
      `${serverOrigin}/api/insights?days=30&tz=Asia%2FShanghai`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    assert.equal(
      response.status,
      200,
      `GET /api/insights returned HTTP ${response.status}`,
    );
    return response.json();
  };

  const pulse = () => {
    assertNotInterrupted();
    return JSON.parse(
      runCli([
        "board",
        "--json",
        "--brief",
        "--pulse",
        "--tz",
        "Asia/Shanghai",
      ]),
    );
  };

  const readCockpit = async () =>
    page.evaluate(() => {
      const text = (selector) =>
        document.querySelector(selector)?.textContent?.trim() ?? null;
      const pills = {};
      for (const pill of document.querySelectorAll(
        ".hero-agents .model-pill",
      )) {
        const name = pill.querySelector(".model-name")?.textContent?.trim();
        const count = Number(
          pill.querySelector(".model-count")?.textContent?.trim(),
        );
        if (name) pills[name] = count;
      }
      return {
        state: document.querySelector(".cockpit")?.dataset.liveState ?? null,
        badge: text(".cockpit-live-controls .cockpit-source-chip"),
        harness: text(".cockpit-harness"),
        updated: text(".cockpit-updated"),
        rowTag: text(".cockpit-live-row .cockpit-row-tag"),
        title: text(".hero-agents .pulse-stat-label"),
        active: text(".hero-agents .pulse-stat-value"),
        note: text(".hero-agents .pulse-stat-note"),
        liveNote: text(".cockpit-live-note"),
        models: pills,
        runtimeLiveShown: (
          document.querySelector("#insights")?.innerText ?? ""
        ).includes("Runtime live"),
      };
    });

  const waitCockpit = async ({ state, active, harness = undefined }) => {
    await page.waitForFunction(
      ({ wantedState, wantedActive, wantedHarness }) => {
        const cockpit = document.querySelector(".cockpit");
        if (cockpit?.dataset.liveState !== wantedState) return false;
        if (
          document
            .querySelector(".hero-agents .pulse-stat-value")
            ?.textContent?.trim() !== String(wantedActive)
        ) {
          return false;
        }
        if (wantedHarness !== null) {
          return (
            (document.querySelector(".cockpit-harness")?.textContent?.trim() ??
              "") === wantedHarness
          );
        }
        return true;
      },
      {
        wantedState: state,
        wantedActive: active,
        wantedHarness: harness === undefined ? null : harness,
      },
      { timeout: 20_000 },
    );
    return readCockpit();
  };

  const assertNoPageErrors = () => {
    assert.deepEqual(
      pageErrors,
      [],
      `browser page errors: ${pageErrors.join("; ")}`,
    );
  };

  const modelsText = (live) =>
    live.models.map((model) => `${model.family}:${model.agents}`).join(",");

  // ------------------------------------------------------------------ A
  stage("A", "no snapshot: the board falls back to estimated Doing owners");
  assert.equal(
    existsSync(runtimeDir),
    false,
    "no runtime snapshot directory may exist before stage B",
  );
  {
    const insights = await fetchInsights();
    assert.equal(insights.live.source, "board");
    assert.equal(insights.live.activeAgents, 1);
    assert.equal(insights.live.sources, undefined);
    assert.equal(insights.live.updatedAt, undefined);
    assert.equal(insights.live.expiresAt, undefined);
    ok(
      `GET /api/insights: live.source=board, activeAgents=1 (model ${modelsText(insights.live)})`,
    );

    await page.goto(insightsUrl, { waitUntil: "domcontentloaded" });
    const cockpit = await waitCockpit({ state: "board", active: 1 });
    assert.equal(cockpit.badge, "Board estimated");
    assert.equal(cockpit.title, "Doing owners (estimated)");
    assert.equal(cockpit.active, "1");
    assert.equal(cockpit.models.DeepSeek, 1);
    assert.equal(cockpit.harness, null);
    assert.match(cockpit.updated ?? "", /^Fetched \d{2}:\d{2}:\d{2}$/u);
    assert.equal(cockpit.runtimeLiveShown, false);
    assert.equal(cockpit.rowTag, "Board estimate · NOW");
    assertNoPageErrors();
    ok(
      `Playwright: "Board estimated", "Doing owners (estimated)", "${cockpit.updated}" (fetched, not snapshot time), no "Runtime live", no harness chips`,
    );
  }
  // The sampler ticks once at server start, while stage A has no snapshot at
  // all. That tick must be an explicit gap marker, not a fabricated zero.
  let stageAMissing = null;
  const stageAHistoryDeadline = Date.now() + 5_000;
  while (Date.now() < stageAHistoryDeadline) {
    stageAMissing = readHistoryRecords().find(
      (record) => record.missing === true,
    );
    if (stageAMissing) break;
    await delay(100);
  }
  assert.ok(
    stageAMissing,
    "stage A: the sampler wrote no missing:true gap marker while no snapshot existed",
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(stageAMissing, "running"),
    false,
    "a stage A gap marker must not carry running:0",
  );
  const stageBStartedAt = Date.now();
  assert.ok(
    Date.parse(stageAMissing.ts) <= stageBStartedAt,
    `stage A gap marker ts ${stageAMissing.ts} must precede stage B reporting`,
  );
  assert.equal(
    stageAMissing.file,
    shardNameForTimestamp(stageAMissing.ts),
    "stage A gap marker must live in the UTC-day shard named by its own ts",
  );
  ok(
    `stage A gap: sampler wrote missing:true (no running field) at ${stageAMissing.ts} into ${stageAMissing.file}`,
  );

  // ------------------------------------------------------------------ B
  stage(
    "B",
    "four harnesses report at once through the DSH reporter, Pi heartbeat and installed hooks",
  );
  // DSH: real Host reporter, polling every 2s while the test runs. Each agent
  // carries the session header shape the reporter reads.
  assertNotInterrupted();
  dshReporter = createDshRuntimeReporter({
    dir: boardDir,
    writerId: dshWriter,
    agents: {
      list: () => [
        {
          id: "dsh-smoke-main",
          status: "running",
          model: {
            current: () => ({
              provider: "deepseek",
              model: "deepseek-v4.1-flash-working",
            }),
          },
          session: {
            header: { id: "dsh-smoke-main", cwd: hookCwd },
          },
        },
        {
          id: "dsh-smoke-sub",
          status: "running",
          model: {
            current: () => ({
              provider: "deepseek",
              model: "deepseek-v4.1-flash-working",
            }),
          },
          session: {
            header: {
              id: "dsh-smoke-sub",
              parentSession: "dsh-smoke-main",
              origin: "subagent",
              cwd: hookCwd,
            },
          },
        },
      ],
    },
    intervalMs: 2_000,
  });
  dshReporter.start();
  assert.equal(
    dshReporter.report(),
    true,
    "DSH reporter did not write its snapshot",
  );

  // Pi: the real TypeScript heartbeat module, writing through the shared
  // telemetry writer exactly as the extension does.
  const piCtx = {
    sessionId: "pi-smoke-session",
    cwd: hookCwd,
    model: { provider: "anthropic", id: "claude-opus-4-5" },
    isIdle: () => true,
  };
  const piErrors = [];
  assertNotInterrupted();
  piHeartbeat = createPiRuntimeHeartbeat({
    write: (snapshot) => writeRuntimeAgentSnapshot(boardDir, snapshot),
    onError: (error) => piErrors.push(String(error)),
  });
  await piHeartbeat.start(piCtx);
  assert.equal(
    snapshotOf(`pi:${process.pid}:pi-smoke-session`).agents[0].status,
    "idle",
  );
  await piHeartbeat.agentStart(piCtx);
  assert.deepEqual(piErrors, []);
  ok("Pi heartbeat started → idle → running through createPiRuntimeHeartbeat");

  // Claude Code: execute the command the installer wrote into
  // .claude/settings.json. SessionStart caches model/cwd; PreToolUse omits
  // both to prove the 24h per-writer cache is used; SubagentStart adds a child.
  runHook(claudeSettingsPath, "SessionStart", {
    session_id: claudeMain,
    hook_event_name: "SessionStart",
    cwd: hookCwd,
    model: "anthropic/claude-sonnet-4-5",
  });
  let claudeSnapshot = snapshotOf(claudeMainWriter);
  assert.equal(claudeSnapshot.agents.length, 1);
  assert.equal(claudeSnapshot.agents[0].status, "idle");
  assert.equal(claudeSnapshot.agents[0].kind, "main");
  assert.equal(claudeSnapshot.agents[0].model, "anthropic/claude-sonnet-4-5");
  runHook(claudeSettingsPath, "PreToolUse", {
    session_id: claudeMain,
    hook_event_name: "PreToolUse",
  });
  claudeSnapshot = snapshotOf(claudeMainWriter);
  assert.equal(claudeSnapshot.agents[0].status, "running");
  assert.equal(
    claudeSnapshot.agents[0].model,
    "anthropic/claude-sonnet-4-5",
    "PreToolUse without a model must reuse the SessionStart cache",
  );
  assert.equal(
    claudeSnapshot.agents[0].cwd,
    hookCwd,
    "PreToolUse without a cwd must reuse the SessionStart cache",
  );
  runHook(claudeSettingsPath, "SubagentStart", {
    session_id: claudeMain,
    hook_event_name: "SubagentStart",
    agent_id: claudeSub,
    cwd: hookCwd,
    model: "anthropic/claude-haiku-4-5",
  });
  const claudeSubSnapshot = snapshotOf(claudeSubWriter);
  assert.equal(claudeSubSnapshot.agents.length, 1);
  assert.equal(claudeSubSnapshot.agents[0].kind, "subagent");
  assert.equal(claudeSubSnapshot.agents[0].status, "running");
  assert.equal(claudeSubSnapshot.agents[0].parentId, claudeMain);
  ok(
    "Claude Code installed hook: SessionStart idle → PreToolUse running (cached model/cwd) → SubagentStart child",
  );

  // Codex: same installed script, the command from its own hooks.json.
  runHook(codexSettingsPath, "PreToolUse", {
    session_id: codexMain,
    hook_event_name: "PreToolUse",
    cwd: hookCwd,
    model: "openai/gpt-5.3-codex",
  });
  const codexSnapshot = snapshotOf(codexWriter);
  assert.equal(codexSnapshot.agents.length, 1);
  assert.equal(codexSnapshot.agents[0].status, "running");
  assert.equal(codexSnapshot.agents[0].model, "openai/gpt-5.3-codex");
  ok("Codex installed hook: PreToolUse running with one main agent");

  const filesInB = snapshotFiles();
  assert.equal(
    filesInB.length,
    5,
    `expected 5 writer files (DSH, Pi, two Claude Code, Codex), got ${filesInB
      .map((file) => file.snapshot.writerId)
      .join(", ")}`,
  );
  assert.equal(
    filesInB.reduce((sum, file) => sum + file.snapshot.agents.length, 0),
    6,
    "expected six reported agents across the five writers",
  );

  // The updatedAt/expiresAt pair must describe the same files the reader saw.
  // Retry if a live 2s/15s writer refreshed between the response and our read.
  let insightsB = null;
  let expectedFreshness = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    insightsB = await fetchInsights();
    const live = insightsB.live;
    const timeline = freshTimeline();
    if (timeline === null) continue;
    if (
      live.updatedAt === timeline.updatedAt &&
      live.expiresAt === timeline.expiresAt
    ) {
      expectedFreshness = timeline;
      break;
    }
    await delay(100);
  }
  assert.ok(
    expectedFreshness,
    "live.updatedAt/expiresAt did not match fresh writers",
  );
  assert.equal(insightsB.live.source, "runtime");
  assert.deepEqual(insightsB.live.sources, [
    "claude-code",
    "codex",
    "dsh",
    "pi",
  ]);
  assert.equal(insightsB.live.activeAgents, 6);
  assert.equal(insightsB.live.runningAgents, 6);
  assert.equal(insightsB.live.orchestratingAgents, 0);
  assert.equal(insightsB.live.idleAgents, 0);
  assert.equal(insightsB.live.mainAgents, 4);
  assert.equal(insightsB.live.subagents, 2);
  assert.equal(insightsB.live.ttlMs, 60_000);
  assert.equal(insightsB.live.updatedAt, expectedFreshness.updatedAt);
  assert.equal(insightsB.live.expiresAt, expectedFreshness.expiresAt);
  assert.ok(
    Date.parse(insightsB.live.expiresAt) > Date.parse(insightsB.live.updatedAt),
  );
  assert.equal(modelsText(insightsB.live), "claude:3,deepseek:2,gpt:1");
  ok(
    `GET /api/insights: source=runtime, sources=${insightsB.live.sources.join(
      ", ",
    )}, active=${insightsB.live.activeAgents} (running ${insightsB.live.runningAgents} / idle ${insightsB.live.idleAgents}), main=${insightsB.live.mainAgents}, sub=${insightsB.live.subagents}, models=${modelsText(
      insightsB.live,
    )}`,
  );
  ok(
    `freshness exact: updatedAt=${insightsB.live.updatedAt}, expiresAt=${insightsB.live.expiresAt}, ttlMs=${insightsB.live.ttlMs}`,
  );

  let pulseB = null;
  let pulseFresh = false;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    pulseB = pulse();
    const timeline = freshTimeline();
    if (
      timeline !== null &&
      pulseB.live.updatedAt === timeline.updatedAt &&
      pulseB.live.expiresAt === timeline.expiresAt
    ) {
      pulseFresh = true;
      break;
    }
    await delay(100);
  }
  assert.ok(
    pulseFresh,
    "kb board --pulse updatedAt/expiresAt did not match the fresh writers",
  );
  assert.equal(pulseB.live.source, "runtime");
  assert.deepEqual(pulseB.live.sources, insightsB.live.sources);
  assert.equal(pulseB.live.activeAgents, insightsB.live.activeAgents);
  assert.equal(pulseB.live.runningAgents, insightsB.live.runningAgents);
  assert.equal(pulseB.live.idleAgents, insightsB.live.idleAgents);
  assert.equal(pulseB.live.mainAgents, insightsB.live.mainAgents);
  assert.equal(pulseB.live.subagents, insightsB.live.subagents);
  assert.ok(
    Date.parse(pulseB.live.expiresAt) > Date.parse(pulseB.live.updatedAt),
  );
  assert.equal(pulseB.live.ttlMs, 60_000);
  ok(
    "kb board --json --brief --pulse: same runtime live frame, sources, counts and freshness",
  );

  let sinceIdxB = await reloadInsights();
  let cockpitB = await waitCockpit({
    state: "runtime",
    active: 6,
    harness: "Harness sources: claude-code, codex, dsh, pi",
  });
  assert.equal(cockpitB.badge, "Runtime live");
  assert.equal(cockpitB.title, "Active Agents · Runtime");
  assert.equal(cockpitB.rowTag, "Live status · NOW");
  assert.equal(
    cockpitB.note,
    "4 main · 2 sub-agents · 0 orchestrating · 0 idle",
  );
  assert.deepEqual(cockpitB.models, { Claude: 3, DeepSeek: 2, GPT: 1 });
  assert.match(cockpitB.updated ?? "", /^Updated \d{2}:\d{2}:\d{2}$/u);
  assert.equal(cockpitB.runtimeLiveShown, true);
  // The label must be the snapshot's own UTC instant rendered in local time,
  // not the moment the page received the response. Compare it against the
  // actual /api/insights response the page consumed (captured from its wire),
  // not an independent Node fetch that could race a 2s writer; also require
  // the snapshot to be at least a full second old when the page received it.
  let clockProof = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (attempt > 0) {
      await delay(61 + (attempt % 7) * 43);
      sinceIdxB = await reloadInsights();
      cockpitB = await waitCockpit({
        state: "runtime",
        active: 6,
        harness: "Harness sources: claude-code, codex, dsh, pi",
      });
    }
    const shown = cockpitB.updated ?? "";
    const readAt = Date.now();
    await settledInsightsResponses();
    const matching = insightsResponses
      .slice(sinceIdxB)
      .filter(
        (entry) =>
          entry.receivedAt <= readAt &&
          entry.status === 200 &&
          entry.body?.live?.source === "runtime" &&
          typeof entry.body.live.updatedAt === "string" &&
          `Updated ${formatLocalClock(entry.body.live.updatedAt)}` === shown,
      );
    const pageResponse = matching.at(-1);
    if (!pageResponse) continue;
    const updatedAt = pageResponse.body.live.updatedAt;
    const ageAtReceiptMs = pageResponse.receivedAt - Date.parse(updatedAt);
    if (!(ageAtReceiptMs >= 1_000)) continue;
    if ((await readCockpit()).updated !== shown) continue;
    clockProof = {
      shown,
      updatedAt,
      responseId: pageResponse.id,
      responseStatus: pageResponse.status,
      receivedAt: pageResponse.receivedAt,
      ageAtReceiptMs,
    };
    break;
  }
  assert.ok(
    clockProof,
    "Playwright Updated label never matched live.updatedAt from an actual /api/insights response received by the page (with a snapshot 1s+ old at receipt)",
  );
  assert.equal(
    clockProof.shown,
    `Updated ${formatLocalClock(clockProof.updatedAt)}`,
    "the cockpit clock must be the snapshot instant",
  );
  assert.equal(
    clockProof.responseStatus,
    200,
    "the clock proof must come from a successful /api/insights response the page consumed",
  );
  assert.ok(
    clockProof.ageAtReceiptMs >= 1_000,
    "the cockpit clock proof needs a snapshot older than the page's response receipt",
  );
  assert.notEqual(
    clockProof.shown,
    `Updated ${formatLocalClock(clockProof.receivedAt)}`,
    "the cockpit clock must not be the page's local receipt time",
  );
  assert.notEqual(
    formatLocalClock(clockProof.receivedAt),
    formatLocalClock(clockProof.updatedAt),
    "a >=1s-old snapshot and the response receipt must render as different local seconds",
  );
  assert.equal(cockpitB.badge, "Runtime live");
  assert.equal(cockpitB.active, "6");
  assert.deepEqual(cockpitB.models, { Claude: 3, DeepSeek: 2, GPT: 1 });
  assertNoPageErrors();
  ok(
    `Playwright: "Runtime live", "${cockpitB.harness}", active=${cockpitB.active}, "${cockpitB.note}", "${cockpitB.updated}", models=${JSON.stringify(
      cockpitB.models,
    )}`,
  );
  ok(
    `Playwright clock: /api/insights response #${clockProof.responseId} (HTTP ${clockProof.responseStatus}) arrived at ${new Date(clockProof.receivedAt).toISOString()} with live.updatedAt ${clockProof.updatedAt}; the page's "${clockProof.shown}" is that snapshot instant in local time (${clockProof.ageAtReceiptMs}ms before receipt), not the receipt clock ${formatLocalClock(clockProof.receivedAt)}`,
  );

  // expiresAt drives Stale, not updatedAt + ttlMs. Age ONLY the event-driven
  // Codex writer (other writers keep refreshing), then load the page once.
  // Its earliest deadline is ~9s away while the newest writer's ttlMs is a
  // minute away; the page must switch to Stale on its own expiry timer.
  {
    const codexFile = snapshotFiles().find(
      (file) => file.snapshot.writerId === codexWriter,
    );
    assert.ok(codexFile, "missing Codex snapshot before the expiry probe");
    assert.equal(codexFile.snapshot.agents.length, 1);
    const agedAtMs = Date.now() - 51_000;
    const agedAt = new Date(agedAtMs).toISOString();
    writeRuntimeAgentSnapshot(boardDir, {
      ...codexFile.snapshot,
      updatedAt: agedAt,
      agents: codexFile.snapshot.agents.map((agent) => ({
        ...agent,
        updatedAt: agedAt,
      })),
    });
    const expectedExpiry = new Date(agedAtMs + TTL_MS).toISOString();
    let agedFrame = null;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const sinceIdx = await reloadInsights();
      const cockpitAged = await waitCockpit({
        state: "runtime",
        active: 6,
        harness: "Harness sources: claude-code, codex, dsh, pi",
      });
      const readAt = Date.now();
      await settledInsightsResponses();
      const matching = insightsResponses
        .slice(sinceIdx)
        .filter(
          (entry) =>
            entry.receivedAt <= readAt &&
            entry.status === 200 &&
            entry.body?.live?.expiresAt === expectedExpiry &&
            typeof entry.body.live.updatedAt === "string" &&
            cockpitAged.updated ===
              `Updated ${formatLocalClock(entry.body.live.updatedAt)}`,
        );
      const pageResponse = matching.at(-1);
      if (
        pageResponse &&
        Date.parse(pageResponse.body.live.updatedAt) - agedAtMs >= 20_000
      ) {
        const confirmed = await readCockpit();
        if (
          confirmed.state !== "runtime" ||
          confirmed.updated !== cockpitAged.updated
        ) {
          await delay(80);
          continue;
        }
        agedFrame = {
          cockpitAged: confirmed,
          response: pageResponse,
          insightsAged: pageResponse.body,
        };
        break;
      }
      await delay(80);
    }
    assert.ok(
      agedFrame,
      `the page never loaded a multi-writer frame whose expiresAt was ${expectedExpiry} while its updatedAt was still fresh`,
    );
    const {
      cockpitAged,
      insightsAged,
      response: expiryFrameResponse,
    } = agedFrame;
    assert.equal(cockpitAged.badge, "Runtime live");
    assert.equal(
      cockpitAged.liveNote,
      null,
      "the aged frame must be Runtime live without a stale/error note before expiry",
    );
    const newestMs = Date.parse(insightsAged.live.updatedAt);
    const expiresMs = Date.parse(insightsAged.live.expiresAt);
    assert.equal(
      insightsAged.live.expiresAt,
      expectedExpiry,
      "expiresAt must be the earliest writer's updatedAt + 60s",
    );
    assert.ok(
      expiresMs < newestMs + TTL_MS - 10_000,
      "expiresAt must be strictly earlier than the newest updatedAt + ttlMs",
    );
    const remainingMs = expiresMs - Date.now();
    assert.ok(
      remainingMs > 1_000,
      `the expiry probe left only ${remainingMs}ms of live window`,
    );
    await page.waitForFunction(
      () => document.querySelector(".cockpit")?.dataset.liveState === "stale",
      null,
      { timeout: Math.max(1_000, remainingMs + 5_000) },
    );
    const staleAt = Date.now();
    assert.ok(
      staleAt >= expiresMs,
      `the page went Stale ${expiresMs - staleAt}ms before expiresAt`,
    );
    assert.ok(
      staleAt - expiresMs <= 4_000,
      `the page went Stale ${staleAt - expiresMs}ms after expiresAt; expected its own timer, not a later poll`,
    );
    assert.ok(
      staleAt < newestMs + TTL_MS - 10_000,
      "the page went Stale before the newest updatedAt + ttlMs, proving it used expiresAt",
    );
    // Check the page's own /api/insights traffic in the expiry window. Stale
    // must be the expiresAt-timer result, not the error branch of the cockpit
    // caused by a 5xx, invalid JSON or a failed request.
    await settledInsightsResponses();
    const responsesWhileWaiting = insightsResponses.filter(
      (entry) =>
        entry.id > expiryFrameResponse.id &&
        entry.receivedAt >= expiryFrameResponse.receivedAt &&
        entry.receivedAt <= staleAt,
    );
    const badStatus = responsesWhileWaiting.filter(
      (entry) => entry.status < 200 || entry.status >= 300,
    );
    assert.deepEqual(
      badStatus.map((entry) => ({ id: entry.id, status: entry.status })),
      [],
      "no non-2xx /api/insights response may explain the Stale transition; it must be expiresAt",
    );
    const badBodies = responsesWhileWaiting.filter(
      (entry) => entry.bodyError !== null,
    );
    assert.deepEqual(
      badBodies.map((entry) => ({ id: entry.id, bodyError: entry.bodyError })),
      [],
      "every /api/insights response in the expiry window must decode as valid JSON",
    );
    const beforeExpiry = responsesWhileWaiting.filter(
      (entry) => entry.receivedAt < expiresMs,
    );
    const unstableBeforeExpiry = beforeExpiry.filter(
      (entry) => entry.body?.live?.expiresAt !== expectedExpiry,
    );
    assert.deepEqual(
      unstableBeforeExpiry.map((entry) => ({
        id: entry.id,
        expiresAt: entry.body?.live?.expiresAt ?? null,
      })),
      [],
      "every /api/insights response before expiresAt must carry the same earliest expiresAt (no refresh reset the deadline)",
    );
    const failuresWhileWaiting = insightsRequestFailures.filter(
      (failure) =>
        failure.failedAt >= expiryFrameResponse.receivedAt &&
        failure.failedAt <= staleAt,
    );
    assert.deepEqual(
      failuresWhileWaiting,
      [],
      "no /api/insights network failure may explain the Stale transition; it must be expiresAt",
    );
    ok(
      `Playwright expiry wire: ${responsesWhileWaiting.length} /api/insights response(s) between the aged frame and Stale all returned 200 with valid JSON and no network failure; responses before expiresAt kept expiresAt=${expectedExpiry}`,
    );
    const cockpitStale = await readCockpit();
    assert.equal(cockpitStale.state, "stale");
    assert.equal(cockpitStale.badge, "Stale");
    assert.equal(cockpitStale.rowTag, "Stale · last known");
    assert.equal(cockpitStale.active, "6");
    // The error branch uses "Last successful update; refresh failed: …";
    // the expiry branch uses the age notice. Seeing the age notice (and both
    // rendered copies) proves this Stale came from the expiresAt deadline.
    const staleAgeNote = "Snapshot no longer fresh; data may be out of date.";
    assert.equal(
      cockpitStale.note,
      staleAgeNote,
      "Stale must use the age notice, not the failed-refresh notice",
    );
    assert.equal(
      cockpitStale.liveNote,
      staleAgeNote,
      "Stale must render the age notice in the cockpit, not a refresh error",
    );
    // The SSE stream replays events on load, so the page may legitimately
    // refresh its snapshot once (~1.2s) before the expiry. Compare Stale
    // against the page's own displayed updatedAt instead of assuming the first
    // frame is the final one; the page must still prefer expiresAt.
    const staleClock = /^Updated (\d{2}):(\d{2}):(\d{2})$/u.exec(
      cockpitStale.updated ?? "",
    );
    assert.ok(
      staleClock,
      `the Stale cockpit lost its snapshot clock: ${JSON.stringify(cockpitStale.updated)}`,
    );
    const nowDate = new Date();
    let displayedUpdatedMs = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate(),
      Number(staleClock[1]),
      Number(staleClock[2]),
      Number(staleClock[3]),
    ).getTime();
    if (displayedUpdatedMs > staleAt + 60_000) {
      displayedUpdatedMs -= 24 * 60 * 60 * 1_000;
    }
    assert.ok(
      displayedUpdatedMs <= staleAt,
      `the Stale page displays a future snapshot clock ${cockpitStale.updated}`,
    );
    assert.ok(
      staleAt < displayedUpdatedMs + TTL_MS - 10_000,
      `Stale happened ${displayedUpdatedMs + TTL_MS - staleAt}ms before the page's displayed updatedAt + ttlMs; it must be using expiresAt`,
    );
    assertNoPageErrors();
    ok(
      `Playwright expiry: Stale ${staleAt - expiresMs}ms after the earliest expiresAt (${insightsAged.live.expiresAt}); the page's final "${cockpitStale.updated}" + ttlMs was still ${displayedUpdatedMs + TTL_MS - staleAt}ms away, so it used expiresAt`,
    );
    // Put Codex back before B2/C1 so the remaining stages still see six agents.
    runHook(codexSettingsPath, "PreToolUse", {
      session_id: codexMain,
      hook_event_name: "PreToolUse",
      cwd: hookCwd,
      model: "openai/gpt-5.3-codex",
    });
    ok("Codex writer refreshed after the expiry probe");
  }

  // ------------------------------------------------------------------ B2
  stage("B2", "sampler gaps, UTC shards, and the API/CLI runtimeSeries agree");
  {
    const deadline = Date.now() + 45_000;
    let series = null;
    let point = null;
    while (Date.now() < deadline) {
      const insights = await fetchInsights();
      series = insights.runtimeSeries;
      point =
        (series?.segments ?? [])
          .flat()
          .find((candidate) => candidate.running === 6) ?? null;
      if (point) break;
      await delay(500);
    }
    assert.equal(series?.intervalMs, 30_000);
    assert.ok(
      point,
      `runtimeSeries never recorded running=6 within 45s; last=${JSON.stringify(
        series,
      )}`,
    );
    const sampledBeforeInjection = readHistoryRecords();
    const stageBSample = sampledBeforeInjection.find(
      (record) =>
        !record.missing &&
        record.ts === point.ts &&
        record.running &&
        Object.values(record.running).reduce((sum, value) => sum + value, 0) ===
          6,
    );
    assert.ok(
      stageBSample,
      `no history record running=6 at the API sample ts ${point.ts}`,
    );
    assert.equal(
      stageBSample.file,
      shardNameForTimestamp(stageBSample.ts),
      "the stage B running=6 sample must sit in the shard named by its own UTC ts",
    );
    assert.ok(
      Date.parse(stageBSample.ts) >= stageBStartedAt,
      "the running=6 sample must belong to stage B, after reporting began",
    );

    // Inject one old good sample, a gap marker, and a second good sample only
    // 30s later. 30s is inside the 45s jitter tolerance, so the ONLY reason
    // the two good samples may not share a segment is the explicit gap marker.
    const nowMs = Date.now();
    const earlyGoodTs = new Date(nowMs - 100_000).toISOString();
    const earlyGapTs = new Date(nowMs - 92_000).toISOString();
    const earlySecondTs = new Date(nowMs - 70_000).toISOString();
    appendHistoryRecord({
      schemaVersion: 1,
      ts: earlyGoodTs,
      running: { [PROJECT]: 1 },
    });
    appendHistoryRecord({
      schemaVersion: 1,
      ts: earlyGapTs,
      missing: true,
    });
    appendHistoryRecord({
      schemaVersion: 1,
      ts: earlySecondTs,
      running: { [PROJECT]: 2 },
    });
    assert.ok(
      Date.parse(earlySecondTs) - Date.parse(earlyGoodTs) < 45_000,
      "the injected good samples must be inside the 45s jitter tolerance",
    );

    let apiSeries = null;
    let pulseSeries = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      apiSeries = (await fetchInsights()).runtimeSeries;
      pulseSeries = pulse().runtimeSeries;
      if (
        JSON.stringify(apiSeries?.segments) ===
        JSON.stringify(pulseSeries?.segments)
      ) {
        break;
      }
      await delay(100);
    }
    assert.equal(apiSeries?.intervalMs, 30_000);
    assert.equal(pulseSeries?.intervalMs, 30_000);
    assert.deepEqual(
      pulseSeries?.segments,
      apiSeries?.segments,
      "kb board --json --brief --pulse runtimeSeries.segments must be identical to GET /api/insights",
    );

    const historyAfter = readHistoryRecords();
    const missingRecords = historyAfter.filter(
      (record) => record.missing === true,
    );
    assert.ok(
      missingRecords.some((record) => record.ts === stageAMissing.ts),
      "stage A missing:true record disappeared from the shards",
    );
    assert.ok(
      missingRecords.some((record) => record.ts === earlyGapTs),
      "injected explicit gap marker is missing",
    );
    for (const record of missingRecords) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(record, "running"),
        false,
        `missing record ${record.ts} must never be stored as running:0`,
      );
    }
    assert.ok(
      historyAfter.some(
        (record) =>
          record.ts === stageBSample.ts &&
          !record.missing &&
          Object.values(record.running ?? {}).reduce(
            (sum, value) => sum + value,
            0,
          ) === 6,
      ),
      "the stage B running=6 record is no longer in its UTC shard",
    );

    const points = (apiSeries.segments ?? []).flat();
    assert.ok(
      points.some(
        (candidate) =>
          candidate.ts === stageBSample.ts && candidate.running === 6,
      ),
      "API runtimeSeries lost the sampled running=6 point",
    );
    assert.ok(
      points.some(
        (candidate) => candidate.ts === earlyGoodTs && candidate.running === 1,
      ) &&
        points.some(
          (candidate) =>
            candidate.ts === earlySecondTs && candidate.running === 2,
        ),
      "the injected good samples must appear in runtimeSeries",
    );
    const missingMs = new Set(
      missingRecords.map((record) => Date.parse(record.ts)),
    );
    assert.ok(
      points.every((candidate) => !missingMs.has(Date.parse(candidate.ts))),
      "a missing sample must never be plotted as running:0",
    );
    const gapMs = Date.parse(earlyGapTs);
    assert.ok(
      (apiSeries.segments ?? []).every(
        (segment) =>
          !(
            segment.some((candidate) => Date.parse(candidate.ts) < gapMs) &&
            segment.some((candidate) => Date.parse(candidate.ts) > gapMs)
          ),
      ),
      "an explicit missing marker must split segments even within the 45s jitter tolerance",
    );
    const segmentIndexFor = (ts) =>
      apiSeries.segments.findIndex((segment) =>
        segment.some((candidate) => candidate.ts === ts),
      );
    const earlyGoodSegment = segmentIndexFor(earlyGoodTs);
    const earlySecondSegment = segmentIndexFor(earlySecondTs);
    assert.ok(
      earlyGoodSegment >= 0 &&
        earlySecondSegment >= 0 &&
        earlyGoodSegment !== earlySecondSegment,
      "the two good samples around the explicit gap must be in different segments",
    );
    assert.ok(
      apiSeries.segments.length >= 2,
      "gap plus later samples must yield at least two segments",
    );
    assert.ok(
      apiSeries.segments.every(
        (segment) =>
          Array.isArray(segment) &&
          segment.length > 0 &&
          segment.every(
            (candidate) =>
              typeof candidate.ts === "string" &&
              typeof candidate.running === "number" &&
              candidate.missing === undefined,
          ),
      ),
      "runtimeSeries.segments must be a 2D array of {ts, running} points",
    );
    ok(
      `runtimeSeries: intervalMs=30000, segments=${apiSeries.segments.length}; stage A missing @${stageAMissing.ts} (${stageAMissing.file}); stage B running=6 @${stageBSample.ts} (${stageBSample.file})`,
    );
    ok(
      `gap semantics: good @${earlyGoodTs} + missing @${earlyGapTs} + good @${earlySecondTs} only 30s apart stay in separate segments; missing records never carry running:0`,
    );
    ok(
      "kb board --json --brief --pulse carries the exact same runtimeSeries.segments as GET /api/insights",
    );
  }

  // ------------------------------------------------------------------ C1
  stage(
    "C1",
    "real Claude Code SubagentStop + SessionEnd remove its agents while the other harnesses stay",
  );
  // Refresh Codex (and Claude main) right before the clear so the 60s TTL of
  // the event-driven writers cannot race this stage.
  runHook(codexSettingsPath, "PreToolUse", {
    session_id: codexMain,
    hook_event_name: "PreToolUse",
    cwd: hookCwd,
    model: "openai/gpt-5.3-codex",
  });
  runHook(claudeSettingsPath, "PreToolUse", {
    session_id: claudeMain,
    hook_event_name: "PreToolUse",
  });
  runHook(claudeSettingsPath, "SubagentStart", {
    session_id: claudeMain,
    hook_event_name: "SubagentStart",
    agent_id: claudeSub,
    cwd: hookCwd,
    model: "anthropic/claude-haiku-4-5",
  });
  runHook(claudeSettingsPath, "SubagentStop", {
    session_id: claudeMain,
    hook_event_name: "SubagentStop",
    agent_id: claudeSub,
  });
  assert.deepEqual(snapshotOf(claudeSubWriter).agents, []);
  runHook(claudeSettingsPath, "SessionEnd", {
    session_id: claudeMain,
    hook_event_name: "SessionEnd",
  });
  assert.deepEqual(snapshotOf(claudeMainWriter).agents, []);
  ok(
    "SubagentStop cleared the child writer; SessionEnd cleared the main writer (both empty snapshots)",
  );

  {
    const merged = readRuntimeAgentsSnapshot(boardDir);
    assert.equal(merged.state, "ok");
    assert.deepEqual(merged.sources, ["claude-code", "codex", "dsh", "pi"]);
    assert.equal(
      merged.agents.some((agent) => agent.source === "claude-code"),
      false,
      "no Claude Code agents may remain in the merged snapshot",
    );
    assert.deepEqual(
      merged.agents.map((agent) => `${agent.source}:${agent.id}`).sort(),
      [
        "codex:codex-smoke-session",
        "dsh:dsh-smoke-main",
        "dsh:dsh-smoke-sub",
        "pi:pi-smoke-session",
      ],
    );
    ok(
      "merged reader: Claude Code agents excluded by this successful read; the other four agents intact; the fresh empty writer still counts as a source until TTL",
    );

    const insightsC1 = await fetchInsights();
    assert.equal(insightsC1.live.source, "runtime");
    assert.deepEqual(insightsC1.live.sources, [
      "claude-code",
      "codex",
      "dsh",
      "pi",
    ]);
    assert.equal(insightsC1.live.activeAgents, 4);
    assert.equal(insightsC1.live.runningAgents, 4);
    assert.equal(insightsC1.live.idleAgents, 0);
    assert.equal(insightsC1.live.mainAgents, 3);
    assert.equal(insightsC1.live.subagents, 1);
    assert.equal(modelsText(insightsC1.live), "deepseek:2,gpt:1,claude:1");
    ok(
      "GET /api/insights: active=4 (running 4 / idle 0), main=3, sub=1; Claude model count 3→1, DeepSeek 2 and GPT 1 unchanged",
    );

    await reloadInsights();
    const cockpitC1 = await waitCockpit({
      state: "runtime",
      active: 4,
      harness: "Harness sources: claude-code, codex, dsh, pi",
    });
    assert.equal(cockpitC1.badge, "Runtime live");
    assert.equal(
      cockpitC1.note,
      "3 main · 1 sub-agents · 0 orchestrating · 0 idle",
    );
    assert.deepEqual(cockpitC1.models, { DeepSeek: 2, Claude: 1, GPT: 1 });
    assertNoPageErrors();
    ok(
      `Playwright after close: active=${cockpitC1.active}, note="${cockpitC1.note}", models=${JSON.stringify(
        cockpitC1.models,
      )}; fresh empty writer still listed in "${cockpitC1.harness}"`,
    );
  }

  // ------------------------------------------------------------------ C2
  stage(
    "C2",
    "cleared writers past the 60s TTL are pruned from sources; other harnesses remain intact",
  );
  {
    // Time travel is simulated by rewriting ONLY the two already-empty Claude
    // Code snapshots with an updatedAt 61s old. The real reader and the real
    // HTTP route then observe and prune them. No other writer is touched.
    const agedAt = new Date(Date.now() - 61_000).toISOString();
    const claudeWriters = snapshotFiles().filter(
      (file) => file.snapshot.source === "claude-code",
    );
    assert.equal(claudeWriters.length, 2);
    for (const file of claudeWriters) {
      assert.deepEqual(file.snapshot.agents, []);
      writeRuntimeAgentSnapshot(boardDir, {
        schemaVersion: 1,
        source: "claude-code",
        writerId: file.snapshot.writerId,
        updatedAt: agedAt,
        agents: [],
      });
    }
    ok(
      "aged the two cleared Claude Code snapshots to now-61s (all other writer files untouched)",
    );
    let insightsC2 = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      insightsC2 = await fetchInsights();
      const sources = insightsC2.live.sources ?? [];
      if (!sources.includes("claude-code")) break;
      await delay(100);
    }
    assert.equal(insightsC2.live.source, "runtime");
    assert.deepEqual(insightsC2.live.sources, ["codex", "dsh", "pi"]);
    assert.equal(insightsC2.live.activeAgents, 4);
    assert.equal(insightsC2.live.runningAgents, 4);
    assert.equal(insightsC2.live.idleAgents, 0);
    assert.equal(insightsC2.live.mainAgents, 3);
    assert.equal(insightsC2.live.subagents, 1);
    assert.equal(modelsText(insightsC2.live), "deepseek:2,gpt:1,claude:1");
    for (const file of claudeWriters) {
      assert.equal(
        existsSync(file.path),
        false,
        "the expired Claude Code writer file should have been pruned",
      );
    }
    ok(
      "GET /api/insights after TTL: sources=[codex, dsh, pi], expired Claude Code files pruned, active=4 unchanged",
    );

    await reloadInsights();
    const cockpitC2 = await waitCockpit({
      state: "runtime",
      active: 4,
      harness: "Harness sources: codex, dsh, pi",
    });
    assert.equal(cockpitC2.badge, "Runtime live");
    assert.deepEqual(cockpitC2.models, { DeepSeek: 2, Claude: 1, GPT: 1 });
    assert.equal(cockpitC2.runtimeLiveShown, true);
    assertNoPageErrors();
    ok(
      `Playwright after TTL: "${cockpitC2.harness}" (Claude Code removed), active=${cockpitC2.active}, models=${JSON.stringify(
        cockpitC2.models,
      )}`,
    );
  }

  // ------------------------------------------------------------------ D
  stage(
    "D",
    "host-installed harnesses (strictly read-only presence; no host command executed)",
  );
  const installed = {};
  for (const name of HOST_HARNESSES) installed[name] = findOnPath(name);
  const dshApp = "/Applications/DeepSeek Harness.app";
  const dshPlist = join(dshApp, "Contents", "Info.plist");
  const dshVersion = existsSync(dshApp) ? readAppVersion(dshPlist) : null;
  // Never execute a host binary, not even for a version: an installed wrapper
  // may run arbitrary code or touch the operator's real integration state.
  // Versions are read from files only; absent metadata stays "unknown".
  const piVersion = installed.pi ? readPackageVersion(installed.pi) : null;
  log(
    `  host binaries: ${HOST_HARNESSES.map(
      (name) => `${name}=${installed[name] ?? "not found"}`,
    ).join("; ")}`,
  );
  log(
    `  DSH app: ${existsSync(dshApp) ? `${dshApp} (version ${dshVersion ?? "unknown"})` : "not found"}`,
  );
  log(
    `  Pi CLI version: ${
      installed.pi
        ? (piVersion ??
          "unavailable (no package.json next to the binary; binary not executed)")
        : "not found"
    }; isolated HOME/USERPROFILE was ${homeDir}`,
  );
  log(
    "  boundary: stages B/C execute the resolved harness entry points directly (DSH reporter, Pi heartbeat module, installed Claude Code/Codex hook commands). No interactive GUI/CLI session, external account, provider login or /hooks trust step was started; model hooks are faithful stdin payloads, not a claim that the whole harness UI was exercised.",
  );
  ok(
    "host environment recorded from file metadata only; no host binary was executed; interactive harness boundaries stated explicitly",
  );
}

let mainError = null;
let cleanupErrors = [];
try {
  try {
    await main();
  } catch (error) {
    mainError = error;
    exitCode = 1;
  }
  cleanupErrors = await runCleanup();
} finally {
  restoreParentTempEnv();
  removeSignalHandlers();
}
if (mainError) {
  console.error(
    `\n[FAIL] ${mainError instanceof Error ? (mainError.stack ?? mainError.message) : String(mainError)}`,
  );
}
if (cleanupErrors.length > 0) {
  console.error(
    `\n[FAIL] cleanup failed with ${cleanupErrors.length} error(s); no PASS is reported`,
  );
}
if (interruptedBy !== null) exitCode = 1;
if (
  mainError === null &&
  cleanupErrors.length === 0 &&
  exitCode === 0 &&
  interruptedBy === null
) {
  log("\n[PASS] all multi-harness smoke stages passed");
} else {
  exitCode = 1;
}
process.exitCode = exitCode;
