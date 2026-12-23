/**
 * Official hook contracts used by the installer:
 * - Claude Code hooks reference: https://code.claude.com/docs/en/hooks
 * - Codex 0.155.1 input schemas:
 *   https://github.com/openai/codex/blob/rust-v0.155.1/codex-rs/hooks/src/schema.rs
 * Both deliver one JSON object on stdin. Codex subagent hooks carry the parent
 * session_id plus the child agent_id, so the writer id must include both.
 * Claude Code command hooks and Codex 0.155.1's command hook handler
 * (codex-rs/config/src/hook_config.rs) both accept `async: true`. Tool hooks
 * fire on every call and only report telemetry, so they run in the background;
 * lifecycle and clear events stay synchronous so state transitions keep their
 * order and SessionEnd/SubagentStop clears are not cut off at teardown.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type RuntimeHookSource = "claude-code" | "codex";
export type RuntimeHookKind = "main" | "subagent";

export const RUNTIME_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
] as const;

export type RuntimeHookEvent = (typeof RUNTIME_HOOK_EVENTS)[number];
export type RuntimeHookAction =
  { readonly status: "running" | "idle" } | { readonly clear: true };

export function mapRuntimeHookEvent(
  event: string,
  kind: RuntimeHookKind,
): RuntimeHookAction | null {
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
      return kind === "subagent" ? { clear: true } : null;
    default:
      return null;
  }
}

const ASYNC_RUNTIME_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PostToolUse",
]);

export function runtimeHookWriterId(
  source: RuntimeHookSource,
  sessionId: string,
  agentId?: string,
): string {
  return `${source}:${sessionId}${agentId ? `:${agentId}` : ""}`;
}

function herePath(): string | undefined {
  if (
    typeof import.meta.url === "string" &&
    import.meta.url.startsWith("file:")
  ) {
    return fileURLToPath(import.meta.url);
  }
  const entry = process.argv[1];
  return entry ? resolve(entry) : undefined;
}

function findFromCli(relativePaths: string[]): string | undefined {
  const entry = herePath();
  if (!entry) return undefined;
  let dir = dirname(entry);
  for (let depth = 0; depth < 7; depth += 1) {
    for (const relative of relativePaths) {
      const candidate = join(dir, relative);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function resolveRuntimeHookScript(): string {
  const script = findFromCli([
    join("..", "hooks", "runtime-heartbeat.mjs"),
    join("hooks", "runtime-heartbeat.mjs"),
    join("packages", "cli", "hooks", "runtime-heartbeat.mjs"),
  ]);
  if (!script) {
    throw new Error(
      "ukb init could not find hooks/runtime-heartbeat.mjs in this package. " +
        "Reinstall or rebuild KanbanPlus, then rerun ukb init.",
    );
  }
  return script;
}

function resolveCliBin(local: boolean): string | undefined {
  const built = findFromCli([
    "bin.js",
    join("dist", "bin.js"),
    join("packages", "cli", "dist", "bin.js"),
  ]);
  if (built) return built;
  const entry = herePath();
  if (entry && basename(entry) === "bin.js") return entry;
  if (local) {
    throw new Error(
      "ukb init --local could not find packages/cli/dist/bin.js in this checkout. " +
        "Run `pnpm --filter kanbanplus build` first, or drop --local.",
    );
  }
  return undefined;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/u.test(value)
    ? value
    : `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function runtimeHookCommand(
  home: string,
  source: RuntimeHookSource,
): string {
  const script = join(home, ".config", "ukb", "hooks", "runtime-heartbeat.mjs");
  const cliConfig = join(home, ".config", "ukb", "hooks", "cli.json");
  return [
    shellQuote(process.execPath),
    shellQuote(script),
    "--source",
    source,
    "--cli-config",
    shellQuote(cliConfig),
  ].join(" ");
}

function writeText(path: string, contents: string, dryRun: boolean): void {
  if (dryRun) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, "utf8");
}

export function installRuntimeHookScript(
  home: string,
  local: boolean,
  dryRun: boolean,
): void {
  const source = resolveRuntimeHookScript();
  const target = join(home, ".config", "ukb", "hooks", "runtime-heartbeat.mjs");
  const cliConfig = join(home, ".config", "ukb", "hooks", "cli.json");
  const cliBin = resolveCliBin(local);
  const invocation = cliBin
    ? { command: process.execPath, args: [cliBin] }
    : { command: "kb", args: [] };
  writeText(target, readFileSync(source, "utf8"), dryRun);
  writeText(cliConfig, `${JSON.stringify(invocation, null, 2)}\n`, dryRun);
  if (!dryRun) chmodSync(target, 0o755);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return parsed;
}

function isRuntimeHook(hook: unknown): boolean {
  return (
    isRecord(hook) &&
    typeof hook.command === "string" &&
    hook.command.includes("runtime-heartbeat.mjs")
  );
}

export function mergeRuntimeHookConfig(
  path: string,
  command: string,
  dryRun: boolean,
): void {
  const root = readJsonObject(path);
  const existingHooks = root.hooks ?? {};
  if (!isRecord(existingHooks)) {
    throw new Error(`${path} has an invalid hooks section; expected an object`);
  }
  const hooks: Record<string, unknown> = { ...existingHooks };
  for (const event of RUNTIME_HOOK_EVENTS) {
    const current = hooks[event] ?? [];
    if (!Array.isArray(current)) {
      throw new Error(`${path} hooks.${event} must be an array`);
    }
    const preserved = current
      .map((group) => {
        if (!isRecord(group) || !Array.isArray(group.hooks)) return group;
        const remaining = group.hooks.filter((hook) => !isRuntimeHook(hook));
        return remaining.length === 0 ? null : { ...group, hooks: remaining };
      })
      .filter((group) => group !== null);
    preserved.push({
      ...(event === "PreToolUse" || event === "PostToolUse"
        ? { matcher: "*" }
        : {}),
      hooks: [
        {
          type: "command",
          command,
          timeout: 2,
          ...(ASYNC_RUNTIME_HOOK_EVENTS.has(event) ? { async: true } : {}),
        },
      ],
    });
    hooks[event] = preserved;
  }
  root.hooks = hooks;
  writeText(path, `${JSON.stringify(root, null, 2)}\n`, dryRun);
}
