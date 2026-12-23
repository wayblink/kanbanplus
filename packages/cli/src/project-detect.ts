import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { DOCS_END, DOCS_START } from "./init.js";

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

export interface GitRepoInfo {
  /** The worktree root from `git rev-parse --show-toplevel`. */
  readonly topLevel: string;
  /** The shared git dir from `git rev-parse --git-common-dir`. */
  readonly commonDir: string;
}

export interface ProjectDetectionOptions {
  /** The shared board's store dir (`--dir` / `UKB_DIR` / home). Never a project marker. */
  readonly boardDir?: string;
  /** User home; `~/.ukb` is the shared store, not this project's marker. */
  readonly home?: string;
  /** Test seam for git; defaults to `git rev-parse --show-toplevel --git-common-dir`. */
  readonly gitRepo?: (cwd: string) => GitRepoInfo | null;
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

/**
 * A path with symlinks resolved as far as it exists. A store directory may not
 * have been created yet, so resolve its deepest existing ancestor and append
 * the missing segments; otherwise a symlinked home or board dir would compare
 * as two different strings.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** Whether `child` is `parent` itself or lives somewhere beneath it. */
function isWithin(parent: string, child: string): boolean {
  if (parent === child) return true;
  const relativePath = relative(parent, child);
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith("../") &&
    !relativePath.startsWith("..\\") &&
    !isAbsolute(relativePath)
  );
}

/** The shared `.ukb/` store under an already-canonical board base. */
function storePathFor(boardPath: string | null): string | null {
  return boardPath === null ? null : canonicalPath(join(boardPath, ".ukb"));
}

/**
 * The directories a project marker may be read from, nearest first.
 *
 * The home directory is a boundary, not a candidate: `~/AGENTS.md` and
 * `~/package.json` describe the household, not a checkout underneath it, and
 * every directory above home (`/Users`, `/`) is just as unrelated. The shared
 * board store is skipped too. Comparisons resolve symlinks so `~` reached
 * through a link is still home.
 */
function projectAncestors(
  start: string,
  home: string | undefined,
  boardDir: string | undefined,
): string[] {
  const homePath = home === undefined ? null : canonicalPath(home);
  const boardPath = boardDir === undefined ? null : canonicalPath(boardDir);
  const storePath = storePathFor(boardPath);
  // The store is board infrastructure: nothing inside `<boardDir>/.ukb` can
  // declare a project, however deep the cwd is.
  if (storePath !== null && isWithin(storePath, canonicalPath(start))) {
    return [];
  }
  const dirs: string[] = [];
  for (const dir of ancestors(start)) {
    const canonical = canonicalPath(dir);
    if (homePath !== null && isWithin(canonical, homePath)) break;
    // The board base itself holds the shared `.ukb/` store; its own marker is
    // not a project. Subdirectories stay candidates: with the default board
    // dir (`~`) all the user's checkouts live beneath it.
    if (boardPath !== null && canonical === boardPath) continue;
    if (storePath !== null && isWithin(storePath, canonical)) continue;
    dirs.push(dir);
  }
  return dirs;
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

/**
 * The installer owns the content between these markers (`GENERIC_DOCS_SNIPPET`
 * in init.ts). Older templates put `## Kanban — using-kanban` inside that
 * block, which looks like a project declaration but names the tool, not the
 * checkout. Strip every managed block first, so an old template never becomes a
 * project — while an explicit heading outside the block always does, including
 * `using-kanban` or `kanbanplus` when the user really declares one.
 */
function withoutManagedBlocks(text: string): string {
  let outside = "";
  let cursor = 0;
  for (;;) {
    const start = text.indexOf(DOCS_START, cursor);
    if (start === -1) {
      outside += text.slice(cursor);
      return outside;
    }
    outside += text.slice(cursor, start);
    const end = text.indexOf(DOCS_END, start + DOCS_START.length);
    if (end === -1) {
      // An unterminated managed block owns the rest of the file: it was still
      // written by the installer, so nothing in it may declare a project.
      return outside;
    }
    cursor = end + DOCS_END.length;
  }
}

function readAgentsProject(path: string): string | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  for (const match of withoutManagedBlocks(text).matchAll(
    /^##[ \t]+Kanban[ \t]*[—–-][ \t]*(.+?)[ \t]*$/gmu,
  )) {
    const name = nonEmpty(match[1]);
    // The installer's snippet shows `<project>` as a placeholder; it is not a
    // project name until someone replaces it.
    if (name === null || /^<.*>$/u.test(name)) continue;
    return name;
  }
  return null;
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
    nonEmpty(parsed.project)
  );
}

/**
 * The git repository's roots, from its common git dir.
 *
 * `rev-parse --show-toplevel` returns the worktree folder, which for
 * `<repo>-wt/<card>` is the card id, not the project. The common dir stays
 * `<main>/.git` inside every linked worktree, so its parent names the repo.
 * For a bare repository the common dir itself ends in `.git`.
 */
