#!/usr/bin/env node
// Installed by `kb init --for claude-code|codex`. Keep this file standalone:
// harness hooks must not depend on DSH or on a workspace source checkout.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const CLI_TIMEOUT_MS = 1500;

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function actionFor(event, agentId) {
  switch (event) {
    case "SessionStart":
      return { status: "idle" };
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
    case "SubagentStart":
      return { status: "running" };
    case "Stop":
      return { status: "idle" };
    case "SessionEnd":
      return { clear: true };
    case "SubagentStop":
      return agentId ? { clear: true } : null;
    default:
      return null;
  }
}

function statePath(dir, writerId) {
  const digest = createHash("sha256")
    .update(writerId)
    .digest("hex")
    .slice(0, 24);
  return join(dir, ".ukb", "runtime-hook-state", `${digest}.json`);
}

function readState(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!record(value) || !Number.isFinite(value.updatedAt)) return {};
    if (Date.now() - value.updatedAt > STATE_TTL_MS) return {};
    return value;
  } catch {
    return {};
  }
}

function writeState(path, value) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temp, path);
  } catch {
    // Metadata caching is best-effort; never block the harness.
  }
}

function removeState(path) {
  try {
    rmSync(path, { force: true });
  } catch {
    // A concurrent hook may already have replaced or removed it.
  }
}

function readCliInvocation(path) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!record(value) || !text(value.command) || !Array.isArray(value.args)) {
    throw new Error("invalid CLI invocation");
  }
  if (!value.args.every((item) => typeof item === "string")) {
    throw new Error("invalid CLI arguments");
  }
  return { command: value.command, args: value.args };
}

function recordedScriptIsGone(cli) {
  const script = cli.args[0];
  return (
    typeof script === "string" && isAbsolute(script) && !existsSync(script)
  );
}

function cliCandidates(cli) {
  const candidates = [];
  if (!recordedScriptIsGone(cli)) candidates.push(cli);
  for (const name of ["kb", "ukb"]) {
    const alreadyListed = candidates.some(
      (candidate) => candidate.command === name && candidate.args.length === 0,
    );
    if (!alreadyListed) candidates.push({ command: name, args: [] });
  }
  return candidates;
}

function runHeartbeat(cli, args) {
  for (const candidate of cliCandidates(cli)) {
    const result = spawnSync(candidate.command, [...candidate.args, ...args], {
      stdio: "ignore",
      timeout: CLI_TIMEOUT_MS,
      windowsHide: true,
    });
    if (!result.error && result.status === 0) return true;
    // ENOENT means this install path is gone, so a newer kb/ukb on PATH may
    // work. A binary that did start and exited non-zero is a real failure; do
    // not fan out to another installation with a different version.
    if (result.error?.code !== "ENOENT") return false;
  }
  return false;
}

function main() {
  const source = argument("--source");
  if (source !== "claude-code" && source !== "codex") return;
  const cliConfig =
    argument("--cli-config") ??
    join(dirname(fileURLToPath(import.meta.url)), "cli.json");

  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return;
  }
  if (!record(input)) return;
  const sessionId = text(input.session_id);
  const event = text(input.hook_event_name);
  if (!sessionId || !event) return;
  const agentId = text(input.agent_id);
  if ((event === "SubagentStart" || event === "SubagentStop") && !agentId) {
    return;
  }
  const action = actionFor(event, agentId);
  if (!action) return;

  const dir = process.env.UKB_DIR || homedir();
  const writerId = `${source}:${sessionId}${agentId ? `:${agentId}` : ""}`;
  // Main sessions are keyed by their own session id, never the literal "main":
  // telemetry merges by (source, agentId), so two live Claude Code or Codex
  // sessions would otherwise overwrite each other. Subagents live in the same
  // namespace and point at the main session so orchestrating status resolves.
  const heartbeatAgentId = agentId ? `${sessionId}:${agentId}` : sessionId;
  const cachePath = statePath(dir, writerId);
  const previous = readState(cachePath);
  const model = text(input.model) ?? text(previous.model) ?? null;
  const cwd = text(input.cwd) ?? text(previous.cwd) ?? process.cwd();

  try {
    const cli = readCliInvocation(cliConfig);
    const args = ["heartbeat", "--dir", dir];
    if (action.clear) {
      args.push("--writer-id", writerId, "--source", source, "--clear=true");
    } else {
      args.push(
        "--writer-id",
        writerId,
        "--source",
        source,
        "--agent-id",
        heartbeatAgentId,
        "--kind",
        agentId ? "subagent" : "main",
        "--status",
        action.status,
        "--cwd",
        cwd,
      );
      if (agentId) args.push("--parent-id", sessionId);
      if (model) args.push("--model", model);
    }
    if (!runHeartbeat(cli, args)) return;
  } catch {
    return;
  }

  if (action.clear) {
    removeState(cachePath);
  } else {
    writeState(cachePath, { model, cwd, updatedAt: Date.now() });
  }
}

try {
  main();
} catch {
  // Hooks are observability only: malformed input and all failures are silent.
}
