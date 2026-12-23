import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GENERIC_DOCS_SNIPPET } from "../src/init.js";
import { detectProject, matchBoardProject } from "../src/project-detect.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ukb-project-detect-"));
  tempDirs.push(dir);
  return dir;
}

function write(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

function initGit(cwd: string): void {
  mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-q"]);
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("detectProject", () => {
  it("uses a .ukb marker's parent directory name, also from a subdirectory", () => {
    const root = tempDir();
    const project = join(root, "iceberg-tools");
    mkdirSync(join(project, ".ukb"), { recursive: true });
    const nested = join(project, "packages", "cli");
    mkdirSync(nested, { recursive: true });

    expect(detectProject(project)).toEqual({
      name: "iceberg-tools",
      source: "ukb",
    });
    expect(detectProject(nested)).toEqual({
      name: "iceberg-tools",
      source: "ukb",
    });
  });

  it("ignores .ukb when it is the shared board store or the home directory", () => {
    const root = tempDir();
    const home = join(root, "home");
    mkdirSync(join(home, ".ukb"), { recursive: true });
    const scratch = join(home, "scratch");
    mkdirSync(scratch, { recursive: true });
    expect(
      detectProject(scratch, { home, boardDir: join(root, "elsewhere") }),
    ).toBeNull();

    const board = join(root, "board");
    mkdirSync(join(board, ".ukb"), { recursive: true });
    const underBoard = join(board, "src");
    mkdirSync(underBoard, { recursive: true });
    expect(
      detectProject(underBoard, { home: join(root, "home"), boardDir: board }),
    ).toBeNull();

    // Only the board base and its `.ukb` store are board infrastructure; a
    // project nested under the base is still a project.
    const nestedProject = join(board, "src", "nested-project");
    mkdirSync(join(nestedProject, ".ukb"), { recursive: true });
    expect(
      detectProject(nestedProject, {
        home: join(root, "home"),
        boardDir: board,
      }),
    ).toEqual({ name: "nested-project", source: "ukb" });

    // Manifests inside the shared store must not leak into project inference.
    const store = join(board, ".ukb", "nested");
    write(join(store, "AGENTS.md"), "## Kanban — store-leak\n");
    write(
      join(store, "package.json"),
      JSON.stringify({ project: "store-leak" }),
    );
    mkdirSync(join(store, ".ukb"), { recursive: true });
    expect(
      detectProject(store, { home: join(root, "home"), boardDir: board }),
    ).toBeNull();
  });

  it("ignores manifests in the home directory and above it", () => {
    const root = tempDir();
    const home = join(root, "home");
    write(join(home, "AGENTS.md"), "# Notes\n\n## Kanban — using-kanban\n");
    write(
      join(home, "package.json"),
      JSON.stringify({ name: "home-pkg", project: "using-kanban" }),
    );
    const scratch = join(home, "scratch");
    const yard = join(home, "yard");
    mkdirSync(scratch, { recursive: true });
    mkdirSync(yard, { recursive: true });
    const options = { home, boardDir: join(root, "board") };

    for (const cwd of [home, scratch, yard]) {
      expect(detectProject(cwd, options)).toBeNull();
    }

    // A sibling of home walks through home's parent; a manifest there is not
    // this project's context either.
    const sibling = join(root, "sibling");
    write(join(root, "AGENTS.md"), "## Kanban — root-name\n");
    mkdirSync(sibling, { recursive: true });
    expect(detectProject(sibling, options)).toBeNull();
  });

  it("ignores manifests in the shared board directory", () => {
    const root = tempDir();
    const board = join(root, "board");
    write(join(board, "AGENTS.md"), "## Kanban — board-name\n");
    write(
      join(board, "package.json"),
      JSON.stringify({ project: "board-name" }),
    );
    const underBoard = join(board, "src");
    mkdirSync(underBoard, { recursive: true });
    const options = { home: join(root, "home"), boardDir: board };

    expect(detectProject(board, options)).toBeNull();
    expect(detectProject(underBoard, options)).toBeNull();
  });

  it("recognises home and the board dir through symlinks", () => {
    const root = tempDir();
    const home = join(root, "home");
    write(join(home, "AGENTS.md"), "## Kanban — using-kanban\n");
    write(
      join(home, "package.json"),
      JSON.stringify({ project: "using-kanban" }),
    );
    const scratch = join(home, "scratch");
    mkdirSync(scratch, { recursive: true });
    const homeLink = join(root, "home-link");
    symlinkSync(home, homeLink);
    const options = { home, boardDir: join(root, "board") };

    expect(detectProject(homeLink, options)).toBeNull();
    expect(detectProject(join(homeLink, "scratch"), options)).toBeNull();
  });

  it("does not use a git repository rooted at home or at an ancestor of home", () => {
    const root = tempDir();
    const home = join(root, "home");
    initGit(home);
    const scratch = join(home, "scratch");
    mkdirSync(scratch, { recursive: true });
    const options = { home, boardDir: join(root, "board") };

    expect(detectProject(home, options)).toBeNull();
    expect(detectProject(scratch, options)).toBeNull();

    const outer = tempDir();
    initGit(outer);
    const nestedHome = join(outer, "home");
    const nestedScratch = join(nestedHome, "scratch");
    mkdirSync(nestedScratch, { recursive: true });
    expect(
      detectProject(nestedScratch, {
        home: nestedHome,
        boardDir: join(outer, "board"),
      }),
    ).toBeNull();
  });

  it("does not use a git repository rooted at the shared board dir", () => {
    const root = tempDir();
    const board = join(root, "board");
    initGit(board);
    const underBoard = join(board, "src");
    mkdirSync(underBoard, { recursive: true });
    const options = { home: join(root, "home"), boardDir: board };

    expect(detectProject(board, options)).toBeNull();
    expect(detectProject(underBoard, options)).toBeNull();
  });

  it("rejects linked worktrees whose main repository is home or the board dir", () => {
    const root = tempDir();
    const home = join(root, "home");
    initGit(home);
    git(home, [
      "-c",
      "user.name=tester",
      "-c",
      "user.email=tester@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);
    // A dotfiles repo at home: its linked worktree's topLevel is beneath home,
    // but the common dir's physical parent is home itself.
    const homeWorktree = join(home, "dotfiles-wt");
    git(home, ["worktree", "add", "-q", "-b", "card/dotfiles", homeWorktree]);
    expect(detectProject(homeWorktree, { home, boardDir: home })).toBeNull();

    // A repository at a custom board dir: its linked worktree lives elsewhere,
    // yet names the board dir through the common dir's parent.
    const board = join(root, "board");
    initGit(board);
    git(board, [
      "-c",
      "user.name=tester",
      "-c",
      "user.email=tester@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);
    const boardWorktree = join(root, "board-wt");
    git(board, ["worktree", "add", "-q", "-b", "card/board", boardWorktree]);
    expect(
      detectProject(boardWorktree, {
        home: join(root, "home"),
        boardDir: board,
      }),
    ).toBeNull();

    // An ordinary business repository beneath home keeps naming its main repo.
    const app = join(home, "repos", "my-app");
    initGit(app);
    git(app, [
      "-c",
      "user.name=tester",
      "-c",
      "user.email=tester@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);
    const appWorktree = join(home, "repos", "my-app-wt", "card-1");
    git(app, ["worktree", "add", "-q", "-b", "card/1", appWorktree]);
    expect(detectProject(appWorktree, { home, boardDir: home })).toEqual({
      name: "my-app",
      source: "git",
    });
  });

  it("does not fall through to git when the cwd is inside the shared store", () => {
    const root = tempDir();
    // The board dir itself lives inside an unrelated outer checkout; a cwd in
    // `<boardDir>/.ukb/...` must still name no project at all.
    const outer = join(root, "outer");
    initGit(outer);
    const board = join(outer, "board");
    mkdirSync(join(board, ".ukb", "nested"), { recursive: true });
    const inStore = join(board, ".ukb", "nested");
    const options = { home: join(root, "home"), boardDir: board };

    expect(detectProject(inStore, options)).toBeNull();
  });

  it("finds real git repos and linked worktrees under home when the board dir is home", () => {
    const root = tempDir();
    const home = join(root, "home");
    // A dotfiles repository at home must not swallow every checkout beneath it.
    initGit(home);
    const store = join(home, ".ukb");
    write(join(store, "AGENTS.md"), "## Kanban — store-leak\n");
    write(
      join(store, "package.json"),
      JSON.stringify({ project: "store-leak" }),
    );
    const storeProject = join(store, "store-project");
    mkdirSync(join(storeProject, ".ukb"), { recursive: true });

    const repo = join(home, "repos", "my-app");
    initGit(repo);
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, [
      "-c",
      "user.name=tester",
      "-c",
      "user.email=tester@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);
    const worktree = join(home, "repos", "my-app-wt", "card-1");
    git(repo, ["worktree", "add", "-q", "-b", "card/1", worktree]);
    const scratch = join(home, "repos", "scratch");
    mkdirSync(scratch, { recursive: true });
    const marked = join(home, "marked-project");
    mkdirSync(join(marked, ".ukb"), { recursive: true });
    const options = { home, boardDir: home };

    expect(detectProject(repo, options)).toEqual({
      name: "my-app",
      source: "git",
    });
    expect(detectProject(join(repo, "src"), options)).toEqual({
      name: "my-app",
      source: "git",
    });
    expect(detectProject(worktree, options)).toEqual({
      name: "my-app",
      source: "git",
    });
    expect(detectProject(marked, options)).toEqual({
      name: "marked-project",
      source: "ukb",
    });
    expect(detectProject(home, options)).toBeNull();
    expect(detectProject(scratch, options)).toBeNull();
    expect(detectProject(store, options)).toBeNull();
    expect(detectProject(storeProject, options)).toBeNull();
  });

  it("walks the physical path when a symlink points into a project", () => {
    const root = tempDir();
    const real = join(root, "real-project");
    write(join(real, "AGENTS.md"), "## Kanban — physical-project\n");
    const deep = join(real, "packages", "cli");
    mkdirSync(deep, { recursive: true });
    const link = join(root, "linked-cli");
    symlinkSync(deep, link);

    expect(detectProject(link)).toEqual({
      name: "physical-project",
      source: "agents",
    });

    const ukbProject = join(root, "ukb-project");
    mkdirSync(join(ukbProject, ".ukb"), { recursive: true });
    const ukbDeep = join(ukbProject, "sub");
    mkdirSync(ukbDeep, { recursive: true });
    const ukbLink = join(root, "linked-ukb");
    symlinkSync(ukbDeep, ukbLink);

    expect(detectProject(ukbLink)).toEqual({
      name: "ukb-project",
      source: "ukb",
    });
  });

  it("prefers .ukb over git and manifests", () => {
    const root = tempDir();
    const repo = join(root, "git-name");
    initGit(repo);
    const area = join(repo, "area");
    mkdirSync(join(area, ".ukb"), { recursive: true });
    write(
      join(area, "package.json"),
      JSON.stringify({ project: "package-name" }),
    );

    expect(detectProject(area)).toEqual({ name: "area", source: "ukb" });
  });

  it("uses the git repository name from a subdirectory", () => {
    const root = tempDir();
    const repo = join(root, "iceberg-tools");
    initGit(repo);
    const nested = join(repo, "packages", "cli");
    mkdirSync(nested, { recursive: true });

    expect(detectProject(nested)).toEqual({
      name: "iceberg-tools",
      source: "git",
    });
  });

  it("names a linked worktree after its main repository", () => {
    const root = tempDir();
    const main = join(root, "iceberg-tools");
    initGit(main);
    git(main, [
      "-c",
      "user.name=tester",
      "-c",
      "user.email=tester@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);
    const worktree = join(root, "iceberg-tools-wt", "2976");
    git(main, ["worktree", "add", "-q", "-b", "card/2976", worktree]);

    expect(detectProject(worktree)).toEqual({
      name: "iceberg-tools",
      source: "git",
    });
  });

  it("prefers git over AGENTS.md and package.json", () => {
    const root = tempDir();
    const repo = join(root, "git-name");
    initGit(repo);
    write(join(repo, "AGENTS.md"), "# Notes\n\n## Kanban — agents-name\n");
    write(
      join(repo, "package.json"),
      JSON.stringify({ project: "package-name" }),
    );

    expect(detectProject(repo)).toEqual({ name: "git-name", source: "git" });
  });

  it("reads ## Kanban — <project> from AGENTS.md", () => {
    const root = tempDir();
    const project = join(root, "agents-dir");
    write(
      join(project, "AGENTS.md"),
      "# Notes\n\n## Kanban — agents-project\n\nBody.\n",
    );

    expect(detectProject(project)).toEqual({
      name: "agents-project",
      source: "agents",
    });
  });

  it("ignores the generic workflow heading written by kb init", () => {
    const root = tempDir();
    const project = join(root, "plain");
    write(join(project, "AGENTS.md"), GENERIC_DOCS_SNIPPET);

    expect(
      detectProject(project, {
        home: join(root, "home"),
        boardDir: join(root, "board"),
      }),
    ).toBeNull();
  });

  it("ignores managed workflow blocks but reads explicit declarations outside them", () => {
    const root = tempDir();
    const project = join(root, "declared");
    const managedLegacy = [
      "<!-- using-kanban:start -->",
      "## Kanban workflow",
      "",
      "## Kanban — using-kanban",
      "<!-- using-kanban:end -->",
    ].join("\n");
    write(join(project, "AGENTS.md"), managedLegacy);
    expect(detectProject(project)).toBeNull();

    write(join(project, "AGENTS.md"), "## Kanban — kanbanplus\n");
    expect(detectProject(project)).toEqual({
      name: "kanbanplus",
      source: "agents",
    });

    write(join(project, "AGENTS.md"), "## Kanban — using-kanban\n");
    expect(detectProject(project)).toEqual({
      name: "using-kanban",
      source: "agents",
    });

    write(
      join(project, "AGENTS.md"),
      `${managedLegacy}\n## Kanban — actual-project\n`,
    );
    expect(detectProject(project)).toEqual({
      name: "actual-project",
      source: "agents",
    });

    write(
      join(project, "AGENTS.md"),
      `## Kanban — around-the-block\n\n${GENERIC_DOCS_SNIPPET}\n`,
    );
    expect(detectProject(project)).toEqual({
      name: "around-the-block",
      source: "agents",
    });
  });

  it("reads ukb.project, then kanban.project, then a top-level project from package.json", () => {
    const root = tempDir();
    const project = join(root, "package-dir");
    const packageJson = join(project, "package.json");
    write(
      packageJson,
      JSON.stringify({
        name: "package-name",
        ukb: { project: "ukb-name" },
        kanban: { project: "kanban-name" },
        project: "top-level-name",
      }),
    );
    expect(detectProject(project)).toEqual({
      name: "ukb-name",
      source: "package",
    });

    write(
      packageJson,
      JSON.stringify({
        name: "package-name",
        kanban: { project: "kanban-name" },
        project: "top-level-name",
      }),
    );
    expect(detectProject(project)).toEqual({
      name: "kanban-name",
      source: "package",
    });

    write(
      packageJson,
      JSON.stringify({ name: "package-name", project: "top-level-name" }),
    );
    expect(detectProject(project)).toEqual({
      name: "top-level-name",
      source: "package",
    });
  });

  it("does not treat package.json's npm name as a project", () => {
    const root = tempDir();
    const project = join(root, "package-dir");
    const packageJson = join(project, "package.json");
    write(packageJson, JSON.stringify({ name: "some-pkg" }));
    expect(detectProject(project)).toBeNull();

    write(packageJson, JSON.stringify({ name: "@scope/foo", project: "   " }));
    expect(detectProject(project)).toBeNull();
  });

  it("skips malformed or irrelevant manifests", () => {
    const root = tempDir();
    const project = join(root, "broken");
    write(join(project, "AGENTS.md"), "# Notes without a Kanban heading\n");
    write(join(project, "package.json"), "{not json");

    expect(detectProject(project)).toBeNull();
  });

  it("finds a manifest in an ancestor directory", () => {
    const root = tempDir();
    const project = join(root, "ancestor-project");
    const nested = join(project, "sub");
    write(join(project, "AGENTS.md"), "## Kanban — ancestor-from-agents\n");
    mkdirSync(nested, { recursive: true });
    expect(detectProject(nested)).toEqual({
      name: "ancestor-from-agents",
      source: "agents",
    });

    const packageProject = join(root, "package-ancestor");
    const packageNested = join(packageProject, "sub");
    write(
      join(packageProject, "package.json"),
      JSON.stringify({ project: "ancestor-from-package" }),
    );
    mkdirSync(packageNested, { recursive: true });
    expect(detectProject(packageNested)).toEqual({
      name: "ancestor-from-package",
      source: "package",
    });
  });
});

describe("matchBoardProject", () => {
  it("returns the board's spelling when only the case differs", () => {
    expect(
      matchBoardProject("Iceberg-Tools", [
        null,
        "other",
        "iceberg-tools",
        "Iceberg-Tools-extra",
      ]),
    ).toBe("iceberg-tools");
  });

  it("keeps an unknown candidate and trims it", () => {
    expect(matchBoardProject("  brand-new  ", ["iceberg-tools", null])).toBe(
      "brand-new",
    );
  });

  it("maps the previous using-kanban name to a renamed kanbanplus project", () => {
    expect(matchBoardProject("using-kanban", ["iceberg", "kanbanplus"])).toBe(
      "kanbanplus",
    );
    expect(matchBoardProject("Using-Kanban", ["kanbanplus"])).toBe(
      "kanbanplus",
    );
    expect(matchBoardProject("using-kanban", ["iceberg"])).toBe("using-kanban");
  });

  it("never lets an alias shadow a project that still has the old name", () => {
    expect(
      matchBoardProject("using-kanban", ["kanbanplus", "using-kanban"]),
    ).toBe("using-kanban");
    expect(
      matchBoardProject("USING-KANBAN", ["KanbanPlus", "Using-Kanban"]),
    ).toBe("Using-Kanban");
  });

  it("never reads Object.prototype properties as project aliases", () => {
    for (const candidate of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
    ]) {
      expect(matchBoardProject(candidate, ["kanbanplus"])).toBe(candidate);
    }
  });
});
