import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { flagBoolean, flagString } from "./argv.js";
import type { Io } from "./commands.js";
import {
  installRuntimeHookScript,
  mergeRuntimeHookConfig,
  runtimeHookCommand,
} from "./runtime-hooks.js";

export const DOCS_START = "<!-- using-kanban:start -->";
export const DOCS_END = "<!-- using-kanban:end -->";
/** Markers are keyed per server so several can coexist in one config file. */
const tomlMarkers = (key: string) => ({
  start: `# >>> using-kanban:${key} >>>`,
  end: `# <<< using-kanban:${key} <<<`,
});

interface FrameworkSpec {
  /** Agent name written into the MCP config. */
  agent: string;
  label: string;
  /** Config files this installer writes. */
  files: string[];
  /** Human notes printed after a successful run. */
  notes: string[];
  /** Each harness has its own MCP config shape. */
  entry: (projectDir: string, local: boolean) => Record<string, unknown>;
  write: (context: WriteContext) => void;
}

interface WriteContext {
  projectDir: string;
  home: string;
  env: NodeJS.ProcessEnv;
  entry: Record<string, unknown>;
  /** Second MCP server written when `--browser` is passed. */
  browserEntry?: Record<string, unknown> | undefined;
  docsPath: string;
  dryRun: boolean;
  /** `--local`: point at the sibling package instead of the published one. */
  local: boolean;
}

/** The optional Playwright MCP server, so agents can drive a browser too. */
function browserMcpEntry(): Record<string, unknown> {
  return {
    command: "npx",
    args: ["-y", "@playwright/mcp@latest", "--headless"],
  };
}

/**
 * The MCP server command for the generated config.
 *
 * Default: `npx -y @wayblink/kanbanplus-mcp`, which is what you want once
 * the packages are published. `--local` instead points at the sibling package
 * in this checkout, so the config works before publishing — and survives the
 * package never being published at all.
 */
function mcpEntry(
  agent: string,
  projectDir: string,
  local: boolean,
): { command: string; args: string[] } {
  if (local) {
    const bin = resolveLocalMcpBin();
    if (!bin) {
      throw new Error(
        "ukb init --local could not find packages/mcp/dist/bin.js in this checkout. " +
          "Run `pnpm -r build` first, or drop --local to use the published package.",
      );
    }
    // process.execPath rather than "node": the agent harness may not have node
    // on its PATH, but it always has this one.
    // No --dir: the store is centralised, so every project shares one board and
    // separates its work with the `project` field.
    return { command: process.execPath, args: [bin, "--agent", agent] };
  }
  return {
    command: "npx",
    args: ["-y", "-p", "kanbanplus", "kb-mcp", "--agent", agent],
  };
}

/**
 * Locate `packages/mcp/dist/bin.js` by walking up from this package, so it
 * works from a source checkout but not from an installed copy.
 */
