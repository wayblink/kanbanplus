/**
 * The terminal renderers are a contract: they are what a human and another
 * agent read. Two things are pinned here — that every card field is sanitized
 * before it reaches a terminal, and that a multi-line body keeps its lines.
 */
import { describe, expect, it } from "vitest";
import type { Board, Card } from "@wayblink/kanbanplus-core";
import {
  formatBoard,
  formatCard,
  formatCardBrief,
  formatMine,
  formatProjectOpen,
  formatProjects,
} from "../src/render.js";

function makeCard(over: Partial<Card> = {}): Card {
  return {
    id: 3,
    title: "ship it",
    body: null,
    state: "todo",
    assignee: "codex",
    reviewer: "jyxc",
    project: null,
    subproject: null,
    priority: "normal",
    blockedBy: [],
    blocks: [],
    parent: null,
    children: [],
    mergedInto: null,
    notes: [],
    createdBy: "jyxc",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    revision: 1,
    ...over,
  };
}

function board(cards: readonly Card[]): Board {
  return { someday: [], todo: cards, doing: [], review: [], done: [] };
}

const CLEAR_SCREEN = "\u001b[2J";
const BIDI_OVERRIDE = "\u202e";

describe("formatCardBrief", () => {
  it("strips escape sequences and control characters from every field", () => {
    const output = formatCardBrief(
      makeCard({
        title: `evil${CLEAR_SCREEN}title`,
        assignee: "code\u0007x",
        reviewer: `review${BIDI_OVERRIDE}er`,
        project: "web",
      }),
    );
    expect(output).toBe(
      "#3 [todo] eviltitle @codex reviewer:reviewer project:web",
    );
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u202e");
    expect(output).not.toContain("\u0007");
  });

  it("keeps a carriage return from splitting a card across two lines", () => {
    const output = formatCardBrief(makeCard({ title: "a\r#9 [done] fake" }));
    expect(output.split("\n")).toHaveLength(1);
  });
});

describe("formatBoard", () => {
  it("cannot be made to print a forged extra row", () => {
    const output = formatBoard(
      board([makeCard({ title: "a\n  #1 [done] impostor" })]),
    );
    // someday header + empty, todo header + the one card, then three empty
    // columns. The shelf is printed first, so it cannot be mistaken for the
    // top of the to-do list.
    expect(output.split("\n")).toHaveLength(10);
    expect(output).toContain("someday (0):");
    expect(output).toContain("#3 [todo] a   #1 [done] impostor");
  });

  it("strips escapes out of a title", () => {
    const output = formatBoard(
      board([makeCard({ title: `ship${CLEAR_SCREEN}` })]),
    );
    expect(output).toContain("#3 [todo] ship");
    expect(output).not.toContain("\u001b");
  });
});

describe("hierarchy progress", () => {
  const parent = makeCard({ id: 1, title: "epic", children: [2, 3] });
  const child = makeCard({ id: 2, state: "review", parent: 1 });
  const otherProject = makeCard({ id: 3, state: "done", parent: 1 });
  const slice: Board = {
    someday: [],
    todo: [parent],
    doing: [],
    review: [child],
    done: [],
  };

  it("counts children outside the shown board when given an index", () => {
    const index = new Map([parent, child, otherProject].map((c) => [c.id, c]));
    expect(formatBoard(slice, [], index)).toContain("▸1/2");
  });

  it("degrades to a bare count when a child cannot be resolved", () => {
    const output = formatBoard(slice);
    expect(output).toContain("▸2");
    expect(output).not.toContain("▸1/2");
  });

  it("prints the parent id when no parent card was resolved", () => {
    expect(formatCard(child, []).split("\n")).toContain("parent: #1");
  });
});

describe("formatMine", () => {
  it("strips escapes out of the listed titles", () => {
    const output = formatMine(
      [makeCard({ title: `x${CLEAR_SCREEN}`, state: "doing" })],
      "codex",
    );
    expect(output).toContain("#3 [doing] x");
    expect(output).not.toContain("\u001b");
  });

  it("prefixes every hinted command with an explicit --server", () => {
    const output = formatMine(
      [makeCard({ state: "doing" })],
      "codex",
      undefined,
      undefined,
      { server: "https://board.example" },
    );
    expect(output).toContain(
      "next: finish what is in progress, then ukb --server https://board.example review <id>",
    );
  });
});

