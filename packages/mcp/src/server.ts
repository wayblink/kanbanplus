import { registerWebPanel } from "./web-panel.js";
import {
  boardAppMetadata,
  boardAppSnapshot,
  registerBoardApp,
} from "./board-app.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CARD_PRIORITIES,
  CARD_STATES,
  KanbanError,
  describeMutation,
  openBoard,
  type Actor,
  type BoardService,
  type Card,
} from "@wayblink/kanbanplus-core";
import { z } from "zod";

/**
 * The optional `project` argument shared by every tool that can filter or set
 * it. Rejected slugs become tool errors with a readable message rather than a
 * zod stack trace, so agents can self-correct.
 */
function projectSchemaOptional() {
  return z
    .string()
    .optional()
    .describe(
      'Project slug, lowercase (e.g. "web", "api-core"). By convention this is the code repository name; use subproject for a direction inside it. Omit to include every project.',
    );
}

/**
 * The optional `subproject` argument on tools that filter or set it.
 *
 * Same slug rules as a project, and only meaningful under one — the core
 * refuses a direction without a repository, so this stays a plain optional
 * string rather than a second validation layer.
 */
function subprojectSchemaOptional() {
  return z
    .string()
    .optional()
    .describe(
      'Direction inside the project, lowercase (e.g. "auth", "roadmap"). Requires project. Omit to include every direction.',
    );
}

/**
 * The optional `priority` argument on add/edit.
 *
 * An enum rather than a free string: a typo becomes a readable tool error
 * instead of a card silently created at `normal`.
 */
function prioritySchemaOptional() {
  return z
    .enum(CARD_PRIORITIES)
    .optional()
    .describe(
      'How urgently the card wants attention: "high", "normal" (default) or "low" (minor, still wanted). Lower priorities sort after higher ones. "Not now" is not a priority — park a card with kanban_move to "someday" (assignee and reviewer are cleared).',
    );
}
import {
  formatBoard,
  formatCard,
  formatCardBrief,
  formatCards,
  formatProjects,
} from "./format.js";
import type { ResolvedMcpOptions } from "./options.js";

const MINE_DESCRIPTION = [
  "List YOUR open cards (todo/doing/review assigned to you).",
  "Call this at the start of every turn to find your work — it is a call to act, not a status report.",
  "For each card: call kanban_show to read its body (target files + acceptance criteria), kanban_claim any",
  "todo card BEFORE starting work on it, do the work, then kanban_review (or kanban_done if you are the",
  "reviewer). Never work an unclaimed card. Never stop at listing or summarizing — work the cards.",
].join(" ");

const cardIdSchema = z.number().int().positive().describe("Card id");