function resolveLocalMcpBin(): string | undefined {
  const url = hereUrl();
  if (!url) return undefined;
  let dir = dirname(fileURLToPath(url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, "packages", "mcp", "dist", "bin.js");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** `import.meta.url` is undefined in the esbuild bundle — fall back to argv[1]. */
function hereUrl(): string | undefined {
  if (
    typeof import.meta.url === "string" &&
    import.meta.url.startsWith("file:")
  ) {
    return import.meta.url;
  }
  const entry = process.argv[1];
  return entry ? fileURLToPath(entry) : undefined;
}

const GENERIC_DOCS_SNIPPET = `${DOCS_START}
## Kanban workflow

This machine shares one board across projects: the store is \`~/.ukb/\`, so every checkout reads and writes the same data regardless of the directory it runs from. Projects are separated by the card's \`project\` field. A bare \`ukb\` is the current-project view: it infers the project from the directory you run it in and lists that project's open cards (todo, doing, review).

- Start every turn with \`ukb\` — it lists the current project's open cards for the directory you are in. Treat it as work to do, not a status report.
- Before working a card, read it: \`ukb show <id>\` (the body holds the target files and acceptance criteria).
- Always claim before starting: \`ukb claim <id>\` — it moves the card to doing and marks you as the owner.
- When the work is ready: \`ukb review <id>\`. As the reviewer, approve with \`ukb done <id>\`.
- If work has to go back: \`ukb reopen <id>\` and say why via \`ukb edit <id> --body "..."\`.
- Wire up what a card depends on: \`ukb relate <id> --with <other> --as upstream\` (or \`downstream\`). Unfinished upstream work blocks a claim.
- Put the paperwork on the card, not in the body: \`ukb note <id> "design doc" --url docs/design.md\`. Local markdown and HTML render in the Web UI.
- Prefer the structured tools when they are available — the \`ukb\` tool on Pi, the \`kanban_*\` MCP tools elsewhere — and fall back to the CLI.

\`ukb board\` shows everything. \`ukb web\` opens the board in a browser.

One machine has one board and one \`~/.config/ukb/config.json\`: its \`owner\` is the human you are working for, and the owner may edit or delete any card. \`ukb doctor\` prints the config path, the owner and who you are acting as.
${DOCS_END}`;

const FRAMEWORKS: Record<string, FrameworkSpec> = {
  "claude-code": {
    agent: "claude-code",
    label: "Claude Code",
    files: [
      ".mcp.json",
      ".claude/settings.json",
      "~/.config/ukb/hooks/runtime-heartbeat.mjs",
      "~/.config/ukb/hooks/cli.json",
      "CLAUDE.md",
    ],
    entry: (projectDir, local) => mcpEntry("claude-code", projectDir, local),
    notes: [
      "Restart Claude Code (or reload the project) so it picks up .mcp.json.",
      "Commit .mcp.json if you want the whole team to share the board.",
      "Runtime heartbeat hooks are installed in .claude/settings.json; restart Claude Code to load them.",
    ],
    write: ({
      projectDir,
      home,
      entry,
      browserEntry,
      docsPath,
      dryRun,
      local,
    }) => {
      const config = join(projectDir, ".mcp.json");
      mergeJson(config, "mcpServers", "using-kanban", entry, dryRun);
      if (browserEntry)
        mergeJson(config, "mcpServers", "playwright", browserEntry, dryRun);
      installRuntimeHookScript(home, local, dryRun);
      mergeRuntimeHookConfig(
        join(projectDir, ".claude", "settings.json"),
        runtimeHookCommand(home, "claude-code"),
        dryRun,
      );
      upsertDocs(docsPath, dryRun);
    },
  },
  codex: {
    agent: "codex",
    label: "Codex",
    files: [
      "~/.codex/config.toml",
      "~/.codex/hooks.json",
      "~/.config/ukb/hooks/runtime-heartbeat.mjs",
      "~/.config/ukb/hooks/cli.json",
      "AGENTS.md",
    ],
    entry: (projectDir, local) => mcpEntry("codex", projectDir, local),
    notes: [
      "The config.toml block is marker-delimited and safe to re-run.",
      "AGENTS.md is read by Codex on every run in this project.",
      "Codex requires non-managed hooks to be reviewed: run /hooks and trust the using-kanban runtime hook.",
    ],
    write: ({
      home,
      env,
      projectDir,
      entry,
      browserEntry,
      docsPath,
      dryRun,
      local,
    }) => {
      const codexHome = resolveCodexHome(home, env);
      const config = join(codexHome, "config.toml");
      upsertToml(config, "using-kanban", entry, dryRun);
      if (browserEntry) upsertToml(config, "playwright", browserEntry, dryRun);
      installRuntimeHookScript(home, local, dryRun);
      mergeRuntimeHookConfig(
        join(codexHome, "hooks.json"),
        runtimeHookCommand(home, "codex"),
        dryRun,
      );
      upsertDocs(docsPath, dryRun);
      void projectDir;
    },
  },
  opencode: {
    agent: "opencode",
    label: "opencode",
    files: ["opencode.json", "AGENTS.md"],
    entry: (projectDir, local) => {
      const { command, args } = mcpEntry("opencode", projectDir, local);
      return { type: "local", command: [command, ...args] };
    },
    notes: ["opencode reads opencode.json from the project root."],
    write: ({ projectDir, entry, browserEntry, docsPath, dryRun }) => {
      const config = join(projectDir, "opencode.json");
      mergeJson(config, "mcp", "using-kanban", entry, dryRun);
      if (browserEntry) {
        mergeJson(
          config,
          "mcp",
          "playwright",
          {
            type: "local",
            command: ["npx", ...(browserEntry.args as string[])],
          },
          dryRun,
        );
      }
      upsertDocs(docsPath, dryRun);
    },
  },
  pi: {
    agent: "pi",
    label: "Pi",
    files: ["~/.pi/agent/settings.json", "AGENTS.md"],
    // Pi has no project-level MCP file: it reads ~/.pi/agent/mcp.json for
    // servers and ~/.pi/agent/settings.json `packages` for extensions.
    entry: (projectDir, local) =>
      local
        ? {
            command: process.execPath,
            args: [resolveLocalMcpBin() ?? "", "--agent", "pi"],
          }
        : mcpEntry("pi", projectDir, false),
    notes: [
      "Pi picks the package up from ~/.pi/agent/settings.json — restart Pi to load it.",
      "The package ships both the extension (tools in context) and the skill (workflow).",
    ],
    write: ({ home, projectDir, dryRun }) => {
      registerPiPackage(home, dryRun);
      upsertDocs(join(projectDir, "AGENTS.md"), dryRun);
    },
  },
  dsh: {
    agent: "dsh",
    label: "DeepSeek Harness",
    // DSH installs bundles through its own profile manager, so there is no
    // config file to merge here; the checkout snippet is what a project needs.
    files: ["AGENTS.md"],
    entry: () => ({}),
    notes: [
      "Add the bundle in DSH: Plugins > Add plugin > packages/dsh in this checkout.",
      "The bundle ships the ukb tool, the /ukb command and the board guidance — no MCP config needed.",
    ],
    write: ({ docsPath, dryRun }) => {
      upsertDocs(docsPath, dryRun);
    },
  },
};

const ALIASES: Record<string, string> = {
  pi: "pi",
  dsh: "dsh",
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  opencode: "opencode",
};

export async function runInit(
  flags: Record<string, string | true>,
  io: Io,
  projectDir: string,
  home: string = homedir(),
): Promise<number> {
  const requested = flagString(flags, "for");
  if (!requested) {
    io.stderr(
      "ukb init needs a framework: ukb init --for claude-code | codex | opencode\n",
    );
    io.stderr(
      `known frameworks: ${Object.keys(FRAMEWORKS).join(", ")} (others get the generic setup)\n`,
    );
    return 1;
  }

  const dryRun = flagBoolean(flags, "dry-run");
  const local = flagBoolean(flags, "local");
  const browserEntry = flagBoolean(flags, "browser")
    ? browserMcpEntry()
    : undefined;
  const key = ALIASES[requested] ?? requested;
  const spec = FRAMEWORKS[key];
  const agentName = spec?.agent ?? flagString(flags, "agent") ?? "agent";

  const entry = spec
    ? spec.entry(projectDir, local)
    : mcpEntry(agentName, projectDir, local);

  io.stdout(`ukb init — ${spec ? spec.label : requested}`);
  io.stdout(`  project  ${projectDir}`);
  io.stdout(`  agent    ${agentName}`);
  if (dryRun) io.stdout("  dry run  nothing will be written");
  if (local)
    io.stdout("  local    using this checkout, not the published package");
  io.stdout("");

  if (!spec) {
    // Unknown harness: print the config for the user to paste, and still teach
    // the workflow through the docs file every agent reads.
    io.stdout(
      `No dedicated installer for "${requested}" yet. Add this MCP server to your harness:`,
    );
    io.stdout("");
    const servers: Record<string, unknown> = { "using-kanban": entry };
    if (browserEntry) servers.playwright = browserEntry;
    io.stdout(JSON.stringify({ mcpServers: servers }, null, 2));
    io.stdout("");
    upsertDocs(join(projectDir, "AGENTS.md"), dryRun);
    io.stdout(
      `  wrote    AGENTS.md (workflow snippet — most harnesses read it)`,
    );
    return 0;
  }

  spec.write({
    projectDir,
    home,
    env: io.env,
    entry,
    browserEntry,
    docsPath: join(
      projectDir,
      key === "claude-code" ? "CLAUDE.md" : "AGENTS.md",
    ),
    dryRun,
    local,
  });

  const customCodexHome =
    key === "codex" && io.env.CODEX_HOME?.trim()
      ? resolveCodexHome(home, io.env)
      : undefined;
  for (const file of spec.files) {
    const shown =
      customCodexHome && file.startsWith("~/.codex/")
        ? join(customCodexHome, file.slice("~/.codex/".length))
        : file;
    io.stdout(`  wrote    ${shown}`);
  }
  if (browserEntry) {
    io.stdout("  wrote    playwright MCP server (agents can drive a browser)");
  }
  for (const note of spec.notes) {
    io.stdout(`  note     ${note}`);
  }
  return 0;
}

/* ------------------------------- writers ------------------------------- */

function mergeJson(
  path: string,
  section: string,
  key: string,
  entry: Record<string, unknown>,
  dryRun: boolean,
): void {
  const existing = readJson(path);
  const target = (existing[section] ?? {}) as Record<string, unknown>;
  target[key] = entry;
  existing[section] = target;
  writeText(path, `${JSON.stringify(existing, null, 2)}\n`, dryRun);
}

/** `CODEX_HOME` overrides `~/.codex`; accept a leading `~` like a shell would. */
function resolveCodexHome(home: string, env: NodeJS.ProcessEnv): string {
  const configured = env.CODEX_HOME?.trim();
  if (!configured) return join(home, ".codex");
  if (configured === "~") return home;
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return join(home, configured.slice(2));
  }
  return resolve(configured);
}

interface TomlTable {
  readonly line: number;
  readonly path: string[];
  readonly array: boolean;
}

type TomlMultiline = '"""' | "'''";

/** Split `mcp_servers."using-kanban"` into its decoded key path. */
function tomlKeyPath(content: string): string[] | undefined {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index]!;
    if (quote === '"') {
      if (char === "\\") {
        const escaped = content[index + 1];
        if (escaped === undefined) return undefined;
        current += escaped;
        index += 1;
        continue;
      }
      if (char === '"') {
        quote = undefined;
        continue;
      }
      current += char;
      continue;
    }
    if (quote === "'") {
      if (char === "'") {
        quote = undefined;
        continue;
      }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ".") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (quote !== undefined) return undefined;
  segments.push(current.trim());
  return segments.some((segment) => segment === "") ? undefined : segments;
}

