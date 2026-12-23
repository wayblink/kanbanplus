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
 *      Claude's agents, counts and model contribution vanish immediately while
 *      the other three harnesses keep reporting. The fresh empty writers stay
 *      in `sources` until their TTL expires (the protocol invariant).
 *   C2. Those cleared snapshots are aged past 60s: the reader prunes them and
 *      the closed harness leaves `sources`; the other harnesses stay intact.
 *   D. Read-only presence check of the host's installed harnesses. No
 *      interactive client or external account is started.
 *
 * Everything runs inside a throwaway directory with an isolated HOME. The
 * real ~/.ukb, ~/.config/ukb and harness config are never used. The directory
 * is removed in finally.
 *
 * Run after `pnpm -r build`:
 *   node scripts/smoke-multi-harness.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
const TOKEN = "smoke-runtime-token";
const PROJECT = "demo";
const TTL_MS = 60_000;

const HOST_HARNESSES = ["pi", "claude", "codex"];

let workDir = null;
let server = null;
let browser = null;
let dshReporter = null;
let piHeartbeat = null;
let exitCode = 0;

function log(message = "") {
  console.log(message);
}

function stage(name, title) {
  log(`\n[${name}] ${title}`);
}

function ok(message) {
  log(`  ✓ ${message}`);
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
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

function findOnPath(name) {
  for (const dir of HOST_PATH.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function removeQuietly(path) {
  rmSync(path, { recursive: true, force: true });
}

function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      resolveStop();
    }, 5_000);
    const done = () => {
      clearTimeout(timer);
      child.off("exit", done);
      resolveStop();
    };
    child.once("exit", done);
    try {
      child.kill("SIGTERM");
    } catch {
      done();
    }
  });
}