function gitRepo(cwd: string): GitRepoInfo | null {
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel", "--git-common-dir"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      },
    ).trim();
  } catch {
    return null;
  }
  if (output === "") return null;
  const lines = output.split(/\r?\n/u);
  const topLevel = lines[0]?.trim() ?? "";
  const commonDir = lines[1]?.trim() ?? "";
  if (topLevel === "" || commonDir === "") return null;
  return {
    topLevel: resolve(cwd, topLevel),
    commonDir: resolve(cwd, commonDir),
  };
}

function repoNameFromCommonDir(commonDir: string): string | null {
  const common = canonicalPath(commonDir);
  const name = basename(common);
  if (name === ".git") return nonEmpty(basename(dirname(common)));
  if (name.endsWith(".git")) return nonEmpty(name.slice(0, -4));
  return nonEmpty(name);
}

/**
 * Git's answer must stay inside the same directory boundary as file markers:
 * `~` may itself be a dotfiles repo, and an ancestor of home may be a repo;
 * resolving that from a scratch dir under home would invent a project. A repo
 * rooted at or inside the shared board store is board infrastructure, not
 * project context. Both paths git reports are checked, and symlinks are
 * resolved first, so neither spelling can smuggle a repo across the boundary.
 *
 * The board base itself is not a project either, but a normal checkout beneath
 * it is: the default base is `~`, so excluding everything under it would hide
 * every repository the user owns. Only the base's own repo and its `.ukb/`
 * store are skipped.
 */
function gitRepoOutOfBounds(
  repo: GitRepoInfo,
  home: string | undefined,
  boardDir: string | undefined,
): boolean {
  const homePath = home === undefined ? null : canonicalPath(home);
  const boardPath = boardDir === undefined ? null : canonicalPath(boardDir);
  const storePath = storePathFor(boardPath);
  const paths = [repo.topLevel, repo.commonDir];
  const common = canonicalPath(repo.commonDir);
  if (basename(common) === ".git") {
    // The `.git` dir's physical parent is the main repository root: that is
    // the directory a linked worktree would name itself after, so it needs
    // the same boundary checks as the worktree's own topLevel.
    paths.push(dirname(common));
  }
  for (const path of paths) {
    const canonical = canonicalPath(path);
    // The repo is home itself or an ancestor of home: every checkout under
    // home would otherwise inherit the user's household repo as its project.
    if (homePath !== null && isWithin(canonical, homePath)) return true;
    // The repo is rooted at the board base itself.
    if (boardPath !== null && canonical === boardPath) return true;
    // The repo is the shared store or lives inside it.
    if (storePath !== null && isWithin(storePath, canonical)) return true;
  }
  return false;
}

/**
 * Infer the project a cwd belongs to. Sources are tried in a fixed order:
 * `.ukb/` (cwd first, then ancestors), git checkout name, AGENTS.md heading,
 * package.json fields (`ukb.project` → `kanban.project` → `project`).
 *
 * Markers in the home directory, above it, and in the shared board store are
 * deliberately skipped: every checkout sees `~/.ukb/` as an ancestor when it
 * lives under the home directory, and `~/AGENTS.md` or `~/package.json` would
 * otherwise turn every scratch folder into whatever project the home happens
 * to declare. `null` means "this cwd has no project context", which is the
 * caller's signal to fall back to project counts rather than the whole board.
 */
export function detectProject(
  cwd: string,
  options: ProjectDetectionOptions = {},
): DetectedProject | null {
  // Walk the physical path: a symlink into a project must find the real
  // parents' markers, not just the link's logical ancestors.
  const start = canonicalPath(resolve(cwd));
  // Board infrastructure names no project, even when the store sits inside an
  // unrelated git checkout: skip the git probe too, not just file markers.
  const boardPath =
    options.boardDir === undefined ? null : canonicalPath(options.boardDir);
  const storePath = storePathFor(boardPath);
  if (storePath !== null && isWithin(storePath, start)) return null;
  const dirs = projectAncestors(start, options.home, options.boardDir);

  for (const dir of dirs) {
    if (!isDirectory(join(dir, ".ukb"))) continue;
    const name = nonEmpty(basename(dir));
    if (name !== null) return { name, source: "ukb" };
  }

  const repo = (options.gitRepo ?? gitRepo)(start);
  if (
    repo !== null &&
    !gitRepoOutOfBounds(repo, options.home, options.boardDir)
  ) {
    const name = repoNameFromCommonDir(repo.commonDir);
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

/** Previous project names that a checkout folder may still carry after a rename. */
export const PROJECT_ALIASES: ReadonlyMap<string, string> = new Map([
  ["using-kanban", "kanbanplus"],
]);

/**
 * Match a freshly inferred name to the board's spelling. Project slugs are
 * user-assigned strings, so a checkout folder that differs only by case should
 * still select the existing project (and its hint commands must name the slug
 * the board actually uses). A folder left with a renamed project's old name
 * maps to the new name, but only when no project still uses the old name: an
 * exact hit always wins, and unknown names stay as-is because a brand-new
 * project is still a valid context with zero cards.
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
  const alias = PROJECT_ALIASES.get(folded);
  if (alias !== undefined) {
    const aliasFolded = alias.toLowerCase();
    for (const name of known) {
      if (typeof name === "string" && name.toLowerCase() === aliasFolded) {
        return name;
      }
    }
  }
  return wanted;
}