/** Parse a single-bracket TOML table header, ignoring `[[array]]` tables. */
function parseTomlTableHeader(
  line: string,
): { path: string[]; array: boolean } | undefined {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("[")) return undefined;
  const array = trimmed.startsWith("[[");
  const opening = array ? 2 : 1;
  let quote: '"' | "'" | undefined;
  let close = -1;
  for (let index = opening; index < trimmed.length; index += 1) {
    const char = trimmed[index]!;
    if (quote === '"') {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "]") {
      if (array && trimmed[index + 1] !== "]") continue;
      close = index;
      break;
    }
  }
  if (close === -1) return undefined;
  const rest = trimmed.slice(close + (array ? 2 : 1));
  if (rest.trim() !== "" && !rest.trimStart().startsWith("#")) return undefined;
  const path = tomlKeyPath(trimmed.slice(opening, close));
  return path ? { path, array } : undefined;
}

function closingTripleQuote(line: string, from: number): number {
  for (let index = from; index + 2 < line.length; index += 1) {
    if (
      line[index] !== '"' ||
      line[index + 1] !== '"' ||
      line[index + 2] !== '"'
    ) {
      continue;
    }
    let backslashes = 0;
    for (let back = index - 1; back >= from && line[back] === "\\"; back -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) return index;
  }
  return -1;
}