async function main() {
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
  for (const dir of [
    boardDir,
    projectDir,
    homeDir,
    join(projectDir, PROJECT),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  // Never let the smoke inherit the operator's server, credentials, storage
  // or harness config location. HOME + XDG_CONFIG_HOME isolate ~/.config/ukb
  // and ~/.codex; UKB_DIR points every child at the temporary board.
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("UKB_") || key === "DATABASE_URL") delete childEnv[key];
  }
  delete childEnv.CODEX_HOME;
  Object.assign(childEnv, {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    UKB_DIR: boardDir,
    UKB_AGENT: "smoke-3907",
    UKB_AGENT_TYPE: "agent",
    UKB_MACHINE_NAME: "smoke-3907",
    UKB_OWNER: "smoke-3907",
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

  const runCli = (args, options = {}) => {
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

  // Start the real built `kb web` process on an OS-assigned loopback port.
  let serverStdout = "";
  let serverStderr = "";
  const serverUrl = await new Promise((resolveUrl, rejectUrl) => {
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
        "off",
        "--token",
        TOKEN,
      ],
      { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    const timer = setTimeout(() => {
      rejectUrl(
        new Error(
          `kb web did not print its URL within 20s\nstdout: ${serverStdout}\nstderr: ${serverStderr}`,
        ),
      );
    }, 20_000);
    const finish = (url) => {
      clearTimeout(timer);
      resolveUrl(url);
    };
    server.stdout.setEncoding("utf8");
    server.stdout.on("data", (chunk) => {
      serverStdout += chunk;
      const match = serverStdout.match(/KanbanPlus\s+—\s+(https?:\/\/\S+)/u);
      if (match && server) finish(match[1]);
    });
    server.stderr.setEncoding("utf8");
    server.stderr.on("data", (chunk) => {
      serverStderr += chunk;
    });
    server.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectUrl(
        new Error(
          `kb web exited before reporting a URL (code ${code}, signal ${signal})\nstdout: ${serverStdout}\nstderr: ${serverStderr}`,
        ),
      );
    });
  });
  const serverOrigin = new URL(serverUrl).origin;
  ok(`real kb web is listening at ${serverOrigin} (token-gated URL captured)`);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  const insightsUrl = `${serverUrl}#/insights`;

  const fetchInsights = async () => {
    const response = await fetch(
      `${serverOrigin}/api/insights?days=30&tz=Asia%2FShanghai`,
    );
    assert.equal(
      response.status,
      200,
      `GET /api/insights returned HTTP ${response.status}`,
    );
    return response.json();
  };

  const pulse = () =>
    JSON.parse(
      runCli([
        "board",
        "--json",
        "--brief",
        "--pulse",
        "--tz",
        "Asia/Shanghai",
      ]),
    );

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

  // ------------------------------------------------------------------ B
  stage(
    "B",
    "four harnesses report at once through the DSH reporter, Pi heartbeat and installed hooks",
  );
  // DSH: real Host reporter, polling every 2s while the test runs. Each agent
  // carries the session header shape the reporter reads.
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

  await page.reload({ waitUntil: "domcontentloaded" });
  const cockpitB = await waitCockpit({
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
  assertNoPageErrors();
  ok(
    `Playwright: "Runtime live", "${cockpitB.harness}", active=${cockpitB.active}, "${cockpitB.note}", "${cockpitB.updated}", models=${JSON.stringify(
      cockpitB.models,
    )}`,
  );

  // ------------------------------------------------------------------ B2
  stage(
    "B2",
    "the server sampler writes the day shard and the pulse exposes the running curve",
  );
  {
    const deadline = Date.now() + 45_000;
    let series = null;
    while (Date.now() < deadline) {
      const insights = await fetchInsights();
      series = insights.runtimeSeries;
      const points = (series?.segments ?? []).flat();
      if (points.some((point) => point.running === 6)) break;
      await delay(500);
    }
    const points = (series?.segments ?? []).flat();
    assert.equal(series?.intervalMs, 30_000);
    assert.ok(
      points.some((point) => point.running === 6),
      `runtimeSeries never recorded running=6 within 45s; last=${JSON.stringify(
        series,
      )}`,
    );
    const day = new Date().toISOString().slice(0, 10);
    const shard = join(boardDir, ".ukb", "runtime-history", `${day}.jsonl`);
    assert.ok(existsSync(shard), `expected today's UTC shard ${shard}`);
    const lines = readFileSync(shard, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.ok(
      lines.some(
        (line) =>
          line.running &&
          Object.values(line.running).reduce((sum, value) => sum + value, 0) ===
            6,
      ),
      "today's UTC shard has no running=6 sample",
    );
    const pulseAfterSample = pulse();
    assert.equal(pulseAfterSample.runtimeSeries?.intervalMs, 30_000);
    assert.ok(
      (pulseAfterSample.runtimeSeries?.segments ?? [])
        .flat()
        .some((point) => point.running === 6),
      "kb board --pulse did not carry the sampled running=6 point",
    );
    ok(
      `runtimeSeries: intervalMs=30000, segments=${series.segments.length}, points include running=6; UTC shard ${day}.jsonl contains the sample`,
    );
    ok("kb board --json --brief --pulse carries the same runtimeSeries");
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
      "merged reader: Claude Code agents immediately gone; the other four agents intact; the fresh empty writer still counts as a source until TTL",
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

    await page.reload({ waitUntil: "domcontentloaded" });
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

    await page.reload({ waitUntil: "domcontentloaded" });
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
    "host-installed harnesses (read-only presence, no interactive clients started)",
  );
  const installed = {};
  for (const name of HOST_HARNESSES) installed[name] = findOnPath(name);
  const dshApp = "/Applications/DeepSeek Harness.app";
  const dshPlist = join(dshApp, "Contents", "Info.plist");
  let dshVersion = null;
  if (existsSync(dshApp)) {
    const probe = spawnSync(
      "plutil",
      ["-extract", "CFBundleShortVersionString", "raw", dshPlist],
      { encoding: "utf8", timeout: 5_000 },
    );
    dshVersion = probe.status === 0 ? probe.stdout.trim() : null;
  }
  // `pi --version` is a plain read-only version print. The claude/codex
  // binaries on this host are wrappers whose --version probe was killed by the
  // environment (exit 137), so the smoke records their resolved paths only.
  let piVersion = null;
  if (installed.pi) {
    const probe = spawnSync(installed.pi, ["--version"], {
      encoding: "utf8",
      timeout: 8_000,
    });
    piVersion = probe.status === 0 ? probe.stdout.trim().split("\n")[0] : null;
  }
  log(
    `  host binaries: ${HOST_HARNESSES.map(
      (name) => `${name}=${installed[name] ?? "not found"}`,
    ).join("; ")}`,
  );
  log(
    `  DSH app: ${existsSync(dshApp) ? `${dshApp} (version ${dshVersion ?? "unknown"})` : "not found"}`,
  );
  log(
    `  Pi CLI version: ${piVersion ?? "unavailable"}; isolated smoke HOME was ${homeDir}`,
  );
  log(
    "  boundary: stages B/C execute the resolved harness entry points directly (DSH reporter, Pi heartbeat module, installed Claude Code/Codex hook commands). No interactive GUI/CLI session, external account, provider login or /hooks trust step was started; model hooks are faithful stdin payloads, not a claim that the whole harness UI was exercised.",
  );
  ok(
    "host environment recorded; interactive harness boundaries stated explicitly",
  );
}

try {
  await main();
  log("\n[PASS] all multi-harness smoke stages passed");
} catch (error) {
  exitCode = 1;
  console.error(
    `\n[FAIL] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
} finally {
  for (const [name, action] of [
    [
      "Pi heartbeat shutdown",
      async () => {
        if (piHeartbeat) await piHeartbeat.shutdown();
      },
    ],
    [
      "DSH reporter dispose",
      () => {
        if (dshReporter) dshReporter.dispose();
      },
    ],
    [
      "browser close",
      async () => {
        if (browser) await browser.close();
      },
    ],
    [
      "kb web stop",
      async () => {
        if (server) await stopServer(server);
      },
    ],
  ]) {
    try {
      await action();
    } catch (error) {
      log(`[cleanup] ${name} failed: ${String(error)}`);
    }
  }
  if (workDir) {
    try {
      removeQuietly(workDir);
      log(`[cleanup] removed throwaway workdir ${workDir}`);
    } catch (error) {
      log(`[cleanup] could not remove ${workDir}: ${String(error)}`);
      exitCode = 1;
    }
  }
}

process.exitCode = exitCode;
