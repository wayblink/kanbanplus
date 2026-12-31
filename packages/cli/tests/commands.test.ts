import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { Card } from "@wayblink/kanbanplus-core";
import { startServer } from "@wayblink/kanbanplus-server";
import { runCommand, type Io } from "../src/commands.js";
import { resolveActor } from "../src/identity.js";
import { UsageError } from "../src/argv.js";
import {
  readRuntimeAgentsSnapshot,
  runtimeSnapshotPath,
  type RuntimeAgentSnapshot,
} from "@wayblink/kanbanplus-telemetry";
import {
  formatBoard,
  formatCard,
  formatMine,
  formatProjects,
} from "../src/render.js";

const tempDirs: string[] = [];

/** The package `ukb init --for pi` points at, resolved from this file. */
function resolveLocalPackageForTest(): string {
  const url = new URL(import.meta.url);
  let dir = dirname(fileURLToPath(url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, "packages", "pi", "package.json");
    if (existsSync(candidate)) return dirname(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("packages/pi not found");
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ukb-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A sandboxed Io. `UKB_DIR` points at `dir` because the store is centralised
 * under the home directory by default — the working directory is deliberately
 * not consulted, so tests must say where the board is.
 */
function makeIo(
  dir: string,
  env: NodeJS.ProcessEnv = {},
): Io & { out: string[] } {
  const out: string[] = [];
  return {
    cwd: dir,
    // UKB_MACHINE_NAME pins the owner fallback, so no test depends on the
    // hostname of the machine it happens to run on.
    env: { USER: "tester", UKB_MACHINE_NAME: "tester", UKB_DIR: dir, ...env },
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
    out,
  };
}

async function run(
  argv: string[],
  dir: string,
  env: NodeJS.ProcessEnv = {},
): Promise<Io & { out: string[] }> {
  const io = makeIo(dir, env);
  const code = await runCommand(argv, io);
  expect(code).toBe(0);
  return io;
}

/**
 * A real board server behind a proxy whose `/api/insights` fails on demand.
 * Everything else, including `/api/board` and its auth, is served unchanged.
 */
async function startBoardWithFailingInsights(
  dir: string,
  failure: 404 | 503 | "hang",
): Promise<{ port: number; close: () => Promise<void> }> {
  const upstream = await startServer({
    dir,
    token: "remote-pulse-token",
    runtimeHistoryIntervalMs: 3_600_000,
  });
  const hanging = new Set<ServerResponse>();
  const proxy = createServer((req, res) => {
    if ((req.url ?? "").startsWith("/api/insights")) {
      if (failure === "hang") {
        hanging.add(res);
        res.once("close", () => hanging.delete(res));
        return;
      }
      res.writeHead(failure, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `insights unavailable (${failure})` }));
      return;
    }
    upstream.handler(req, res);
  });
  await new Promise<void>((resolve) =>
    proxy.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = proxy.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    close: async () => {
      for (const res of hanging) res.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await upstream.close();
    },
  };
}

describe("priority", () => {
  it("sets it at creation and changes it by edit", async () => {
    const dir = tempDir();
    const added = await run(["add", "dial me", "--priority", "low"], dir);
    expect(added.out.join("\n")).toContain("#1 [todo] dial me low");

    const edited = await run(["edit", "1", "--priority", "high"], dir);
    expect(edited.out.join("\n")).toContain("#1 [todo] dial me high");

    const reset = await run(["edit", "1", "--priority", "normal"], dir);
    // normal prints nothing, so the line goes quiet again
    expect(reset.out.join("\n")).not.toContain("high");
    expect(reset.out.join("\n")).not.toContain("low");
  });

  it("names the accepted values when given a bad one", async () => {
    const dir = tempDir();
    await expect(
      runCommand(["add", "x", "--priority", "urgent"], makeIo(dir)),
    ).rejects.toThrow(/--priority expects high \| normal \| low/);
  });

  it("points `--priority pending` at the someday column", async () => {
    const dir = tempDir();
    await expect(
      runCommand(["add", "x", "--priority", "pending"], makeIo(dir)),
    ).rejects.toThrow(/shelving is now a column.*ukb move <id> someday/s);
  });

  it("orders a column high → normal → low", async () => {
    const dir = tempDir();
    await run(["add", "minor", "--priority", "low"], dir);
    await run(["add", "plain"], dir);
    await run(["add", "urgent", "--priority", "high"], dir);

    const board = await run(["board"], dir);
    const titles = board.out
      .join("\n")
      .split("\n")
      .filter((line) => line.includes("[todo]"))
      .map((line) => line.replace(/^\s*#\d+ \[todo\] /, "").split(" ")[0]);
    expect(titles).toEqual(["urgent", "plain", "minor"]);
  });

  it("puts the highest-priority todo card in the call to act", async () => {
    const board = tempDir();
    const project = join(board, "proj");
    mkdirSync(join(project, ".ukb"), { recursive: true });
    await run(
      [
        "add",
        "background",
        "--priority",
        "low",
        "--assignee",
        "tester",
        "--project",
        "proj",
      ],
      board,
    );
    await run(
      [
        "add",
        "the real one",
        "--priority",
        "high",
        "--assignee",
        "tester",
        "--project",
        "proj",
      ],
      board,
    );

    const view = makeIo(project, { UKB_DIR: board });
    expect(await runCommand([], view)).toBe(0);
    expect(view.out.join("\n")).toContain("ukb claim 2");
  });
});

describe("the someday shelf", () => {
  it("parks a card by move, clearing its owner", async () => {
    const dir = tempDir();
    await run(
      ["add", "parked", "--assignee", "tester", "--reviewer", "reviewer"],
      dir,
    );

    const moved = await run(["move", "1", "someday"], dir);
    expect(moved.out.join("\n")).toContain("moved to someday");
    expect(moved.out.join("\n")).toContain("#1 [someday] parked");

    const shown = await run(["show", "1"], dir);
    expect(shown.out.join("\n")).toContain("assignee: —");
    expect(shown.out.join("\n")).toContain("reviewer: —");
  });

  it("keeps a parked card out of `mine`", async () => {
    const dir = tempDir();
    await run(["add", "parked", "--assignee", "tester"], dir);
    await run(["move", "1", "someday"], dir);

    const mine = await run(["mine", "--agent", "tester"], dir);
    expect(mine.out.join("\n")).toContain(
      "no cards in doing/review assigned to tester.",
    );
  });

  it("refuses a column it does not know", async () => {
    const dir = tempDir();
    await run(["add", "x"], dir);
    await expect(
      runCommand(["move", "1", "backlog"], makeIo(dir)),
    ).rejects.toThrow(/someday\|todo\|doing\|review\|done/);
  });
});

describe("umbrella cards", () => {
  async function epic(dir: string): Promise<void> {
    await run(["add", "epic"], dir);
    await run(["add", "part one"], dir);
    await run(["add", "part two"], dir);
    await run(["parent", "2", "--of", "1"], dir);
    await run(["parent", "3", "--of", "1"], dir);
  }

  it("links children and shows the hierarchy on both cards", async () => {
    const dir = tempDir();
    await epic(dir);
    await run(["done", "2"], dir);

    const parent = await run(["show", "1"], dir);
    const text = parent.out.join("\n");
    expect(text).toContain("children: 1/2 (1 todo · 1 done)");
    expect(text).toContain("#2 [done] part one");
    expect(text).toContain("#3 [todo] part two");

    const child = await run(["show", "3"], dir);
    expect(child.out.join("\n")).toContain("parent: #1 epic");
  });

  it("marks the board with ⤷ and ▸ progress", async () => {
    const dir = tempDir();
    await epic(dir);
    await run(["done", "2"], dir);

    const board = await run(["board"], dir);
    const text = board.out.join("\n");
    expect(text).toContain("#1 [todo] epic ▸1/2");
    expect(text).toContain("#2 [done] part one ⤷#1");
  });

  it("will not let a part start before its umbrella does", async () => {
    const dir = tempDir();
    await epic(dir);

    // #1 is still todo, so its parts cannot be in play.
    await expect(runCommand(["claim", "2"], makeIo(dir))).rejects.toThrow(
      /a part of #1 \(todo\).*move #1 to doing first/,
    );

    await run(["claim", "1"], dir);
    const claimed = await run(["claim", "2"], dir);
    expect(claimed.out.join("\n")).toContain("#2 [doing] part one");
  });

  it("will not finish an umbrella before its parts", async () => {
    const dir = tempDir();
    await epic(dir);
    await run(["claim", "1"], dir);

    await expect(runCommand(["done", "1"], makeIo(dir))).rejects.toThrow(
      /umbrella with 2 unfinished children/,
    );
    await expect(runCommand(["review", "1"], makeIo(dir))).rejects.toThrow(
      /umbrella with 2 unfinished children/,
    );

    await run(["done", "2"], dir);
    await run(["done", "3"], dir);
    const closed = await run(["done", "1"], dir);
    expect(closed.out.join("\n")).toContain("#1 [done] epic");
  });

  it("nests a part under a part", async () => {
    const dir = tempDir();
    await epic(dir);

    // #2 is a part of #1 and a goal of its own: the plan gets a level deeper
    const out = await run(["parent", "3", "--of", "2"], dir);
    expect(out.out.join("\n")).toContain("child of #2");
    const nested = await run(["show", "3"], dir);
    expect(nested.out.join("\n")).toContain("parent: #2");
    const middle = await run(["show", "2"], dir);
    expect(middle.out.join("\n")).toContain("children: 0/1");
  });

  it("refuses a cycle", async () => {
    const dir = tempDir();
    await epic(dir);
    await run(["parent", "3", "--of", "2"], dir);

    // #1 > #2 > #3, so #2 cannot go under #3
    await expect(
      runCommand(["parent", "2", "--of", "3"], makeIo(dir)),
    ).rejects.toThrow(/already inside it/);
  });

  it("unparents back to a top-level card", async () => {
    const dir = tempDir();
    await epic(dir);

    const out = await run(["unparent", "2"], dir);
    expect(out.out.join("\n")).toContain("now top-level");
    const shown = await run(["show", "2"], dir);
    expect(shown.out.join("\n")).toContain("parent: —");
    const parent = await run(["show", "1"], dir);
    expect(parent.out.join("\n")).toContain("children: 0/1");
  });
});

describe("batch card verbs", () => {
  /** A board with three todo cards, all in one project. */
  async function threeCards(dir: string): Promise<void> {
    for (const title of ["one", "two", "three"]) {
      await run(["add", title], dir);
    }
  }

  it("retires several cards in one command, one line each", async () => {
    const dir = tempDir();
    await threeCards(dir);

    const io = makeIo(dir);
    expect(await runCommand(["done", "1", "2", "3"], io)).toBe(0);
    expect(io.out).toEqual([
      "done #1 [done] one · todo → done",
      "done #2 [done] two · todo → done",
      "done #3 [done] three · todo → done",
    ]);
  });

  it("still takes a single id, unchanged", async () => {
    const dir = tempDir();
    await threeCards(dir);

    const io = makeIo(dir);
    expect(await runCommand(["done", "2"], io)).toBe(0);
    expect(io.out).toEqual(["done #2 [done] two · todo → done"]);
  });

  it("batches review and reopen too, and delete", async () => {
    const dir = tempDir();
    await threeCards(dir);

    const io = makeIo(dir);
    expect(
      await runCommand(
        ["claim", "1", "--agent", "pi", "--agent-type", "agent"],
        io,
      ),
    ).toBe(0);
    io.out.length = 0;
    expect(await runCommand(["review", "1"], io)).toBe(0);
    expect(io.out).toEqual([
      "moved to review #1 [review] one @pi · doing → review queue",
    ]);
    io.out.length = 0;
    expect(await runCommand(["reopen", "1", "2", "3"], io)).toBe(0);
    expect(io.out).toHaveLength(3);

    io.out.length = 0;
    expect(await runCommand(["delete", "1", "2", "3"], io)).toBe(0);
    expect(io.out).toEqual(["deleted #1", "deleted #2", "deleted #3"]);
  });

  it("stops at the first card the board refuses, after applying the rest", async () => {
    const dir = tempDir();
    await threeCards(dir);

    const io = makeIo(dir);
    // #1 is applied and printed; #999 stops the run, so #3 is never touched.
    await expect(
      runCommand(["done", "1", "999", "3"], io),
    ).rejects.toMatchObject({ code: "card_not_found" });
    expect(io.out).toEqual(["done #1 [done] one · todo → done"]);

    const board = await run(["board"], dir);
    expect(board.out.join("\n")).toContain("#3 [todo] three");
    expect(board.out.join("\n")).toContain("#1 [done] one");
  });

  it("rejects a non-numeric id instead of skipping it", async () => {
    const dir = tempDir();
    await threeCards(dir);

    const io = makeIo(dir);
    // Silently dropping `abc` would leave the caller believing three cards
    // were retired when two were.
    await expect(runCommand(["done", "1", "abc", "3"], io)).rejects.toThrow(
      /positive card ids/,
    );
    expect(io.out).toEqual([]);
  });

  it("refuses a batch claim, and says why", async () => {
    const dir = tempDir();
    await threeCards(dir);

    const io = makeIo(dir);
    // The board allows exactly one card in `doing`, so this is a
    // contradiction rather than a convenience.
    await expect(runCommand(["claim", "1", "2"], io)).rejects.toThrow(
      /exactly one card in doing/,
    );
    const board = await run(["board"], dir);
    expect(board.out.join("\n")).toContain("#1 [todo] one");
  });

  it("requires at least one id", async () => {
    const dir = tempDir();
    await threeCards(dir);
    await expect(runCommand(["done"], makeIo(dir))).rejects.toThrow(
      /at least one card id/,
    );
  });
});

describe("board commands", () => {
  it("adds, lists, and transitions cards", async () => {
    const dir = tempDir();

    await run(
      ["add", "write", "docs", "--body", "AC: green", "--assignee", "codex"],
      dir,
    );
    const io = await run(["board"], dir);
    expect(io.out.join("\n")).toContain("write docs");

    const claimed = await run(
      ["claim", "1", "--agent", "claude-code", "--agent-type", "agent"],
      dir,
    );
    expect(claimed.out.join("\n")).toContain("claimed #1");
    expect(claimed.out.join("\n")).toContain("[doing]");

    const mine = await run(["mine", "--agent", "claude-code"], dir);
    expect(mine.out.join("\n")).toContain("write docs");
    // the claim view must end in an instruction, not a status report
    expect(mine.out.join("\n")).toContain("next: finish what is in progress");

    const shown = await run(["show", "1"], dir);
    expect(shown.out.join("\n")).toContain("AC: green");
    expect(shown.out.join("\n")).toContain("history:");

    const done = await run(["done", "1", "--agent", "jyxc"], dir);
    expect(done.out.join("\n")).toContain("done #1");
  });

  it("reports a claim conflict as a domain error", async () => {
    const dir = tempDir();
    await run(["add", "contested"], dir);
    await run(
      ["claim", "1", "--agent", "claude-code", "--agent-type", "agent"],
      dir,
    );

    const io = makeIo(dir);
    await expect(
      runCommand(
        ["claim", "1", "--agent", "codex", "--agent-type", "agent"],
        io,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
  });

  it("errors on unknown cards and bad usage", async () => {
    const dir = tempDir();
    const io = makeIo(dir);
    // `show` is read-only, so the board has to exist before a missing *card* is
    // the thing that can be reported
    await runCommand(["add", "something"], io);

    await expect(runCommand(["show", "999"], io)).rejects.toMatchObject({
      code: "card_not_found",
    });
    await expect(runCommand(["add"], io)).rejects.toThrowError(UsageError);
    await expect(runCommand(["claim"], io)).rejects.toThrowError(
      /needs a card id/,
    );
    await expect(
      runCommand(["move", "1", "sideways"], io),
    ).rejects.toThrowError(/needs a column/);
    await expect(runCommand(["nonsense"], io)).rejects.toThrowError(
      /unknown command/,
    );
  });

  it("blocks and unblocks", async () => {
    const dir = tempDir();
    await run(["add", "first"], dir);
    await run(["add", "second"], dir);

    const blocked = await run(["block", "2", "--by", "1"], dir);
    expect(blocked.out.join("\n")).toContain("blocked on #1");

    const board = await run(["board"], dir);
    expect(board.out.join("\n")).toContain("blocked-by:1");

    const unblocked = await run(["unblock", "2", "--by", "1"], dir);
    expect(unblocked.out.join("\n")).toContain("unblocked from #1");
  });

  it("honours UKB_DIR and prints help without touching the board", async () => {
    const dir = tempDir();
    const io = makeIo("/nonexistent-cwd", { UKB_DIR: dir });
    // seed the board from a different cwd so the read below has something to read
    await runCommand(["add", "seeded"], makeIo(dir));

    const code = await runCommand(["board"], io);
    expect(code).toBe(0);
    expect(io.out.join("\n")).toContain("todo (1)");

    const help = await run(["help"], dir);
    expect(help.out.join("\n")).toContain("kb — KanbanPlus command line");
    expect(help.out.join("\n")).toContain('"agentId":"main"');
    expect(help.out.join("\n")).toContain('"parentId":null');
  });

  it("documents the Pi panel in its own gui section", async () => {
    // A panel you cannot discover is a panel you never use, and `kb help` is
    // the one reference surface an operator already knows to look at.
    const help = await run(["help"], tempDir());
    const text = help.out.join("\n");
    const section = text.slice(text.indexOf("gui (the Pi panel"));

    expect(section).toContain("/kb gui [show]");
    expect(section).toContain("/kb gui more | less");
    expect(section).toContain("/kb gui hide");
    expect(section).toContain("/kb gui collapse | expand");
    expect(section).toContain("/kb gui help");
    expect(section).toContain("scope: current-project | mine | all");
    expect(section).toContain("group: state | project | owner | none");
    // The retired spelling is deliberately absent: a deprecation belongs in the
    // runtime warning you get for using it, not in the help everyone reads.
    expect(section).not.toContain("ukb overlay");
  });

  it("documents the single auth switch in the setup help", async () => {
    const help = await run(["help"], tempDir());
    const text = help.out.join("\n");
    const setup = text.slice(text.indexOf("setup:"), text.indexOf("priority:"));
    expect(setup).toContain("--auth on|off");
    expect(setup).toContain("UKB_AUTH");
    expect(setup).toContain("--open-access");
  });

  it("adds a rolling 24h pulse to board JSON only when requested", async () => {
    const dir = tempDir();
    await run(["add", "ship it", "--project", "demo"], dir);
    await run(
      [
        "claim",
        "1",
        "--agent",
        "dev-1",
        "--agent-type",
        "agent",
        "--model",
        "step-sys-anthropic/deepseek-v4.1-flash-working",
      ],
      dir,
    );
    const plain = await run(["board", "--json", "--brief"], dir);
    expect(JSON.parse(plain.out.join("\n")).last24h).toBeUndefined();
    const pulse = await run(
      ["board", "--json", "--brief", "--pulse", "--tz", "Asia/Shanghai"],
      dir,
    );
    const payload = JSON.parse(pulse.out.join("\n"));
    expect(payload.last24h).toMatchObject({ created: 1, done: 0, net: -1 });
    expect(payload.last24h.hourly).toHaveLength(24);
    expect(payload.live).toMatchObject({ doing: 1, activeAgents: 1 });
    expect(payload.live.models).toEqual([
      { family: "deepseek", label: "DeepSeek", agents: 1, cards: 1 },
    ]);
    expect(payload.last24h.transitionsList).toHaveLength(1);
    expect(payload.last24h.transitionsList[0]).toMatchObject({
      cardId: 1,
      action: "claim",
      model: "step-sys-anthropic/deepseek-v4.1-flash-working",
    });
  });

  it("carries sampled running-agent counts in board JSON pulse output", async () => {
    const dir = tempDir();
    await run(["add", "ship it", "--project", "demo"], dir);
    const now = Date.now();
    mkdirSync(join(dir, ".ukb"), { recursive: true });
    writeFileSync(
      join(dir, ".ukb", "runtime-history.jsonl"),
      [
        {
          schemaVersion: 1,
          ts: new Date(now - 60_000).toISOString(),
          running: { demo: 2 },
        },
        {
          schemaVersion: 1,
          ts: new Date(now - 30_000).toISOString(),
          running: { demo: 3 },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    const pulse = await run(
      [
        "board",
        "--json",
        "--brief",
        "--pulse",
        "--project",
        "demo",
        "--tz",
        "UTC",
      ],
      dir,
    );
    const payload = JSON.parse(pulse.out.join("\n"));
    expect(payload.runtimeSeries.intervalMs).toBe(30_000);
    expect(
      payload.runtimeSeries.segments
        .flat()
        .map((point: { running: number }) => point.running),
    ).toEqual([2, 3]);
  });

  it("accepts generic heartbeats and merges multiple writers into pulse output", async () => {
    const dir = tempDir();
    await run(["add", "demo"], dir);
    await run(
      [
        "heartbeat",
        "--writer-id",
        "codex-session",
        "--source",
        "codex",
        "--agent-id",
        "codex-agent",
        "--model",
        "openai/gpt-5",
        "--cwd",
        join(dir, "demo"),
        "--kind",
        "main",
        "--status",
        "running",
      ],
      dir,
    );
    await run(
      [
        "heartbeat",
        "--writer-id",
        "claude-session",
        "--source",
        "claude-code",
        "--agent-id",
        "claude-agent",
        "--model",
        "anthropic/claude",
        "--kind",
        "subagent",
        "--status",
        "idle",
      ],
      dir,
    );

    const pulse = await run(["board", "--json", "--brief", "--pulse"], dir);
    const payload = JSON.parse(pulse.out.join("\n"));
    expect(payload.live).toMatchObject({
      activeAgents: 1,
      runningAgents: 1,
      idleAgents: 1,
      mainAgents: 1,
      subagents: 0,
      source: "runtime",
    });
    expect(payload.live.models).toEqual([
      { family: "gpt", label: "GPT", agents: 1, cards: 0 },
    ]);
  });

  it("passes explicit pulse bounds through board JSON", async () => {
    const dir = tempDir();
    await run(["add", "range demo"], dir);
    const from = "2026-01-01T00:00:00.000Z";
    const to = "2026-01-02T00:00:00.000Z";
    const result = await run(
      [
        "board",
        "--json",
        "--brief",
        "--pulse",
        "--pulse-from",
        from,
        "--pulse-to",
        to,
      ],
      dir,
    );
    expect(JSON.parse(result.out.join("\n")).last24h).toMatchObject({
      from,
      to,
    });
  });

  it("reuses the remote insights endpoint for board --json --pulse", async () => {
    const dir = tempDir();
    await run(["add", "remote pulse", "--project", "demo"], dir);
    const base = Date.now() - 90 * 60_000;
    mkdirSync(join(dir, ".ukb"), { recursive: true });
    writeFileSync(
      join(dir, ".ukb", "runtime-history.jsonl"),
      [
        {
          schemaVersion: 1,
          ts: new Date(base).toISOString(),
          running: { demo: 2 },
        },
        {
          schemaVersion: 1,
          ts: new Date(base + 30_000).toISOString(),
          running: { demo: 3 },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    const server = await startServer({
      dir,
      token: "remote-pulse-token",
      runtimeHistoryIntervalMs: 3_600_000,
    });
    try {
      const pulse = await run(
        [
          "board",
          "--json",
          "--brief",
          "--pulse",
          "--project",
          "demo",
          "--tz",
          "UTC",
          "--pulse-from",
          new Date(base).toISOString(),
          "--pulse-to",
          new Date(base + 30_000).toISOString(),
          "--server",
          `http://127.0.0.1:${server.port}`,
          "--token",
          "remote-pulse-token",
        ],
        dir,
      );
      const payload = JSON.parse(pulse.out.join("\n"));
      expect(payload.runtimeSeries.intervalMs).toBe(30_000);
      expect(
        payload.runtimeSeries.segments
          .flat()
          .map((point: { running: number }) => point.running),
      ).toEqual([2, 3]);
      expect(payload.live).toMatchObject({ doing: 0 });
      expect(payload.last24h).toMatchObject({
        from: new Date(base).toISOString(),
        to: new Date(base + 30_000).toISOString(),
      });
    } finally {
      await server.close();
    }
  });

  it.each([404, 503] as const)(
    "keeps the card list when remote insights answers %i",
    async (status) => {
      const dir = tempDir();
      await run(["add", "remote pulse", "--project", "demo"], dir);
      const board = await startBoardWithFailingInsights(dir, status);
      try {
        const pulse = await run(
          [
            "board",
            "--json",
            "--brief",
            "--pulse",
            "--project",
            "demo",
            "--tz",
            "UTC",
            "--server",
            `http://127.0.0.1:${board.port}`,
            "--token",
            "remote-pulse-token",
          ],
          dir,
        );
        const payload = JSON.parse(pulse.out.join("\n"));
        expect(Object.keys(payload)).toEqual(
          expect.arrayContaining([
            "projects",
            "someday",
            "todo",
            "doing",
            "review",
            "done",
          ]),
        );
        expect(
          payload.todo.map((card: { title: string }) => card.title),
        ).toEqual(["remote pulse"]);
        expect(payload.live).toBeUndefined();
        expect(payload.last24h).toBeUndefined();
        expect(payload.runtimeSeries).toBeUndefined();
      } finally {
        await board.close();
      }
    },
  );

  it("gives up on a hanging remote insights endpoint without failing the board", async () => {
    const dir = tempDir();
    await run(["add", "remote pulse", "--project", "demo"], dir);
    const board = await startBoardWithFailingInsights(dir, "hang");
    try {
      const started = Date.now();
      const pulse = await run(
        [
          "board",
          "--json",
          "--brief",
          "--pulse",
          "--project",
          "demo",
          "--tz",
          "UTC",
          "--server",
          `http://127.0.0.1:${board.port}`,
          "--token",
          "remote-pulse-token",
        ],
        dir,
        { UKB_REMOTE_PULSE_TIMEOUT_MS: "100" },
      );
      // The injected budget is honoured rather than waiting for the 5s default.
      expect(Date.now() - started).toBeLessThan(2_000);
      const payload = JSON.parse(pulse.out.join("\n"));
      expect(payload.todo.map((card: { title: string }) => card.title)).toEqual(
        ["remote pulse"],
      );
      expect(payload.live).toBeUndefined();
      expect(payload.runtimeSeries).toBeUndefined();
    } finally {
      await board.close();
    }
  });

  it("clears one writer with a valid empty snapshot", async () => {
    const dir = tempDir();
    await run(
      [
        "heartbeat",
        "--writer-id",
        "session",
        "--source",
        "pi",
        "--agent-id",
        "main",
      ],
      dir,
    );
    await run(
      ["heartbeat", "--writer-id", "session", "--source", "pi", "--clear=true"],
      dir,
    );
    expect(readRuntimeAgentsSnapshot(dir)).toMatchObject({
      state: "empty",
      agents: [],
    });
    const raw = JSON.parse(
      readFileSync(runtimeSnapshotPath(dir, "session"), "utf8"),
    ) as RuntimeAgentSnapshot;
    expect(raw.agents).toEqual([]);
  });

  it("reports an empty --agent-id as a usage error", async () => {
    const dir = tempDir();
    await expect(
      runCommand(
        [
          "heartbeat",
          "--writer-id",
          "session",
          "--source",
          "pi",
          "--agent-id",
          "",
        ],
        makeIo(dir),
      ),
    ).rejects.toMatchObject({
      name: "UsageError",
      message: expect.stringMatching(/--agent-id.*non-empty/iu),
    });
  });

  it("writes multiple agents from one JSON batch atomically", async () => {
    const dir = tempDir();
    const now = new Date().toISOString();
    const agents = ["main", "worker"].map((agentId) => ({
      agentId,
      model: "openai/gpt-5",
      cwd: dir,
      kind: agentId === "main" ? "main" : "subagent",
      status: "running",
      updatedAt: now,
      ...(agentId === "worker" ? { parentId: "main" } : {}),
    }));
    await run(
      [
        "heartbeat",
        "--writer-id",
        "batch",
        "--source",
        "codex",
        "--agents-json",
        JSON.stringify(agents),
      ],
      dir,
    );
    const result = readRuntimeAgentsSnapshot(dir);
    expect(result.state).toBe("ok");
    expect(result.agents.map((entry) => entry.id)).toEqual(["main", "worker"]);
    expect(readdirSync(join(dir, ".ukb", "runtime-agents"))).toHaveLength(1);
  });

  it("rejects malformed, conflicting, and invalid heartbeat input", async () => {
    const dir = tempDir();
    const now = new Date().toISOString();
    const validAgent = {
      agentId: "main",
      model: null,
      cwd: dir,
      kind: "main",
      status: "running",
      updatedAt: now,
    };
    const invalidCommands = [
      ["heartbeat"],
      ["heartbeat", "--writer-id", "w", "--source", "pi"],
      [
        "heartbeat",
        "--writer-id",
        "w",
        "--source",
        "pi",
        "--agents-json",
        "{not json",
      ],
      [
        "heartbeat",
        "--writer-id",
        "w",
        "--source",
        "pi",
        "--agents-json",
        "{}",
      ],
      [
        "heartbeat",
        "--writer-id",
        "w",
        "--source",
        "pi",
        "--agents-json",
        JSON.stringify([{ ...validAgent, status: "paused" }]),
      ],
      [
        "heartbeat",
        "--writer-id",
        "w",
        "--source",
        "pi",
        "--agent-id",
        "main",
        "--agents-json",
        "[]",
      ],
      [
        "heartbeat",
        "--writer-id",
        "w",
        "--source",
        "pi",
        "--clear",
        "--agent-id",
        "main",
      ],
    ];
    for (const command of invalidCommands) {
      const result = await runCommand(command, makeIo(dir)).then(
        () => ({ rejected: false }),
        () => ({ rejected: true }),
      );
      expect(result.rejected, JSON.stringify(command)).toBe(true);
    }
    await expect(
      runCommand(
        [
          "heartbeat",
          "--writer-id",
          "w",
          "--source",
          "pi",
          "--clear",
          "--server",
          "https://remote.example",
        ],
        makeIo(dir),
      ),
    ).rejects.toThrow(/runs on the machine that owns the store/u);
  });

  it("reports the agent index and field for invalid --agents-json entries", async () => {
    const dir = tempDir();
    const validAgent = {
      agentId: "main",
      model: null,
      cwd: dir,
      kind: "main",
      status: "running",
      updatedAt: new Date().toISOString(),
    };
    const invalidAgents: Array<[unknown, RegExp]> = [
      [null, /agent\[0\].*object/iu],
      [{ ...validAgent, agentId: undefined }, /agent\[0\]\.agentId/iu],
      [{ ...validAgent, agentId: 42 }, /agent\[0\]\.agentId/iu],
      [{ ...validAgent, cwd: undefined }, /agent\[0\]\.cwd/iu],
      [{ ...validAgent, kind: "worker" }, /agent\[0\]\.kind/iu],
      [{ ...validAgent, status: "paused" }, /agent\[0\]\.status/iu],
      [{ ...validAgent, updatedAt: "not-a-date" }, /agent\[0\]\.updatedAt/iu],
      [{ ...validAgent, model: 42 }, /agent\[0\]\.model/iu],
      [{ ...validAgent, project: 42 }, /agent\[0\]\.project/iu],
      [{ ...validAgent, parentId: 42 }, /agent\[0\]\.parentId/iu],
    ];
    for (const [entry, message] of invalidAgents) {
      await expect(
        runCommand(
          [
            "heartbeat",
            "--writer-id",
            "batch",
            "--source",
            "codex",
            "--agents-json",
            JSON.stringify([entry]),
          ],
          makeIo(dir),
        ),
      ).rejects.toMatchObject({
        name: "UsageError",
        message: expect.stringMatching(message),
      });
    }
    await expect(
      runCommand(
        [
          "heartbeat",
          "--writer-id",
          "batch",
          "--source",
          "codex",
          "--agents-json",
          JSON.stringify([validAgent, { ...validAgent, cwd: 42 }]),
        ],
        makeIo(dir),
      ),
    ).rejects.toMatchObject({
      name: "UsageError",
      message: expect.stringMatching(/agent\[1\]\.cwd/iu),
    });
  });

  it("keeps the gui section in step with the Pi extension's own help", async () => {
    // The CLI's section and the extension's `/ukb gui help` are two hand-written
    // copies of one vocabulary. This is the cheapest thing that stops them
    // drifting: every accepted value must appear in both.
    const extension = readFileSync(
      join(resolveLocalPackageForTest(), "extensions/using-kanban/index.ts"),
      "utf8",
    );
    const help = await run(["help"], tempDir());
    const cliSection = help.out
      .join("\n")
      .slice(help.out.join("\n").indexOf("gui (the Pi panel"));

    for (const value of [
      "current-project",
      "mine",
      "all",
      "project:<slug>",
      "state",
      "project",
      "owner",
      "none",
      "more",
      "less",
      "collapse",
      "expand",
      "hide",
      "split",
      "right",
    ]) {
      expect(cliSection, `ukb help lost "${value}"`).toContain(value);
      expect(extension, `extension help lost "${value}"`).toContain(value);
    }
  });

  it("refuses to read a board that does not exist, instead of inventing one", async () => {
    const dir = tempDir();
    const io = makeIo(dir);

    for (const command of [["board"], ["mine"], ["show", "1"]]) {
      const error = await runCommand(command, io).catch((caught) => caught);
      expect(error).toMatchObject({ code: "board_not_found" });
      // The message has to be actionable, not just diagnostic: an agent that
      // reads a bare "not found" concludes the tool is unavailable here and
      // moves on. It must say that adding a card is what creates the board…
      expect(String(error.message)).toContain("kanban_add");
      expect(String(error.message)).toContain("no setup step");
      // …and that hunting for another project's board is wrong, which an agent
      // otherwise does — it found an unrelated .ukb/ and read it with sqlite3.
      expect(String(error.message)).toContain("do not");
      expect(String(error.message)).toContain("own board");
    }
    // and nothing was created on disk
    expect(existsSync(join(dir, ".ukb"))).toBe(false);

    // a write is what brings the board into existence
    await runCommand(["add", "first"], io);
    expect(existsSync(join(dir, ".ukb"))).toBe(true);
    await expect(runCommand(["board"], io)).resolves.toBe(0);
  });
});

describe("identity", () => {
  it("prefers flags, then env, then the config file, then the machine", () => {
    expect(
      resolveActor(
        { agent: "codex", "agent-type": "agent" },
        {},
        { agent: "pi", owner: "jyxc" },
      ),
    ).toEqual({ type: "agent", name: "codex" });

    expect(
      resolveActor(
        {},
        { UKB_AGENT: "opencode" },
        { agent: "pi", owner: "jyxc" },
      ),
    ).toEqual({ type: "human", name: "opencode" });

    // An agent front door with no name of its own takes `agent` from the file.
    expect(
      resolveActor(
        { "agent-type": "agent" },
        {},
        { agent: "pi", owner: "jyxc" },
      ),
    ).toEqual({ type: "agent", name: "pi" });

    // The human is the machine's owner — one name for CLI and browser alike.
    expect(resolveActor({}, {}, { owner: "jyxc" })).toEqual({
      type: "human",
      name: "jyxc",
    });

    // UKB_OWNER beats the file; the machine's name is the last resort.
    expect(
      resolveActor({}, { UKB_OWNER: "env-owner" }, { owner: "jyxc" }),
    ).toEqual({ type: "human", name: "env-owner" });
    expect(resolveActor({}, { UKB_MACHINE_NAME: "workshop" }, {})).toEqual({
      type: "human",
      name: "workshop",
    });
  });

  it("rejects an unknown actor type", () => {
    expect(() => resolveActor({ "agent-type": "robot" }, {})).toThrowError(
      /human \| agent/,
    );
  });
});

describe("relations and notes", () => {
  it("relates two cards from either side and unrelates them", async () => {
    const dir = tempDir();
    await run(["add", "design"], dir);
    await run(["add", "implement"], dir);

    const upstream = await run(
      ["relate", "2", "--with", "1", "--as", "upstream"],
      dir,
    );
    expect(upstream.out.join("\n")).toContain("#2 now waits on #1");
    expect(upstream.out.join("\n")).toContain("blocked-by:1");

    // the same edge, named from the other card — no second relation, and the
    // upstream card now reports the downstream side of it
    const downstream = await run(
      ["relate", "1", "--with", "2", "--as", "downstream"],
      dir,
    );
    expect(downstream.out.join("\n")).toContain("#2 now waits on #1");
    expect((await run(["show", "1"], dir)).out.join("\n")).toContain(
      "blocks: #2",
    );

    const unrelated = await run(["unrelate", "1", "--with", "2"], dir);
    expect(unrelated.out.join("\n")).not.toContain("blocked-by");
    expect(unrelated.out.join("\n")).not.toContain("blocks:");
  });

  it("merges todo cards into a target and shows both sides", async () => {
    const dir = tempDir();
    await run(
      [
        "add",
        "主卡",
        "--body",
        "主体验收",
        "--project",
        "p",
        "--subproject",
        "s",
      ],
      dir,
    );
    await run(
      [
        "add",
        "从卡",
        "--body",
        "从卡验收",
        "--project",
        "p",
        "--subproject",
        "s",
      ],
      dir,
    );
    const merged = await run(["merge", "1", "2"], dir);
    expect(merged.out.join("\n")).toContain("absorbed #2");
    expect(merged.out.join("\n")).toContain("#1 [todo] 主卡");

    const target = (await run(["show", "1"], dir)).out.join("\n");
    expect(target).toContain("主体验收");
    expect(target).toContain("## 合并自 #2：从卡");
    expect(target).toContain("从卡验收");
    expect(target).toContain("merged from: #2 从卡");

    const source = (await run(["show", "2"], dir)).out.join("\n");
    expect(source).toContain("merged into: #1 主卡");
    expect(source).toContain("merged into #1 by");

    const board = (await run(["board", "--json"], dir)).out.join("\n");
    const parsed = JSON.parse(board) as {
      done: { id: number; mergedInto: number | null }[];
    };
    expect(parsed.done.find((card) => card.id === 2)?.mergedInto).toBe(1);
  });

  it("refuses a merge without source cards or across subprojects", async () => {
    const dir = tempDir();
    await run(["add", "主卡", "--project", "p", "--subproject", "s1"], dir);
    await run(["add", "另一卡", "--project", "p", "--subproject", "s2"], dir);
    await expect(runCommand(["merge", "1"], makeIo(dir))).rejects.toThrowError(
      /at least one source/,
    );
    await expect(
      runCommand(["merge", "1", "2"], makeIo(dir)),
    ).rejects.toThrowError(/different scopes/);
  });

  it("rejects a direction that is not upstream or downstream", async () => {
    const dir = tempDir();
    await run(["add", "one"], dir);
    await run(["add", "two"], dir);
    await expect(
      runCommand(
        ["relate", "2", "--with", "1", "--as", "sideways"],
        makeIo(dir),
      ),
    ).rejects.toThrowError(/upstream/);
  });

  it("adds, edits and removes a note with a document link", async () => {
    const dir = tempDir();
    await run(["add", "ship it"], dir);

    const noted = await run(
      ["note", "1", "design doc", "--url", "docs/design.md"],
      dir,
    );
    expect(noted.out.join("\n")).toContain("noted #2");
    expect(noted.out.join("\n")).toContain("docs/design.md");

    const shown = await run(["show", "1"], dir);
    expect(shown.out.join("\n")).toContain("notes:");
    expect(shown.out.join("\n")).toContain("design doc");

    const edited = await run(
      ["note-edit", "1", "2", "design doc v2", "--url", "docs/v2.md"],
      dir,
    );
    expect(edited.out.join("\n")).toContain("updated note #2");
    expect((await run(["show", "1"], dir)).out.join("\n")).toContain(
      "design doc v2",
    );

    const removed = await run(["note-remove", "1", "2"], dir);
    expect(removed.out.join("\n")).toContain("removed note #2");
    expect((await run(["show", "1"], dir)).out.join("\n")).not.toContain(
      "design doc v2",
    );
  });

  it("requires text for a note", async () => {
    const dir = tempDir();
    await run(["add", "ship it"], dir);
    await expect(runCommand(["note", "1"], makeIo(dir))).rejects.toThrowError(
      /ukb note needs text/,
    );
  });
});

describe("render", () => {
  const card: Card = {
    id: 3,
    title: "ship it",
    body: null,
    state: "todo",
    assignee: "codex",
    reviewer: "jyxc",
    project: null,
    subproject: null,
    priority: "normal",
    blockedBy: [1],
    blocks: [4],
    parent: null,
    children: [],
    mergedInto: null,
    notes: [
      {
        id: 9,
        text: "design doc",
        url: "docs/design.md",
        createdBy: "jyxc",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    createdBy: "jyxc",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    revision: 1,
  };

  it("frames an empty mine list as a next step, not a dead end", () => {
    expect(formatMine([], "codex")).toContain(
      "no cards in doing/review assigned to codex",
    );
    expect(formatMine([], "codex")).toContain("ukb board");
  });

  it("byte-pins the mutation reply, tuple included", async () => {
    // The tuple is derived from the emitted event, so this is the assertion
    // that catches a door drifting back to a hand-written sentence.
    const dir = tempDir();

    const added = await run(
      ["add", "ship it", "--reviewer", "jyxc", "--agent", "pi"],
      dir,
    );
    expect(added.out.join("\n")).toContain("#1 [todo] ship it");

    const claimed = await run(["claim", "1", "--agent", "pi"], dir);
    expect(claimed.out.join("\n")).toBe(
      "claimed #1 [doing] ship it @pi reviewer:jyxc · todo → doing · now assigned to pi",
    );

    const reviewed = await run(["review", "1", "--agent", "pi"], dir);
    expect(reviewed.out.join("\n")).toBe(
      "moved to review #1 [review] ship it @pi reviewer:jyxc · doing → review (jyxc)",
    );
  });

  it("does not send a card with no reviewer to a named person", async () => {
    const dir = tempDir();
    await run(["add", "ship it", "--agent", "pi"], dir);
    await run(["claim", "1", "--agent", "pi"], dir);
    const reviewed = await run(["review", "1", "--agent", "pi"], dir);
    expect(reviewed.out.join("\n")).toBe(
      "moved to review #1 [review] ship it @pi · doing → review queue",
    );
  });

  it("tells the actor exactly what to do next", () => {
    const output = formatMine([{ ...card, state: "doing" }], "codex");
    expect(output).toContain("claimed by codex (1):");
    expect(output).not.toContain("ukb claim 3");
    expect(output).toContain("finish what is in progress");
  });

  it("does not list a todo card as claimed work", () => {
    const output = formatMine([card], "codex");
    expect(output).toContain("no cards in doing/review assigned to codex.");
    expect(output).not.toContain("ship it");
    expect(output).not.toContain("ukb claim 3");
  });

  it("suggests finishing work when nothing is claimable", () => {
    const output = formatMine([{ ...card, state: "doing" }], "codex");
    expect(output).toContain("finish what is in progress");
  });

  it("renders the board with counts and card details", () => {
    const output = formatBoard({
      someday: [],
      todo: [card],
      doing: [],
      review: [],
      done: [],
    });
    expect(output).toContain("todo (1):");
    expect(output).toContain(
      "#3 [todo] ship it @codex reviewer:jyxc blocked-by:1",
    );
    expect(output).toContain("doing (0):");
    expect(output).toContain("(empty)");
  });

  it("renders the project list, untagged bucket last", () => {
    const output = formatProjects([
      { project: "web", someday: 0, todo: 2, doing: 1, review: 0, done: 3 },
      { project: "api", someday: 0, todo: 0, doing: 0, review: 1, done: 2 },
      { project: null, someday: 0, todo: 4, doing: 0, review: 0, done: 0 },
    ]);
    expect(output).toContain("projects (3):");
    const rows = output.split("\n").slice(1, 4);
    // The counts column starts at the same offset on every row, so the numbers
    // are scannable down the page rather than ragged.
    const offsets = rows.map((row) => row.indexOf("doing"));
    expect(new Set(offsets).size).toBe(1);
    expect(output).toContain(
      "1 doing · 0 review · 2 todo · 0 someday · 3 done",
    );
    expect(output).toContain(
      "0 doing · 1 review · 0 todo · 0 someday · 2 done",
    );
    // The untagged bucket is named, not dropped: those cards match no filter.
    expect(output).toContain("(none)");
    expect(output).toContain(
      "0 doing · 0 review · 4 todo · 0 someday · 0 done",
    );
    expect(output).toContain("ukb board --project <slug>");
  });

  it("tells a new board how to get its first project", () => {
    expect(formatProjects([])).toContain("no projects yet");
  });

  it("renders a card with body and history", () => {
    const output = formatCard(card, [
      {
        id: 1,
        ts: "2026-01-01T00:00:00.000Z",
        actor: { type: "human", name: "jyxc" },
        source: "cli",
        type: "card.created",
        cardId: 3,
        payload: {},
      },
    ]);
    expect(output).toContain("assignee: codex");
    expect(output).toContain("blocked by: #1");
    expect(output).toContain("created by human/jyxc via cli");
  });
});

describe("list", () => {
  it("counts every project, and the untagged bucket", async () => {
    const dir = tempDir();
    await run(["add", "web one", "--project", "web"], dir);
    await run(["add", "api one", "--project", "api"], dir);
    await run(["add", "untagged"], dir);
    await run(["claim", "1", "--agent", "pi", "--agent-type", "agent"], dir);

    const io = await run(["list"], dir);
    const out = io.out.join("\n");
    expect(out).toContain("projects (3):");
    expect(out).toContain("0 doing · 0 review · 1 todo · 0 someday · 0 done");
    expect(out).toContain("1 doing · 0 review · 0 todo · 0 someday · 0 done");
    expect(out).toContain("(none)");
    expect(out).toContain("ukb board --project <slug>");
  });

  it("is a read: it never creates a board", async () => {
    const dir = tempDir();
    await expect(runCommand(["list"], makeIo(dir))).rejects.toMatchObject({
      code: "board_not_found",
    });
  });

  it("emits machine-readable summaries with --json", async () => {
    const dir = tempDir();
    await run(["add", "web one", "--project", "web"], dir);
    await run(["add", "untagged"], dir);

    const io = await run(["list", "--json"], dir);
    expect(JSON.parse(io.out.join("\n"))).toEqual({
      projects: [
        { project: "web", someday: 0, todo: 1, doing: 0, review: 0, done: 0 },
        { project: null, someday: 0, todo: 1, doing: 0, review: 0, done: 0 },
      ],
    });
  });
});

describe("board --json", () => {
  it("emits every column and the projects in use as one JSON document", async () => {
    const dir = tempDir();
    await run(["add", "ship it", "--assignee", "pi", "--project", "web"], dir);
    await run(["add", "later", "--project", "api"], dir);
    await run(["claim", "1", "--agent", "pi", "--agent-type", "agent"], dir);

    const io = await run(["board", "--json"], dir);
    const parsed = JSON.parse(io.out.join("\n")) as {
      todo: { id: number; title: string }[];
      doing: { id: number; title: string; assignee: string | null }[];
      review: unknown[];
      done: unknown[];
      projects: string[];
    };

    expect(parsed.todo.map((card) => card.title)).toEqual(["later"]);
    expect(parsed.doing).toHaveLength(1);
    expect(parsed.doing[0]?.title).toBe("ship it");
    expect(parsed.doing[0]?.assignee).toBe("pi");
    expect(parsed.review).toEqual([]);
    expect(parsed.done).toEqual([]);
    expect(parsed.projects).toEqual(["api", "web"]);
  });

  it("emits a compact list projection with --brief", async () => {
    const dir = tempDir();
    await run(
      [
        "add",
        "ship it",
        "--body",
        "large private body",
        "--assignee",
        "pi",
        "--reviewer",
        "jyxc",
        "--project",
        "web",
      ],
      dir,
    );

    const raw = await run(["board", "--json"], dir);
    expect(raw.out.join("\n")).toContain("large private body");

    const brief = await run(["board", "--json", "--brief"], dir);
    const parsed = JSON.parse(brief.out.join("\n")) as {
      todo: Record<string, unknown>[];
    };
    expect(parsed.todo[0]).toEqual({
      id: 1,
      title: "ship it",
      state: "todo",
      assignee: "pi",
      reviewer: "jyxc",
      project: "web",
      subproject: null,
      priority: "normal",
      blockedBy: [],
      parent: null,
      children: [],
      mergedInto: null,
      // The Pi panel orders rows by this; a brief projection without it would
      // silently drop the panel back to id order.
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    expect(brief.out.join("\n")).not.toContain("large private body");
    expect(parsed.todo[0]).not.toHaveProperty("notes");
    expect(parsed.todo[0]).not.toHaveProperty("createdBy");
  });

  it("scopes the JSON to --project", async () => {
    const dir = tempDir();
    await run(["add", "web card", "--project", "web"], dir);
    await run(["add", "api card", "--project", "api"], dir);

    const io = await run(["board", "--json", "--project", "web"], dir);
    const parsed = JSON.parse(io.out.join("\n")) as {
      todo: { title: string }[];
    };
    expect(parsed.todo.map((card) => card.title)).toEqual(["web card"]);
  });

  it("keeps the text board as the default", async () => {
    const dir = tempDir();
    await run(["add", "plain"], dir);
    const io = await run(["board"], dir);
    // The text renderer's column headers, not a JSON document.
    expect(io.out.join("\n")).toContain("todo (1):");
    expect(() => JSON.parse(io.out.join("\n"))).toThrow();
  });
});

describe("subproject", () => {
  it("creates a direction and filters the board by it", async () => {
    const dir = tempDir();
    await run(
      ["add", "OAuth callback", "--project", "web", "--subproject", "auth"],
      dir,
    );
    await run(
      ["add", "Billing", "--project", "web", "--subproject", "billing"],
      dir,
    );
    await run(
      ["add", "Retry", "--project", "api", "--subproject", "auth"],
      dir,
    );

    const scoped = await run(
      ["board", "--json", "--project", "web", "--subproject", "auth"],
      dir,
    );
    const parsed = JSON.parse(scoped.out.join("\n")) as {
      todo: { title: string; subproject: string | null }[];
    };
    expect(parsed.todo.map((card) => card.title)).toEqual(["OAuth callback"]);
    expect(parsed.todo[0]?.subproject).toBe("auth");
  });

  it("refuses a direction without a repository", async () => {
    const dir = tempDir();
    await expect(
      runCommand(["add", "orphan", "--subproject", "auth"], makeIo(dir)),
    ).rejects.toThrow(/subproject needs a project/);
  });

  it("clears the direction when the project is cleared", async () => {
    const dir = tempDir();
    await run(
      ["add", "OAuth callback", "--project", "web", "--subproject", "auth"],
      dir,
    );
    const cleared = await run(["edit", "1", "--project", ""], dir);
    expect(cleared.out.join("\n")).not.toContain("auth");
    const shown = await run(["show", "1"], dir);
    expect(shown.out.join("\n")).toContain("project: —");
  });
});