/** Track multiline strings so a `[table]` line inside one is not a header. */
function advanceTomlMultiline(
  line: string,
  initial: TomlMultiline | undefined,
): TomlMultiline | undefined {
  let state = initial;
  let index = 0;
  while (index < line.length) {
    if (state === '"""') {
      const close = closingTripleQuote(line, index);
      if (close === -1) return state;
      state = undefined;
      index = close + 3;
      continue;
    }
    if (state === "'''") {
      const close = line.indexOf("'''", index);
      if (close === -1) return state;
      state = undefined;
      index = close + 3;
      continue;
    }
    const char = line[index]!;
    if (char === "#") return state;
    if (char === '"') {
      if (line.startsWith('"""', index)) {
        state = '"""';
        index += 3;
        continue;
      }
      index += 1;
      while (index < line.length) {
        if (line[index] === "\\") {
          index += 2;
          continue;
        }
        const inner = line[index]!;
        index += 1;
        if (inner === '"') break;
      }
      continue;
    }
    if (char === "'") {
      if (line.startsWith("'''", index)) {
        state = "'''";
        index += 3;
        continue;
      }
      const close = line.indexOf("'", index + 1);
      index = close === -1 ? line.length : close + 1;
      continue;
    }
    index += 1;
  }
  return state;
}