export function createMcpServer(options: ResolvedMcpOptions): McpServer {
  const actor: Actor = options.actor;

  /**
   * The store is opened on demand rather than at startup, because whether it
   * may be created depends on the tool being called: a read in a directory
   * with no board must fail loudly instead of silently reporting an empty
   * board, while a write is what brings the board into existence.
   *
   * Once opened it is cached — the server is long-lived and every tool after
   * the first shares one handle.
   */
  let opened: BoardService | undefined;
  const kanbanFor = (create: boolean): BoardService => {
    if (opened) return opened;
    opened = openBoard({
      dir: options.dir,
      storage: options.storage,
      create,
      owner: options.owner,
      server: options.server,
      token: options.token,
      postgresUrl: options.postgresUrl,
      openAccess: options.openAccess,
    });
    return opened;
  };
  /** Read-only tools: never create the store. */
  const read = (): BoardService => kanbanFor(false);
  /** Mutating tools: the store is created if this is the first card ever. */
  const write = (): BoardService => kanbanFor(true);

  const server = new McpServer(
    { name: "using-kanban", version: "0.1.0" },
    {
      capabilities: { tools: {}, resources: {} },
      instructions:
        "Shared kanban board for you and the human. Your identity is " +
        `${actor.type}/${actor.name}. ` +
        "Start each turn with kanban_my_cards; claim todo cards before working them; move to review when ready.",
    },
  );

  registerBoardApp(server);
  registerWebPanel(server, options);

  /* ------------------------------- queries ------------------------------ */

  server.registerTool(
    "kanban_board",
    {
      title: "Kanban",
      description:
        "Show the board (todo/doing/review/done). Pass project to see just that project's cards.",
      inputSchema: {
        project: projectSchemaOptional(),
        subproject: subprojectSchemaOptional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: boardAppMetadata,
    },
    safe(async ({ project, subproject }) => {
      const kanban = read();
      const board = await kanban.board(project, subproject);
      const cards = await kanban.cards();
      const index = new Map(cards.map((card) => [card.id, card]));
      return {
        ...text(formatBoard(board, index)),
        _meta: {
          board: boardAppSnapshot(
            board,
            cards,
            actor.name,
            project,
            subproject,
            options.owner,
          ),
        },
      };
    }),
  );

  server.registerTool(
    "kanban_my_cards",
    {
      title: "My open cards",
      description: MINE_DESCRIPTION,
      inputSchema: {
        project: projectSchemaOptional(),
        subproject: subprojectSchemaOptional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ project, subproject }) =>
      text(
        formatCards(
          await read().mine(actor.name, project, subproject),
          "No open cards assigned to you.",
        ),
      ),
    ),
  );

  server.registerTool(
    "kanban_review_queue",
    {
      title: "My review queue",
      description:
        "Cards in review where you are the reviewer. Review each one, then kanban_done it or kanban_reopen it with feedback.",
      inputSchema: {
        agent: z
          .string()
          .optional()
          .describe("Actor name to check (defaults to you)"),
        project: projectSchemaOptional(),
        subproject: subprojectSchemaOptional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ agent, project, subproject }) => {
      const name = agent ?? actor.name;
      const cards = await read().reviewQueue(name, project, subproject);
      return text(formatCards(cards, `Nothing waiting for ${name} to review.`));
    }),
  );

  server.registerTool(
    "kanban_projects",
    {
      title: "List projects",
      description:
        "Every project on this board with its card counts. Call this before filtering by project so you use a name that exists.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async () => {
      const summaries = await read().projectSummary();
      return text(formatProjects(summaries));
    }),
  );

  server.registerTool(
    "kanban_show",
    {
      title: "Show card",
      description:
        "Read a card's full detail: body (target files and acceptance criteria), assignee, reviewer, upstream/downstream relations, parent and children, notes (document links) and event history. Always read the body before acting on a card.",
      inputSchema: { id: cardIdSchema },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ id }) => {
      const kanban = read();
      const card = requireCard(await kanban.card(id), id);
      const allCards = await kanban.cards();
      return text(
        formatCard(card, await kanban.history(id), {
          parent: card.parent === null ? null : await kanban.card(card.parent),
          children: await kanban.childrenOf(id),
          mergedInto:
            card.mergedInto === null
              ? null
              : await kanban.card(card.mergedInto),
          mergedFrom: allCards.filter((entry) => entry.mergedInto === card.id),
        }),
      );
    }),
  );

  /* ------------------------------ mutations ----------------------------- */

  server.registerTool(
    "kanban_add",
    {
      title: "Add card",
      description:
        "Create a card in todo. Write actionable cards: put the target files/paths and acceptance criteria in body — a notification only carries the title, so without a body the assignee cannot tell what to do.",
      inputSchema: {
        title: z.string().min(1).describe("Short, imperative title"),
        body: z
          .string()
          .optional()
          .describe("Target files, acceptance criteria, context"),
        assignee: z
          .string()
          .optional()
          .describe("Actor name to assign (e.g. claude-code, or a human name)"),
        reviewer: z
          .string()
          .optional()
          .describe("Actor name expected to review"),
        blockedBy: z
          .array(z.number().int().positive())
          .optional()
          .describe("Card ids this card waits on"),
        project: projectSchemaOptional(),
        subproject: subprojectSchemaOptional(),
        priority: prioritySchemaOptional(),
      },
    },
    safe(async (input) => {
      const { card } = await write().add(
        {
          title: input.title,
          body: input.body,
          assignee: input.assignee,
          reviewer: input.reviewer,
          blockedBy: input.blockedBy,
          project: input.project === "" ? null : input.project,
          subproject: input.subproject === "" ? null : input.subproject,
        },
        actor,
        "mcp",
      );
      return text(`created ${formatCardBrief(card)}`);
    }),
  );

  server.registerTool(
    "kanban_edit",
    {
      title: "Edit card",
      description:
        "Edit a card. Creator or assignee only. Pass an empty string to clear body/assignee/reviewer.",
      inputSchema: {
        id: cardIdSchema,
        title: z.string().optional(),
        body: z.string().optional(),
        assignee: z.string().optional(),
        reviewer: z.string().optional(),
        project: projectSchemaOptional(),
        subproject: subprojectSchemaOptional(),
        priority: prioritySchemaOptional(),
      },
    },
    safe(async (input) => {
      const { card } = await write().edit(
        input.id,
        {
          title: input.title,
          body: input.body,
          assignee: input.assignee,
          reviewer: input.reviewer,
          project: input.project === "" ? null : input.project,
          subproject: input.subproject === "" ? null : input.subproject,
          priority: input.priority,
        },
        actor,
        "mcp",
      );
      return text(`updated ${formatCardBrief(card)}`);
    }),
  );

  server.registerTool(
    "kanban_claim",
    {
      title: "Claim card",
      description: [
        "Claim a todo card: moves it to doing and assigns it to you.",
        "ALWAYS claim before starting work on a card so teammates see it is in progress.",
        "Fails with claim_conflict when someone else already claimed it — pick another card or report the blocker.",
      ].join(" "),
      inputSchema: { id: cardIdSchema },
    },
    safe(async ({ id }) => {
      const result = await write().claim(id, actor, "mcp");
      return text(
        describeMutation(formatCardBrief(result.card), result, "claimed"),
      );
    }),
  );

  server.registerTool(
    "kanban_review",
    {
      title: "Request review",
      description:
        "Move a card to review when your work is ready for its reviewer. Read the body first so you finish what the card actually asks for.",
      inputSchema: { id: cardIdSchema },
    },
    safe(async ({ id }) => {
      const result = await write().review(id, actor, "mcp");
      return text(
        describeMutation(
          formatCardBrief(result.card),
          result,
          "moved to review",
        ),
      );
    }),
  );

  server.registerTool(
    "kanban_done",
    {
      title: "Mark done",
      description:
        "Mark a card done (idempotent). As the reviewer, use this to approve work you have actually reviewed.",
      inputSchema: { id: cardIdSchema },
    },
    safe(async ({ id }) => {
      const result = await write().done(id, actor, "mcp");
      return text(
        describeMutation(formatCardBrief(result.card), result, "done"),
      );
    }),
  );

  server.registerTool(
    "kanban_reopen",
    {
      title: "Reopen card",
      description: "Send a card back to todo for rework.",
      inputSchema: { id: cardIdSchema },
    },
    safe(async ({ id }) => {
      const result = await write().reopen(id, actor, "mcp");
      return text(
        describeMutation(formatCardBrief(result.card), result, "reopened"),
      );
    }),
  );

  server.registerTool(
    "kanban_move",
    {
      title: "Move card",
      description:
        'Move a card to any column. "someday" parks it for later: it leaves the to-do list and its assignee/reviewer are cleared. Prefer the intent verbs (kanban_claim / kanban_review / kanban_done / kanban_reopen) when they fit.',
      inputSchema: {
        id: cardIdSchema,
        to: z.enum(CARD_STATES),
      },
    },
    safe(async ({ id, to }) => {
      const result = await write().move(id, to, actor, "mcp");
      return text(
        describeMutation(
          formatCardBrief(result.card),
          result,
          `moved to ${to}`,
        ),
      );
    }),
  );

  server.registerTool(
    "kanban_delete",
    {
      title: "Delete card",
      description: "Permanently delete a card. Creator only.",
      inputSchema: { id: cardIdSchema },
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    safe(async ({ id }) => {
      await write().remove(id, actor, "mcp");
      return text(`deleted #${id}`);
    }),
  );

  server.registerTool(
    "kanban_block",
    {
      title: "Block card",
      description:
        "Make card `id` wait on card `blockedBy` — the upstream spelling of a relation. Prefer kanban_relate when you want to name the direction. Cycles and self-blocks are rejected.",
      inputSchema: { id: cardIdSchema, blockedBy: z.number().int().positive() },
    },
    safe(async ({ id, blockedBy }) => {
      const { card } = await write().block(id, blockedBy, actor, "mcp");
      return text(`blocked ${formatCardBrief(card)}`);
    }),
  );

  server.registerTool(
    "kanban_unblock",
    {
      title: "Unblock card",
      description:
        "Remove a dependency between card `id` and card `blockedBy`. kanban_unrelate removes it from either side.",
      inputSchema: { id: cardIdSchema, blockedBy: z.number().int().positive() },
    },
    safe(async ({ id, blockedBy }) => {
      const { card } = await write().unblock(id, blockedBy, actor, "mcp");
      return text(`unblocked ${formatCardBrief(card)}`);
    }),
  );

  server.registerTool(
    "kanban_relate",
    {
      title: "Relate cards",
      description:
        "Link two cards as upstream/downstream. `direction` is the side `other` sits on relative to `id`: " +
        '"upstream" makes this card wait on it (a predecessor), "downstream" makes it wait on this card ' +
        "(a successor). Either spelling lands on the same edge, so a card can be many cards' predecessor " +
        "and many cards' successor at once. Cycles are rejected.",
      inputSchema: {
        id: cardIdSchema,
        other: cardIdSchema.describe(
          "The card on the other end of the relation",
        ),
        direction: z.enum(["upstream", "downstream"]),
      },
    },
    safe(async ({ id, other, direction }) => {
      const { card } = await write().relate(id, other, direction, actor, "mcp");
      // The card that changes is always the one that ends up waiting: `id`
      // when the other card is upstream, the other card when it is downstream.
      const waiting = direction === "upstream" ? id : other;
      const waitedOn = direction === "upstream" ? other : id;
      return text(
        `related ${formatCardBrief(card)} — #${waiting} waits on #${waitedOn}`,
      );
    }),
  );

  server.registerTool(
    "kanban_unrelate",
    {
      title: "Unrelate cards",
      description:
        "Remove the relation between two cards, whichever way round it runs. A no-op when they are unrelated.",
      inputSchema: { id: cardIdSchema, other: cardIdSchema },
    },
    safe(async ({ id, other }) => {
      const { card } = await write().unrelate(id, other, actor, "mcp");
      return text(`unrelated ${formatCardBrief(card)} from #${other}`);
    }),
  );

  server.registerTool(
    "kanban_merge",
    {
      title: "Merge cards",
      description:
        "Merge one or more todo cards (`from`) into a todo target (`into`) so one worktree, dev pass and review covers them together. Only same project, subproject and umbrella parent; leaf todo cards only. The target absorbs each source's body (as a titled section), notes and dependency edges; each source is retired as done with `mergedInto` pointing at the target. Atomic; cards are kept, never deleted.",
      inputSchema: {
        into: cardIdSchema.describe("The target card that absorbs the work"),
        from: z
          .array(cardIdSchema)
          .min(1)
          .describe("Source todo cards to merge into the target"),
      },
    },
    safe(async ({ into, from }) => {
      const { card } = await write().merge(into, from, actor, "mcp");
      return text(
        `merged ${from.map((id) => `#${id}`).join(", ")} into ${formatCardBrief(card)}`,
      );
    }),
  );

  server.registerTool(
    "kanban_parent",
    {
      title: "Set parent",
      description:
        "Make card `id` a child of card `parent` — composition, not blocking: an umbrella (a big goal) and the work that supports it. Nests to any depth, so a part may be a goal of its own (a phase holding tasks); a cycle is refused. The two ends move together: a part cannot be in doing/review unless its umbrella is in doing, and an umbrella cannot be reviewed or done until every part is done. Re-parenting replaces the old parent in one step.",
      inputSchema: {
        id: cardIdSchema.describe("The child card"),
        parent: cardIdSchema.describe("The umbrella card it belongs to"),
      },
    },
    safe(async ({ id, parent }) => {
      const { card } = await write().parent(id, parent, actor, "mcp");
      return text(`child of #${parent} — ${formatCardBrief(card)}`);
    }),
  );

  server.registerTool(
    "kanban_unparent",
    {
      title: "Clear parent",
      description:
        "Make card `id` a top-level card again. A no-op when it has no parent.",
      inputSchema: { id: cardIdSchema },
    },
    safe(async ({ id }) => {
      const { card } = await write().unparent(id, actor, "mcp");
      return text(`now top-level — ${formatCardBrief(card)}`);
    }),
  );

  server.registerTool(
    "kanban_note_add",
    {
      title: "Add note",
      description:
        "Attach a remark to a card — the place for a document link, e.g. the design doc for the " +
        "requirement. `url` may be an https link or a path to a local file (docs/design.md); the Web UI " +
        "renders local markdown and HTML in place.",
      inputSchema: {
        id: cardIdSchema,
        text: z.string().min(1).describe("The remark itself"),
        url: z
          .string()
          .optional()
          .describe("Document link: https://… or a path to a local file"),
      },
    },
    safe(async ({ id, text: noteText, url }) => {
      const { card } = await write().addNote(
        id,
        { text: noteText, url },
        actor,
        "mcp",
      );
      const note = card.notes[card.notes.length - 1];
      return text(
        `noted #${note?.id ?? "?"} on ${formatCardBrief(card)}` +
          (note?.url ? ` — ${note.url}` : ""),
      );
    }),
  );

  server.registerTool(
    "kanban_note_update",
    {
      title: "Edit note",
      description:
        "Edit a note's text and/or link. The note id is shown by kanban_show; pass url: null to clear the link.",
      inputSchema: {
        id: cardIdSchema,
        noteId: z.number().int().positive().describe("Note id"),
        text: z.string().optional(),
        url: z.string().nullish(),
      },
    },
    safe(async ({ id, noteId, text: noteText, url }) => {
      const { card } = await write().updateNote(
        id,
        noteId,
        { text: noteText, url },
        actor,
        "mcp",
      );
      return text(`updated note #${noteId} on ${formatCardBrief(card)}`);
    }),
  );

  server.registerTool(
    "kanban_note_remove",
    {
      title: "Remove note",
      description:
        "Remove a note from a card. The note id is shown by kanban_show.",
      inputSchema: { id: cardIdSchema, noteId: z.number().int().positive() },
    },
    safe(async ({ id, noteId }) => {
      const { card } = await write().removeNote(id, noteId, actor, "mcp");
      return text(`removed note #${noteId} from ${formatCardBrief(card)}`);
    }),
  );

  /* ------------------------------- resource ----------------------------- */

  server.registerResource(
    "board",
    "kanban://board",
    {
      title: "Kanban board",
      description: "The full board as JSON (someday/todo/doing/review/done).",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await read().board(), null, 2),
        },
      ],
    }),
  );

  return server;
}

/* ------------------------------- internals ------------------------------ */

/** Turns thrown domain errors into `code: message` tool errors. */
function safe<Args>(
  handler: (args: Args) => CallToolResult | Promise<CallToolResult>,
): (args: Args) => Promise<CallToolResult> {
  return async (args: Args): Promise<CallToolResult> => {
    try {
      return await handler(args);
    } catch (error) {
      if (error instanceof KanbanError) {
        return {
          isError: true,
          content: [{ type: "text", text: `${error.code}: ${error.message}` }],
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: "text", text: `error: ${message}` }],
      };
    }
  };
}

function text(body: string): CallToolResult {
  return { content: [{ type: "text", text: body }] };
}

function requireCard(card: Card | null, id: number): Card {
  if (!card) {
    throw new KanbanError("card_not_found", `card ${id} not found`);
  }
  return card;
}