describe("command hints", () => {
  it("carries an explicit --storage alongside the other selectors", () => {
    const output = formatProjectOpen({
      project: "web",
      allCards: [],
      hints: {
        dir: "/tmp/board",
        server: "https://board.example",
        storage: "jsonl",
      },
    });
    const prefix =
      "--dir /tmp/board --server https://board.example --storage jsonl";
    expect(output).toContain(
      `ukb ${prefix} board --project web — every state, including someday`,
    );
    expect(output).toContain(
      `ukb ${prefix} add "<title>" --project web — or ukb ${prefix} list to pick another project`,
    );
  });

  it("withholds commands for a connection whose credentials cannot be repeated", () => {
    const card = makeCard({ state: "todo", assignee: null });
    const hints = { storage: "postgres", secretConnection: true } as const;
    const outputs = [
      formatProjects([], hints),
      formatProjects(
        [
          {
            project: "web",
            someday: 0,
            todo: 1,
            doing: 0,
            review: 0,
            done: 0,
          },
        ],
        hints,
      ),
      formatMine(
        [],
        "codex",
        undefined,
        { allCards: [card], project: "web" },
        hints,
      ),
      formatProjectOpen({ project: "web", allCards: [card], hints }),
      formatProjectOpen({ project: "web", allCards: [], hints }),
    ];
    for (const output of outputs) {
      expect(output).not.toContain("ukb ");
      expect(output).not.toContain("--pg-url");
      expect(output).toContain("current connection options");
    }
  });

  it("withholds commands for selector values containing ASCII control characters", () => {
    const card = makeCard({ state: "todo", assignee: null });
    const hints = { dir: "/tmp/board\tcopy" } as const;
    const outputs = [
      formatProjects([], hints),
      formatProjects(
        [
          {
            project: "web",
            someday: 0,
            todo: 1,
            doing: 0,
            review: 0,
            done: 0,
          },
        ],
        hints,
      ),
      formatMine(
        [],
        "codex",
        undefined,
        { allCards: [card], project: "web" },
        hints,
      ),
      formatMine([card], "codex", undefined, undefined, hints),
      formatProjectOpen({ project: "web", allCards: [card], hints }),
      formatProjectOpen({ project: "web", allCards: [], hints }),
    ];
    for (const output of outputs) {
      // A tab would otherwise be rewritten to a space, producing a command
      // that silently targets a different directory than the one selected.
      expect(output).not.toContain("ukb ");
      expect(output).not.toContain("--dir");
      expect(output).not.toContain("/tmp/board copy");
      expect(output).toContain("current connection options");
    }

    for (const value of [
      "/tmp/board\ncopy",
      "/tmp/board\rcopy",
      "/tmp/board\u007fcopy",
      "/tmp/board\u0000copy",
    ]) {
      expect(
        formatMine([], "codex", undefined, undefined, { dir: value }),
      ).not.toContain("ukb ");
    }
    expect(
      formatMine([], "codex", undefined, undefined, {
        server: "https://board.example\t",
      }),
    ).not.toContain("ukb ");
    expect(
      formatMine([], "codex", undefined, undefined, { storage: "jsonl\n" }),
    ).not.toContain("ukb ");
  });

  it("withholds commands when terminal sanitizing would rewrite a selector", () => {
    const card = makeCard({ state: "todo", assignee: null });
    // C1 controls and bidi overrides are removed by sanitizeTerminalText. If
    // they were echoed anyway, the command would target a different path than
    // the one actually selected.
    for (const dir of [
      "/some/board\u0085data",
      "/some/board\u009cdata",
      "/some/board\u202edata",
    ]) {
      const hints = { dir } as const;
      const outputs = [
        formatProjects([], hints),
        formatProjects(
          [
            {
              project: "web",
              someday: 0,
              todo: 1,
              doing: 0,
              review: 0,
              done: 0,
            },
          ],
          hints,
        ),
        formatMine(
          [],
          "codex",
          undefined,
          { allCards: [card], project: "web" },
          hints,
        ),
        formatMine([card], "codex", undefined, undefined, hints),
        formatProjectOpen({ project: "web", allCards: [card], hints }),
        formatProjectOpen({ project: "web", allCards: [], hints }),
      ];
      for (const output of outputs) {
        expect(output).not.toContain("ukb ");
        expect(output).not.toContain("--dir");
        expect(output).not.toContain("/some/boarddata");
        expect(output).toContain("current connection options");
      }
    }

    expect(
      formatMine([], "codex", undefined, undefined, {
        server: "https://board.example\u0085copy",
      }),
    ).not.toContain("ukb ");
    expect(
      formatMine([], "codex", undefined, undefined, {
        storage: "jsonl\u202ecopy",
      }),
    ).not.toContain("ukb ");
  });
});

describe("formatCard", () => {
  it("strips escapes from the header, the owner and the notes", () => {
    const output = formatCard(
      makeCard({
        title: `t${CLEAR_SCREEN}`,
        createdBy: "jy\u0007xc",
        notes: [
          {
            id: 9,
            text: `doc${CLEAR_SCREEN}`,
            url: `docs/design${BIDI_OVERRIDE}.md`,
            createdBy: `no${CLEAR_SCREEN}te`,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      [],
    );
    expect(output).toContain("#3 t [todo]");
    expect(output).toContain("created by: jyxc");
    expect(output).toContain("#9 doc — docs/design.md (note,");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u202e");
  });

  it("keeps a multi-line body multi-line, sanitizing each line", () => {
    const output = formatCard(
      makeCard({ body: `step one\nstep ${CLEAR_SCREEN}two\nstep\rthree` }),
      [],
    );
    const body = output.slice(output.indexOf("body:"));
    expect(body.split("\n")).toEqual([
      "body:",
      "  step one",
      "  step two",
      "  step three",
    ]);
  });

  it("strips escapes out of the event history's actor name", () => {
    const output = formatCard(makeCard(), [
      {
        id: 1,
        ts: "2026-01-01T00:00:00.000Z",
        actor: { type: "agent", name: `pi${CLEAR_SCREEN}` },
        source: "cli",
        type: "card.created",
        cardId: 3,
        payload: {},
      },
    ]);
    expect(output).toContain("created by agent/pi via cli");
    expect(output).not.toContain("\u001b");
  });
});