function scanTomlTables(lines: string[]): TomlTable[] {
  const tables: TomlTable[] = [];
  let multiline: TomlMultiline | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (multiline === undefined) {
      const header = parseTomlTableHeader(line);
      if (header) tables.push({ line: index, ...header });
    }
    multiline = advanceTomlMultiline(line, multiline);
  }
  return tables;
}

function upsertToml(
  path: string,
  key: string,
  entry: Record<string, unknown>,
  dryRun: boolean,
): void {
  const { start: startMarker, end: endMarker } = tomlMarkers(key);
  const args = (entry.args as string[]).map((arg) => `"${arg}"`).join(", ");
  const blockLines = [
    startMarker,
    `[mcp_servers.${key}]`,
    `command = "${String(entry.command)}"`,
    `args = [${args}]`,
    endMarker,
  ];

  const current = readText(path);
  const lines = current.split("\n");
  const tables = scanTomlTables(lines);

  // Pair marker lines first. A config that the old installer broke (one marked
  // block plus one handwritten table) is healed down to the single block.
  const blocks: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.trim() !== startMarker) continue;
    let end = index + 1;
    while (end < lines.length && lines[end]?.trim() !== endMarker) end += 1;
    if (end >= lines.length) continue;
    blocks.push({ start: index, end });
    index = end;
  }

  const isTarget = (table: TomlTable): boolean =>
    !table.array &&
    table.path.length === 2 &&
    table.path[0] === "mcp_servers" &&
    table.path[1] === key;
  const insideBlock = (line: number): boolean =>
    blocks.some((block) => line >= block.start && line <= block.end);

  // A table section runs until the next header or marker. Trailing blank lines
  // and comments stay put, so comments meant for the next table survive.
  const boundaries = [
    ...tables.map((table) => table.line),
    ...blocks.flatMap((block) => [block.start, block.end]),
    lines.length,
  ].sort((left, right) => left - right);
  const sectionEnd = (headerLine: number): number => {
    const nextBoundary =
      boundaries.find((boundary) => boundary > headerLine) ?? lines.length;
    let end = nextBoundary;
    while (end > headerLine + 1) {
      const candidate = lines[end - 1] ?? "";
      if (candidate.trim() === "" || candidate.trimStart().startsWith("#")) {
        end -= 1;
      } else {
        break;
      }
    }
    return end;
  };

  const edits: Array<{
    start: number;
    end: number;
    replacement: string[];
  }> = [];
  if (blocks.length > 0) {
    const canonical = blocks[0]!;
    edits.push({
      start: canonical.start,
      end: canonical.end + 1,
      replacement: blockLines,
    });
    for (const block of blocks.slice(1)) {
      edits.push({ start: block.start, end: block.end + 1, replacement: [] });
    }
  }
  // A handwritten `[mcp_servers.using-kanban]` (bare or quoted, any indent) is
  // the same table; appending another declaration would make the file invalid.
  // Replace the first one in place and drop any extras. Subtables such as
  // `[mcp_servers.using-kanban.env]` are deeper paths and stay untouched.
  const targets = tables.filter(
    (table) => isTarget(table) && !insideBlock(table.line),
  );
  for (const [index, table] of targets.entries()) {
    const end = sectionEnd(table.line);
    if (blocks.length === 0 && index === 0) {
      edits.push({ start: table.line, end, replacement: blockLines });
    } else {
      edits.push({ start: table.line, end, replacement: [] });
    }
  }

  if (edits.length > 0) {
    const nextLines = [...lines];
    for (const edit of edits.sort((left, right) => right.start - left.start)) {
      nextLines.splice(edit.start, edit.end - edit.start, ...edit.replacement);
    }
    writeText(path, nextLines.join("\n"), dryRun);
    return;
  }

  const separator =
    current.length === 0 || current.endsWith("\n\n")
      ? ""
      : current.endsWith("\n")
        ? "\n"
        : "\n\n";
  writeText(path, `${current}${separator}${blockLines.join("\n")}\n`, dryRun);
}

