import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Where a cwd's project name came from, in the order we trust the sources.
 *
 * `.ukb/` is the project's own marker when a project keeps one. Otherwise the
 * git checkout names the project — its common dir, so a linked worktree names
 * the main repository instead of the worktree folder. A non-git directory can
 * still declare its project in AGENTS.md or package.json.
 */
export type ProjectDetectionSource = "ukb" | "git" | "agents" | "package";

export interface DetectedProject {
  readonly name: string;
  readonly source: ProjectDetectionSource;
}

export interface ProjectDetectionOptions {
  /** The shared board's store dir (`--dir` / `UKB_DIR` / home). Never a project marker. */
  readonly boardDir?: string;
  /** User home; `~/.ukb` is the shared store, not this project's marker. */
  readonly home?: string;
  /** Test seam for git; defaults to `git -C <cwd> rev-parse --git-common-dir`. */
  readonly gitRepoName?: (cwd: string) => string | null;
}

function ancestors(start: string): string[] {
  const dirs: string[] = [];
  let current = resolve(start);
  for (;;) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nestedProject(value: unknown): string | null {
  return nonEmpty(object(value)?.project);
}

function readAgentsProject(path: string): string | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const match = text.match(/^##[ \t]+Kanban[ \t]*[—–-][ \t]*(.+?)[ \t]*$/mu);
  const name = nonEmpty(match?.[1]);
  // The installer's snippet shows `<project>` as a placeholder; it is not a
  // project name until someone replaces it.
  return name !== null && /^<.*>$/u.test(name) ? null : name;
}

function readPackageProject(path: string): string | null {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = object(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
  if (parsed === null) return null;
  return (
    nestedProject(parsed.ukb) ??
    nestedProject(parsed.kanban) ??
    nonEmpty(parsed.name)
  );
}

/**
 * The git repository's name, from its common git dir.
 *
 * `rev-parse --show-toplevel` returns the worktree folder, which for
 * `<repo>-wt/<card>` is the card id, not the project. The common dir stays
 * `<main>/.git` inside every linked worktree, so its parent names the repo.
 * For a bare repository the common dir itself ends in `.git`.
 */
function gitRepoName(cwd: string): string | null {
  let output: string;
  try {
    output = execFileSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch {
    return null;
  }
  if (output === "") return null;
  const common = resolve(cwd, output);
  const name = basename(common);
  if (name === ".git") return nonEmpty(basename(dirname(common)));
  if (name.endsWith(".git")) return nonEmpty(name.slice(0, -4));
  return nonEmpty(name);
}

/**
 * Infer the project a cwd belongs to. Sources are tried in a fixed order:
 * `.ukb/` (cwd first, then ancestors), git checkout name, AGENTS.md heading,
 * package.json fields (`ukb.project` → `kanban.project` → `name`).
 *
 * The shared board's own `.ukb/` directories are deliberately skipped: every
 * checkout sees `~/.ukb/` as an ancestor when it lives under the home
 * directory, and treating that as a name would invent the home folder's name
 * as a project. `null` means "this cwd has no project context", which is the
 * caller's signal to fall back to project counts rather than the whole board.
 */
export function detectProject(
  cwd: string,
  options: ProjectDetectionOptions = {},
): DetectedProject | null {
  const start = resolve(cwd);
  const excluded = new Set<string>();
  if (options.home !== undefined) excluded.add(resolve(options.home));
  if (options.boardDir !== undefined) excluded.add(resolve(options.boardDir));
  const dirs = ancestors(start);

  for (const dir of dirs) {
    if (!isDirectory(join(dir, ".ukb"))) continue;
    if (excluded.has(dir)) continue;
    const name = nonEmpty(basename(dir));
    if (name !== null) return { name, source: "ukb" };
  }

  const gitName = (options.gitRepoName ?? gitRepoName)(start);
  if (gitName !== null) {
    const name = nonEmpty(gitName);
    if (name !== null) return { name, source: "git" };
  }

  // One directory at a time, AGENTS.md before package.json: a nested checkout
  // is closer context than a root-level manifest, and the agent-facing heading
  // outranks package metadata in the same directory.
  for (const dir of dirs) {
    const agents = readAgentsProject(join(dir, "AGENTS.md"));
    if (agents !== null) return { name: agents, source: "agents" };
    const packageName = readPackageProject(join(dir, "package.json"));
    if (packageName !== null) return { name: packageName, source: "package" };
  }

  return null;
}

/**
 * Match a freshly inferred name to the board's spelling. Project slugs are
 * user-assigned strings, so a checkout folder that differs only by case should
 * still select the existing project (and its hint commands must name the slug
 * the board actually uses). Unknown names stay as-is: a brand-new project is
 * still a valid context with zero cards.
 */
export function matchBoardProject(
  candidate: string,
  known: readonly (string | null | undefined)[],
): string {
  const wanted = candidate.trim();
  const folded = wanted.toLowerCase();
  for (const name of known) {
    if (typeof name === "string" && name.toLowerCase() === folded) return name;
  }
  return wanted;
}
