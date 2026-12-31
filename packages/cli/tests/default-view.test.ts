import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Card } from "@wayblink/kanbanplus-core";
import { parseArgv } from "../src/argv.js";
import { runCommand, type Io } from "../src/commands.js";
import { GENERIC_DOCS_SNIPPET } from "../src/init.js";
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

/**
 * A bare `kb`: no `--dir` and no `UKB_DIR`, so `resolveDir` falls back to the
 * home directory. Patch process.env.HOME only around the command because
 * `resolveDir` reads `os.homedir()` rather than the injected `io.home`.
 */
async function runBare(
  argv: string[],
  cwd: string,
  home: string,
): Promise<Io & { out: string[] }> {
  const io = makeIo(cwd, home, {}, home);
  delete io.env.UKB_DIR;
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const code = await runCommand(argv, io);
    expect(code).toBe(0);
    return io;
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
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
      "hidden: 3 cards not shown (2 open cards in other projects or untagged, 1 someday card in iceberg-tools; counted: todo/doing/review everywhere, someday in iceberg-tools only; done and other projects' someday not counted) — next: ukb list — project counts; ukb board --project iceberg-tools — every state, including someday",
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
      "hidden: 1 card not shown (1 open card in other projects or untagged; counted: todo/doing/review everywhere, someday in brand-new only; done and other projects' someday not counted) — next: ukb list — project counts; ukb board --project brand-new — every state, including someday",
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
      mergedInto: null,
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

  it("carries explicit --dir and --server into project-open hints", () => {
    const output = formatProjectOpen({
      project: "web",
      allCards: [],
      hints: { dir: "/tmp/board with space", server: "https://board.example" },
    });
    const prefix =
      "--dir '/tmp/board with space' --server https://board.example";
    expect(output).toContain(
      `ukb ${prefix} board --project web — every state, including someday`,
    );
    expect(output).toContain(`ukb ${prefix} list`);
    expect(output).toContain(
      `ukb ${prefix} add "<title>" --project web — or ukb ${prefix} list to pick another project`,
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

  it("does not infer kanbanplus from the generic kb init template", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const plain = join(root, "plain");
    write(join(plain, "AGENTS.md"), GENERIC_DOCS_SNIPPET);
    await run(
      ["add", "renamed project task", "--project", "kanbanplus"],
      plain,
      board,
    );

    const io = await run([], plain, board);
    const text = io.out.join("\n");
    expect(text).toContain(`no project inferred from ${plain}`);
    expect(text).toContain("projects (1):");
    expect(text).toContain("kanbanplus");
    expect(text).not.toContain("project kanbanplus — open cards");
  });

  it("handles a project directory named like an Object.prototype property", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "constructor");
    mkdirSync(join(project, ".ukb"), { recursive: true });
    await run(
      ["add", "other project task", "--project", "other-project"],
      project,
      board,
    );

    const io = await run([], project, board);
    const text = io.out.join("\n");
    expect(text).toContain(
      "no open cards in constructor (todo, doing, review).",
    );
    expect(text).not.toContain("other project task");
  });

  it("uses --flag=value for project names that start with a dash", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "-scratch");
    mkdirSync(join(project, ".ukb"), { recursive: true });
    await run(
      ["add", "other project task", "--project", "other"],
      project,
      board,
    );

    const io = await run([], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("no open cards in -scratch (todo, doing, review).");
    expect(text).toContain(
      "ukb board --project=-scratch — every state, including someday",
    );
    expect(text).not.toContain("ukb board --project -scratch");
    expect(parseArgv(["--project=-scratch"]).flags.project).toBe("-scratch");

    const boardIo = await run(["board", "--project=-scratch"], project, board);
    expect(boardIo.out.join("\n")).toContain("todo (0):");
  });

  it("carries an explicit --dir into hint commands without echoing credentials", async () => {
    const root = tempDir();
    const board = join(root, "board with space");
    const project = join(root, "iceberg-tools");
    initGit(project);
    await run(
      [
        "add",
        "assigned task",
        "--project",
        "iceberg-tools",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );
    await run(["claim", "1", "--agent", "pi"], project, board);

    const io = makeIo(project, board);
    const code = await runCommand(
      [
        "--dir",
        board,
        "--token",
        "super-secret-token",
        "mine",
        "--agent",
        "pi",
      ],
      io,
    );
    expect(code).toBe(0);
    const text = io.out.join("\n");
    const quotedBoard = `'${board}'`;
    expect(text).toContain(
      `ukb --dir ${quotedBoard} board --project iceberg-tools — every state`,
    );
    expect(text).not.toContain("super-secret-token");
  });

  it("keeps an explicit --storage in hint commands", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "iceberg-tools");
    initGit(project);
    await run(
      [
        "add",
        "jsonl task",
        "--storage",
        "jsonl",
        "--project",
        "iceberg-tools",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );
    await run(
      ["claim", "1", "--storage", "jsonl", "--agent", "pi"],
      project,
      board,
    );

    const jsonl = makeIo(project, board);
    expect(
      await runCommand(["--storage", "jsonl", "mine", "--agent", "pi"], jsonl),
    ).toBe(0);
    const jsonlText = jsonl.out.join("\n");
    expect(jsonlText).toContain(
      "ukb --storage jsonl board --project iceberg-tools — every state",
    );
    expect(jsonlText).toContain("ukb --storage jsonl review <id>");

    const memory = makeIo(project, board);
    expect(
      await runCommand(
        ["--storage", "memory", "--project", "memory-app"],
        memory,
      ),
    ).toBe(0);
    const memoryText = memory.out.join("\n");
    expect(memoryText).toContain(
      "ukb --storage memory board --project memory-app — every state, including someday",
    );
    expect(memoryText).toContain("ukb --storage memory list");
  });

  it("never echoes an explicit --pg-url and does not hint commands for another board", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "iceberg-tools");
    initGit(project);
    await run(
      ["add", "unowned secret-board task", "--project", "iceberg-tools"],
      project,
      board,
    );
    const secret = "postgres://tester:super-secret@db.example/kanban";

    const io = makeIo(project, board);
    expect(await runCommand(["--pg-url", secret], io)).toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain("project iceberg-tools — open cards (1):");
    expect(text).toContain("unowned secret-board task");
    expect(text).toContain("current connection options");
    expect(text).not.toContain("super-secret");
    expect(text).not.toContain("--pg-url");
    expect(text).not.toContain("postgres://");
    expect(text).not.toContain("ukb ");

    const list = makeIo(project, board);
    expect(await runCommand(["--pg-url", secret, "list"], list)).toBe(0);
    const listText = list.out.join("\n");
    expect(listText).toContain("iceberg-tools");
    expect(listText).toContain("current connection options");
    expect(listText).not.toContain("super-secret");
    expect(listText).not.toContain("ukb ");
  });

  it("finds unowned cards in git repos and worktrees under home when the board dir is home", async () => {
    const root = tempDir();
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    // A dotfiles repository at home, and the shared store at ~/.ukb.
    initGit(home);
    const repo = join(home, "repos", "my-app");
    initGit(repo);
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=tester",
        "-c",
        "user.email=tester@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ],
      { stdio: "ignore" },
    );
    const worktree = join(home, "repos", "my-app-wt", "card-1");
    execFileSync(
      "git",
      ["-C", repo, "worktree", "add", "-q", "-b", "card/1", worktree],
      { stdio: "ignore" },
    );
    const scratch = join(home, "repos", "scratch");
    mkdirSync(scratch, { recursive: true });

    await run(["add", "unowned under home", "--project", "my-app"], repo, home);
    write(join(home, ".ukb", "AGENTS.md"), "## Kanban — store-leak\n");

    for (const cwd of [repo, join(repo, "src"), worktree]) {
      const io = await runBare([], cwd, home);
      const text = io.out.join("\n");
      expect(text).toContain("project my-app — open cards (1):");
      expect(text).toContain("unowned under home");
      expect(text).toContain("ukb board --project my-app");
      expect(text).not.toContain("project card-1");
    }

    const atHome = await runBare([], home, home);
    expect(atHome.out.join("\n")).toContain(`no project inferred from ${home}`);
    expect(atHome.out.join("\n")).not.toContain("project home");

    const fromScratch = await runBare([], scratch, home);
    expect(fromScratch.out.join("\n")).toContain(
      `no project inferred from ${scratch}`,
    );

    const inStore = await runBare([], join(home, ".ukb"), home);
    const inStoreText = inStore.out.join("\n");
    expect(inStoreText).toContain("no project inferred from");
    expect(inStoreText).not.toContain("project store-leak");
  });

  it("does not fetch cards before deciding there is no project in remote mode", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ cards: [] }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const io = makeIo(plain, board, {
        UKB_SERVER: `http://127.0.0.1:${port}`,
        UKB_TOKEN: "test-token",
      });
      const code = await runCommand([], io);
      expect(code).toBe(0);
      expect(io.out.join("\n")).toContain(`no project inferred from ${plain}`);
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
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
    await run(
      [
        "add",
        "my other doing",
        "--project",
        "other-project",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );
    await run(["claim", "9", "--agent", "pi"], project, board);
    return { root, board, project };
  }

  it("stays the claim view and counts what it hides", async () => {
    const { board, project } = await seedMineBoard();
    const io = await run(["mine", "--agent", "pi"], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("claimed by pi (2):");
    expect(text).not.toContain("your open cards");
    expect(text).toContain("my iceberg review");
    expect(text).toContain("my other doing");
    expect(text).not.toContain("my iceberg todo");
    expect(text).not.toContain("my other todo");
    expect(text).not.toContain("unowned iceberg one");
    expect(text).not.toContain("unowned iceberg two");
    expect(text).not.toContain("iceberg parked");
    expect(text).not.toContain("other unowned");
    expect(text).not.toContain("other agent todo");
    expect(text).toContain(
      "hidden: 7 cards not shown (2 unowned open cards in iceberg-tools, 1 unowned open card elsewhere, 1 todo card assigned to you in iceberg-tools, 1 todo card assigned to you elsewhere, 1 open card assigned to others, 1 someday card in iceberg-tools; counted: todo/doing/review everywhere, someday in iceberg-tools only; done and other projects' someday not counted) — next: ukb board --project iceberg-tools — every state; ukb board — every card",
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
    expect(text).toContain("claimed by pi (1):");
    expect(text).toContain("my iceberg review");
    expect(text).not.toContain("my iceberg todo");
    expect(text).not.toContain("my other todo");
    expect(text).not.toContain("my other doing");
    expect(text).toContain(
      "hidden: 8 cards not shown (2 unowned open cards in iceberg-tools, 1 unowned open card elsewhere, 1 todo card assigned to you in iceberg-tools, 1 todo card assigned to you elsewhere, 1 open card assigned to you elsewhere, 1 open card assigned to others, 1 someday card in iceberg-tools; counted: todo/doing/review everywhere, someday in iceberg-tools only; done and other projects' someday not counted) — next: ukb board --project iceberg-tools — every state; ukb board — every card",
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
    await run(["claim", "1", "--agent", "pi"], project, board);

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
    expect(text).toContain("no cards in doing/review assigned to pi.");
    expect(text).toContain(
      "hidden: 1 card not shown (1 unowned open card in empty-mine; counted: todo/doing/review everywhere, someday in empty-mine only; done and other projects' someday not counted) — next: ukb board --project empty-mine — every state",
    );
  });

  it("keeps a todo card assigned to you out of the claim view", async () => {
    const root = tempDir();
    const board = join(root, "board");
    const project = join(root, "inbox");
    initGit(project);
    await run(
      [
        "add",
        "assigned but not claimed",
        "--project",
        "inbox",
        "--assignee",
        "pi",
      ],
      project,
      board,
    );

    const io = await run(["mine", "--agent", "pi"], project, board);
    const text = io.out.join("\n");
    expect(text).toContain("no cards in doing/review assigned to pi.");
    expect(text).not.toContain("assigned but not claimed");
    expect(text).toContain(
      "hidden: 1 card not shown (1 todo card assigned to you in inbox; counted: todo/doing/review everywhere, someday in inbox only; done and other projects' someday not counted) — next: ukb board --project inbox — every state",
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
    expect(text).toContain("doing/review cards assigned to you");
    expect(text).toContain("assigned todo");
    expect(text).toContain("are not listed");
  });
});