/**
 * Point Pi at the local `packages/pi` package by adding it to the `packages`
 * array in ~/.pi/agent/settings.json.
 *
 * A plain mcp.json entry is not enough: it defaults to `exposure: "codemode"`,
 * so the tools stay invisible to the model. The package instead registers a
 * native `ukb` tool (and a `/ukb` slash command) as a Pi extension, which lands
 * the board directly in the agent's tool list — the difference between an agent
 * using the board and never touching it.
 */
function registerPiPackage(home: string, dryRun: boolean): void {
  const settingsPath = join(home, ".pi", "agent", "settings.json");
  const settings = readJson(settingsPath);
  const existing = Array.isArray(settings.packages)
    ? (settings.packages as unknown[])
    : [];
  const target = resolveLocalPiPackage();
  if (!target) {
    throw new Error(
      "ukb init --for pi could not find packages/pi in this checkout. " +
        "Run it from a source checkout, or add the package to ~/.pi/agent/settings.json by hand.",
    );
  }

  // Compare resolved paths, not spellings. The same checkout has been written
  // by hand as `../../yard/…/packages/pi` (relative to this settings file) and
  // by this installer as an absolute path; a raw `includes()` sees two strings,
  // so Pi loads the board twice and registers every tool and slash command
  // twice. Pi resolves a relative entry against the settings file's directory,
  // which is what `resolve` here does too.
  const agentDir = dirname(settingsPath);
  const isSamePackage = (entry: string): boolean =>
    !entry.startsWith("npm:") && resolve(agentDir, entry) === resolve(target);

  const strings = existing.filter(
    (entry): entry is string => typeof entry === "string",
  );
  const kept = strings.filter(
    (entry, index) =>
      // Keep the first spelling of the package — the one already there is the
      // one the human wrote — and drop later duplicates of the same path.
      !isSamePackage(entry) || strings.findIndex(isSamePackage) === index,
  );
  const others = existing.filter((entry) => typeof entry !== "string");
  settings.packages = kept.some(isSamePackage) ? kept : [...kept, target];
  if (others.length > 0)
    settings.packages = [...(settings.packages as unknown[]), ...others];

  writeText(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, dryRun);
}

/** `<repo>/packages/pi`, found by walking up from this package. */
function resolveLocalPiPackage(): string | undefined {
  const url = hereUrl();
  if (!url) return undefined;
  let dir = dirname(fileURLToPath(url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, "packages", "pi", "package.json");
    if (existsSync(candidate)) return dirname(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function upsertDocs(path: string, dryRun: boolean): void {
  const current = readText(path);
  let next: string;
  if (current.includes(DOCS_START) && current.includes(DOCS_END)) {
    const start = current.indexOf(DOCS_START);
    const end = current.indexOf(DOCS_END) + DOCS_END.length;
    next = `${current.slice(0, start)}${GENERIC_DOCS_SNIPPET}${current.slice(end)}`;
  } else {
    const separator =
      current.length === 0 ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    next = `${current}${separator}${GENERIC_DOCS_SNIPPET}\n`;
  }
  writeText(path, next, dryRun);
}

/* -------------------------------- fs utils ------------------------------ */

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    throw new Error(
      `${path} exists but is not valid JSON — fix or remove it and re-run`,
    );
  }
  return {};
}

function readText(path: string): string {
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8");
}

function writeText(path: string, contents: string, dryRun: boolean): void {
  if (dryRun) return;
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, contents, "utf8");
}

export { FRAMEWORKS, GENERIC_DOCS_SNIPPET };
