import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Card } from "@wayblink/kanbanplus-core";
import { runCommand, type Io } from "../src/commands.js";
import { formatProjectOpen } from "../src/render.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ukb-default-view-"));
  tempDirs.push(dir);
  return dir;
}

function write(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function makeIo(
  cwd: string,
  board: string,
  env: NodeJS.ProcessEnv = {},
  home: string = board,
): Io & { out: string[] } {
  const out: string[] = [];
  return {
    cwd,
    env: {
      USER: "tester",
      UKB_MACHINE_NAME: "tester",
      UKB_DIR: board,
      HOME: home,
      ...env,
    },
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
    home,
    out,
  };
}

async function run(
  argv: string[],
  cwd: string,
  board: string,
  home: string = board,
): Promise<Io & { out: string[] }> {
  const io = makeIo(cwd, board, {}, home);
  const code = await runCommand(argv, io);
  expect(code).toBe(0);
  return io;
}

function initGit(cwd: string): void {
  mkdirSync(cwd, { recursive: true });
  execFileSync("git", ["init", "-q", cwd], { stdio: "ignore" });
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("the bare kb view", () => {
  it("shows the current project's todo/doing/review, including unowned cards", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "iceberg-tools");
    initGit(project);

    await run(
      ["add", "unowned todo one", "--project", "iceberg-tools"],
      project,
      board,
    );
    await run(
      [
        "add",
        "unowned todo two",
        "--project",
        "iceberg-tools",
        "--priority",
        "high",
      ],
      project,
      board,
    );
    await run(
      ["add", "doing now", "--project", "iceberg-tools"],
      project,
      board,
    );
    await run(["claim", "3", "--agent", "someone"], project, board);
    await run(
      ["add", "review now", "--project", "iceberg-tools", "--assignee", "pi"],
      project,
      board,
    );
    await run(["claim", "4", "--agent", "pi"], project, board);
    await run(["review", "4", "--agent", "pi"], project, board);
    await run(
      ["add", "parked later", "--project", "iceberg-tools"],
      project,
      board,
    );
    await run(["move", "5", "someday"], project, board);
    await run(
      ["add", "finished", "--project", "iceberg-tools"],
      project,
      board,
    );
    await run(["done", "6"], project, board);
    await run(
      ["add", "other project open", "--project", "other-project"],
      project,
      board,
    );
    await run(
      [
        "add",
        "other project mine",
        "--project",
        "other-project",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );

    const io = await run([], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("project iceberg-tools — open cards (4):");
    expect(text).toContain("todo (2):");
    expect(text).toContain("doing (1):");
    expect(text).toContain("review (1):");
    expect(text).toContain(
      "#2 [todo] unowned todo two high project:iceberg-tools",
    );
    expect(text).toContain("#1 [todo] unowned todo one project:iceberg-tools");
    expect(text).toContain(
      "#3 [doing] doing now @someone project:iceberg-tools",
    );
    expect(text).toContain("#4 [review] review now @pi project:iceberg-tools");
    expect(text).not.toContain("parked later");
    expect(text).not.toContain("finished");
    expect(text).not.toContain("other project open");
    expect(text).not.toContain("other project mine");
    expect(text).toContain(
      "hidden: 3 cards not shown (2 open cards in other projects or untagged, 1 someday card in iceberg-tools) — next: ukb list — project counts; ukb board --project iceberg-tools — every state, including someday",
    );
    expect(text).toContain(
      "next: claim a todo card before working it — ukb claim 2",
    );
  });

  it("uses a .ukb marker found in an ancestor", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "ukb-project");
    mkdirSync(join(project, ".ukb"), { recursive: true });
    const nested = join(project, "src", "deep");
    mkdirSync(nested, { recursive: true });
    await run(
      ["add", "inside ukb project", "--project", "ukb-project"],
      project,
      board,
    );
    await run(
      ["add", "outside ukb project", "--project", "other-project"],
      project,
      board,
    );

    const io = await run([], nested, board);
    const text = io.out.join("\n");
    expect(text).toContain("project ukb-project — open cards (1):");
    expect(text).toContain("inside ukb project");
    expect(text).not.toContain("outside ukb project");
  });

  it("falls back to the AGENTS.md heading, then package.json's project field", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const agentsProject = join(root, "agents-project");
    write(
      join(agentsProject, "AGENTS.md"),
      "# Notes\n\n## Kanban — agents-project\n",
    );
    await run(
      ["add", "agents task", "--project", "agents-project"],
      agentsProject,
      board,
    );
    const agentsIo = await run([], agentsProject, board);
    expect(agentsIo.out.join("\n")).toContain("agents task");
    expect(agentsIo.out.join("\n")).toContain(
      "project agents-project — open cards (1):",
    );

    const packageProject = join(root, "package-project");
    write(
      join(packageProject, "package.json"),
      JSON.stringify({ name: "package-name", project: "package-project" }),
    );
    await run(
      ["add", "package task", "--project", "package-project"],
      packageProject,
      board,
    );
    const packageIo = await run([], packageProject, board);
    expect(packageIo.out.join("\n")).toContain("package task");
    expect(packageIo.out.join("\n")).toContain(
      "project package-project — open cards (1):",
    );
  });

  it("falls back to project counts when only the shared home has markers", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const home = join(root, "home");
    write(join(home, "AGENTS.md"), "# Notes\n\n## Kanban — using-kanban\n");
    write(
      join(home, "package.json"),
      JSON.stringify({ name: "home-pkg", project: "using-kanban" }),
    );
    mkdirSync(join(home, ".ukb"), { recursive: true });
    const scratch = join(home, "scratch");
    const yard = join(home, "yard");
    mkdirSync(scratch, { recursive: true });
    mkdirSync(yard, { recursive: true });

    await run(
      ["add", "alpha task", "--project", "alpha"],
      scratch,
      board,
      home,
    );
    await run(["add", "beta task", "--project", "beta"], yard, board, home);

    for (const cwd of [home, scratch, yard]) {
      const io = await run([], cwd, board, home);
      const text = io.out.join("\n");
      expect(text).toContain(`no project inferred from ${cwd}`);
      expect(text).toContain("projects (2):");
      expect(text).toContain("alpha");
      expect(text).toContain("beta");
      expect(text).not.toContain("project using-kanban");
      expect(text).not.toContain("todo (");
    }
  });

  it("matches the board's spelling case-insensitively", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "Iceberg-Tools");
    mkdirSync(join(project, ".ukb"), { recursive: true });
    await run(
      ["add", "case folded task", "--project", "iceberg-tools"],
      project,
      board,
    );

    const io = await run([], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("project iceberg-tools — open cards (1):");
    expect(text).toContain("case folded task");
    expect(text).not.toContain("project Iceberg-Tools");
    expect(text).toContain("ukb board --project iceberg-tools");
  });

  it("shows an empty project view when the context has no cards yet", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "brand-new");
    initGit(project);
    await run(
      ["add", "not mine to show", "--project", "other-project"],
      project,
      board,
    );

    const io = await run([], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("no open cards in brand-new (todo, doing, review).");
    expect(text).toContain(
      "hidden: 1 card not shown (1 open card in other projects or untagged) — next: ukb list — project counts; ukb board --project brand-new — every state, including someday",
    );
    expect(text).toContain("ukb add");
    expect(text).not.toContain("not mine to show");
  });

  it("maps the using-kanban checkout to the renamed kanbanplus project", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "using-kanban");
    initGit(project);
    await run(
      ["add", "renamed project task", "--project", "kanbanplus"],
      project,
      board,
    );
    await run(
      ["add", "other project task", "--project", "iceberg"],
      project,
      board,
    );

    const io = await run([], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("project kanbanplus — open cards (1):");
    expect(text).toContain("renamed project task");
    expect(text).not.toContain("other project task");
    expect(text).toContain("ukb board --project kanbanplus");
  });

  it("prefers a real using-kanban project over the alias", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "using-kanban");
    initGit(project);
    await run(
      ["add", "legacy name task", "--project", "using-kanban"],
      project,
      board,
    );
    await run(
      ["add", "renamed task", "--project", "kanbanplus"],
      project,
      board,
    );

    const io = await run([], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("project using-kanban — open cards (1):");
    expect(text).toContain("legacy name task");
    expect(text).not.toContain("renamed task");
    expect(text).toContain("ukb board --project using-kanban");
  });

  it("shell-quotes project names in next commands", () => {
    const project = "my 'odd' $project";
    const card: Card = {
      id: 1,
      title: "quoted task",
      body: null,
      state: "todo",
      assignee: null,
      reviewer: null,
      project,
      subproject: null,
      priority: "normal",
      blockedBy: [],
      blocks: [],
      parent: null,
      children: [],
      notes: [],
      createdBy: "tester",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    };
    const quoted = "'my '\\''odd'\\'' $project'";

    const open = formatProjectOpen({ project, allCards: [card] });
    expect(open).toContain(`project ${project} — open cards (1):`);
    expect(open).toContain(
      `ukb board --project ${quoted} — every state, including someday`,
    );

    const empty = formatProjectOpen({ project, allCards: [] });
    expect(empty).toContain(
      `no open cards in ${project} (todo, doing, review).`,
    );
    expect(empty).toContain(
      `ukb board --project ${quoted} — every state, including someday`,
    );
    expect(empty).toContain(
      `next: ukb add "<title>" --project ${quoted} — or ukb list to pick another project`,
    );
  });

  it("falls back to project counts when no project can be inferred", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    await run(["add", "alpha task", "--project", "alpha"], plain, board);
    await run(["add", "beta task", "--project", "beta"], plain, board);

    const io = await run([], plain, board);
    const text = io.out.join("\n");
    expect(text).toContain(`no project inferred from ${plain}`);
    expect(text).toContain("projects (2):");
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
    expect(text).toContain("ukb board --project <slug>");
    expect(text).not.toContain("alpha task");
    expect(text).not.toContain("beta task");
    expect(text).not.toContain("todo (");
    expect(existsSync(join(plain, ".ukb"))).toBe(false);
  });
});

describe("kb mine", () => {
  async function seedMineBoard(): Promise<{
    root: string;
    board: string;
    project: string;
  }> {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "iceberg-tools");
    initGit(project);
    await run(
      ["add", "unowned iceberg one", "--project", "iceberg-tools"],
      project,
      board,
    );
    await run(
      ["add", "unowned iceberg two", "--project", "iceberg-tools"],
      project,
      board,
    );
    await run(
      [
        "add",
        "my iceberg todo",
        "--project",
        "iceberg-tools",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );
    await run(
      [
        "add",
        "my iceberg review",
        "--project",
        "iceberg-tools",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );
    await run(["claim", "4", "--agent", "pi"], project, board);
    await run(["review", "4", "--agent", "pi"], project, board);
    await run(
      ["add", "iceberg parked", "--project", "iceberg-tools"],
      project,
      board,
    );
    await run(["move", "5", "someday"], project, board);
    await run(
      ["add", "other unowned", "--project", "other-project"],
      project,
      board,
    );
    await run(
      [
        "add",
        "my other todo",
        "--project",
        "other-project",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );
    await run(
      [
        "add",
        "other agent todo",
        "--project",
        "other-project",
        "--assignee",
        "other",
      ],
      project,
      board,
    );
    return { root, board, project };
  }

  it("stays the claim view and counts what it hides", async () => {
    const { board, project } = await seedMineBoard();
    const io = await run(["mine", "--agent", "pi"], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("claimed by pi (3):");
    expect(text).not.toContain("your open cards");
    expect(text).toContain("my iceberg todo");
    expect(text).toContain("my iceberg review");
    expect(text).toContain("my other todo");
    expect(text).not.toContain("unowned iceberg one");
    expect(text).not.toContain("unowned iceberg two");
    expect(text).not.toContain("iceberg parked");
    expect(text).not.toContain("other unowned");
    expect(text).not.toContain("other agent todo");
    expect(text).toContain(
      "hidden: 5 cards not shown (2 unowned open cards in iceberg-tools, 1 unowned open card elsewhere, 1 open card assigned to others, 1 someday card in iceberg-tools) — next: ukb board --project iceberg-tools — every state; ukb board — every card",
    );
  });

  it("names claimed cards elsewhere when a project filter is explicit", async () => {
    const { board, project } = await seedMineBoard();
    const io = await run(
      ["mine", "--agent", "pi", "--project", "iceberg-tools"],
      project,
      board,
    );
    const text = io.out.join("\n");
    expect(text).toContain("claimed by pi (2):");
    expect(text).toContain("my iceberg todo");
    expect(text).toContain("my iceberg review");
    expect(text).not.toContain("my other todo");
    expect(text).toContain(
      "hidden: 6 cards not shown (2 unowned open cards in iceberg-tools, 1 unowned open card elsewhere, 1 open card assigned to you elsewhere, 1 open card assigned to others, 1 someday card in iceberg-tools) — next: ukb board --project iceberg-tools — every state; ukb board — every card",
    );
  });

  it("applies the rename alias to an explicit kb mine project filter", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "using-kanban");
    initGit(project);
    await run(
      [
        "add",
        "renamed claimed task",
        "--project",
        "kanbanplus",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );

    const io = await run(
      ["mine", "--agent", "pi", "--project", "using-kanban"],
      project,
      board,
    );
    const text = io.out.join("\n");
    expect(text).toContain("claimed by pi (1):");
    expect(text).toContain("renamed claimed task");
    expect(text).toContain("ukb board --project kanbanplus");
  });

  it("still prints the hidden count when nothing is claimed", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "empty-mine");
    initGit(project);
    await run(
      ["add", "nobody claimed this", "--project", "empty-mine"],
      project,
      board,
    );

    const io = await run(["mine", "--agent", "pi"], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("no open cards assigned to pi.");
    expect(text).toContain(
      "hidden: 1 card not shown (1 unowned open card in empty-mine) — next: ukb board --project empty-mine — every state",
    );
  });
});

describe("kb help", () => {
  it("describes the project default view and the claim view separately", async () => {
    const root = tempDir();
    const io = await run(["help"], root, join(root, "board"));
    const text = io.out.join("\n");
    expect(text).not.toContain("your open cards");
    expect(text).toContain("current project's open cards");
    expect(text).toContain("kb mine");
    expect(text).toContain("claim view");
  });
});
