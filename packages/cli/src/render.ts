import type {
  Board,
  Card,
  Event,
  ProjectSummary,
} from "@wayblink/kanbanplus-core";
import {
  childProgress,
  compareByPriority,
  isInPlay,
  onRadar,
  sanitizeTerminalBlock,
  sanitizeTerminalText,
} from "@wayblink/kanbanplus-core";

/**
 * Text rendering for the terminal: compact, greppable, one fact per line.
 * (Each front door formats for its own medium — the Web UI and MCP server
 * have their own renderers.)
 *
 * Every field that came from a card goes through `sanitizeTerminalText` first.
 * Card text is written by whoever ran `ukb add`/`edit`/`note` — any agent, and
 * any human — and this module is where it meets a terminal. Sanitizing happens
 * here and only here: `--json`, the Web UI and the event log keep the raw text.
 * Fields are treated as single-line except `body`, which is split before
 * sanitizing so its own line structure survives.
 */

/**
 * The priority, printed only when it is not the default.
 *
 * `normal` is silent so the common case stays quiet and the word means
 * something when it appears. One style for all three — a bare word — because a
 * line already carries `[state]`, `@assignee` and `project:` markers, and a
 * fourth visual dialect would be one more thing to learn.
 */
function priorityMarker(card: Card): string | null {
  return card.priority === "normal" ? null : card.priority;
}

/**
 * Hierarchy markers: `⤷#38` names the umbrella a card belongs to, `▸4/6` is an
 * umbrella's derived progress. Distinct from `blocked-by:` / `blocks:` on
 * purpose — composition and order are different questions, and a reader who
 * confuses them would think an epic blocks its own children.
 *
 * `byId` must be able to resolve every child for the progress to be printed as
 * `done/total`; a partial index degrades to the bare count rather than a number
 * that quietly undercounts. A mutation reply (no index) shows the bare count.
 */
function hierarchyMarkers(
  card: Card,
  byId?: ReadonlyMap<number, Card>,
): string[] {
  const parts: string[] = [];
  if (card.parent !== null) parts.push(`⤷#${card.parent}`);
  if (card.children.length > 0) {
    const resolved =
      byId === undefined
        ? []
        : card.children
            .map((id) => byId.get(id))
            .filter((child): child is Card => child !== undefined);
    parts.push(
      resolved.length === card.children.length
        ? `▸${childProgress(resolved).done}/${card.children.length}`
        : `▸${card.children.length}`,
    );
  }
  return parts;
}

/**
 * A card's scope as one token: `project` or `project/subproject`.
 *
 * Every door prints the same spelling, so a reader can move a scope between
 * the CLI, the overlay and the card badge without translating it.
 */
export function cardScope(
  card: Pick<Card, "project" | "subproject">,
): string | null {
  if (!card.project) return null;
  return card.subproject ? `${card.project}/${card.subproject}` : card.project;
}

export function formatCardBrief(
  card: Card,
  byId?: ReadonlyMap<number, Card>,
): string {
  const parts = [
    `#${card.id} [${card.state}]`,
    sanitizeTerminalText(card.title),
  ];
  const priority = priorityMarker(card);
  if (priority) parts.push(priority);
  if (card.assignee) parts.push(`@${sanitizeTerminalText(card.assignee)}`);
  if (card.reviewer)
    parts.push(`reviewer:${sanitizeTerminalText(card.reviewer)}`);
  const scope = cardScope(card);
  if (scope) parts.push(`project:${sanitizeTerminalText(scope)}`);
  if (card.blockedBy.length > 0)
    parts.push(`blocked-by:${card.blockedBy.join(",")}`);
  if (card.blocks.length > 0) parts.push(`blocks:${card.blocks.join(",")}`);
  parts.push(...hierarchyMarkers(card, byId));
  if (card.mergedInto !== null) parts.push(`⇢#${card.mergedInto}`);
  if (card.notes.length > 0) parts.push(`notes:${card.notes.length}`);
  return parts.join(" ");
}

/**
 * `ukb list` — every project on the board with its card counts.
 *
 * Ordering is the caller's: `Kanban.projectSummary()` sorts (named projects
 * alphabetically, the no-project bucket last), and this renderer prints what it
 * is handed so it stays a pure function of its argument.
 *
 * The counts include `done` so the numbers reconcile against the whole board
 * rather than only open work, and the no-project bucket is printed as
 * `(none)` rather than omitted: those cards exist, and an operator filtering by
 * project needs to know they will never match one.
 */
export function formatProjects(
  summaries: readonly ProjectSummary[],
  hints?: CommandHints,
): string {
  const prefix = commandPrefix(hints);
  const repeatable = canRepeatCommands(hints);
  if (summaries.length === 0) {
    return repeatable
      ? `no projects yet — ukb ${prefix}add "<title>" --project <slug>`
      : `no projects yet — add "<title>" --project <slug> using the current connection options`;
  }
  const label = (summary: ProjectSummary): string =>
    summary.project === null ? "(none)" : sanitizeTerminalText(summary.project);
  const width = summaries.reduce(
    (widest, summary) => Math.max(widest, label(summary).length),
    0,
  );
  const lines = [`projects (${summaries.length}):`];
  for (const summary of summaries) {
    const counts = [
      `${summary.doing} doing`,
      `${summary.review} review`,
      `${summary.todo} todo`,
      `${summary.someday} someday`,
      `${summary.done} done`,
    ].join(" · ");
    lines.push(`  ${label(summary).padEnd(width)}  ${counts}`);
  }
  lines.push("");
  lines.push(
    repeatable
      ? `ukb ${prefix}board --project <slug>   see one project`
      : "use the current connection options with --project <slug> to see one project",
  );
  return lines.join("\n");
}

export function formatBoard(
  board: Board,
  projects: readonly string[] = [],
  index?: ReadonlyMap<number, Card>,
): string {
  const columns: [string, readonly Card[]][] = [
    ["someday", board.someday],
    ["todo", board.todo],
    ["doing", board.doing],
    ["review", board.review],
    ["done", board.done],
  ];
  // `index` is the full board when `board` is a project slice: progress must
  // count every child, including one in another project, or `▸` undercounts.
  // Without it, the slice's own cards are all we can resolve.
  const byId = index === undefined ? new Map<number, Card>() : new Map(index);
  if (index === undefined) {
    for (const [, cards] of columns) {
      for (const card of cards) byId.set(card.id, card);
    }
  }
  const lines: string[] = [];
  for (const [name, cards] of columns) {
    lines.push(`${name} (${cards.length}):`);
    if (cards.length === 0) {
      lines.push("  (empty)");
      continue;
    }
    // Priority order within the column. The column itself is already the
    // primary grouping, and `someday` is printed first so the shelves read as
    // a separate area rather than the top of the to-do list.
    for (const card of [...cards].sort(compareByPriority)) {
      lines.push(`  ${formatCardBrief(card, byId)}`);
    }
  }
  if (projects.length > 0) {
    lines.push("");
    lines.push(`projects: ${projects.join(", ")}`);
  }
  return lines.join("\n");
}

function countCards(count: number, adjective = ""): string {
  const noun = adjective === "" ? "card" : `${adjective} card`;
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/**
 * Quote a value for the copy-pasteable `next:` commands. Bare slugs stay bare;
 * spaces, quotes, `$`, backticks and other shell syntax go inside single
 * quotes, with an embedded quote closed, escaped, and reopened.
 */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Non-secret board selectors a caller passed explicitly. Hints repeat these
 * so a copied command reaches the same board; credentials such as `--token`
 * are deliberately not representable here and can never be echoed.
 */
export interface CommandHints {
  readonly dir?: string | undefined;
  readonly server?: string | undefined;
  readonly storage?: string | undefined;
  /**
   * The connection was chosen with a credential-bearing flag (`--pg-url`) that
   * must never be echoed. Renderers then print prose guidance instead of
   * executable `ukb` commands, which would otherwise point at whichever board
   * happens to be the machine default.
   */
  readonly secretConnection?: boolean | undefined;
}

/**
 * `--name value`, or `--name=value` when the value would otherwise parse as
 * another flag (`--project -scratch` gives `project` no value at all).
 */
function flagArg(name: string, value: string): string {
  const safe = sanitizeTerminalText(value);
  const quoted = shellQuote(safe);
  return safe.startsWith("-") ? `--${name}=${quoted}` : `--${name} ${quoted}`;
}

/** Shell-ready leading arguments for commands that must hit the same board. */
function commandPrefix(hints: CommandHints | undefined): string {
  const parts: string[] = [];
  if (hints?.dir !== undefined) parts.push(flagArg("dir", hints.dir));
  if (hints?.server !== undefined) parts.push(flagArg("server", hints.server));
  if (hints?.storage !== undefined)
    parts.push(flagArg("storage", hints.storage));
  return parts.length === 0 ? "" : `${parts.join(" ")} `;
}

/**
 * A selector value is only safe to replay in an executable command when the
 * terminal will print it exactly as selected. `sanitizeTerminalText` removes
 * control characters (including C1 and bidi overrides), so anything it would
 * rewrite falls back to prose guidance: an executable command built from the
 * rewritten value could silently target a different board.
 */
function survivesTerminalSanitizing(value: string | undefined): boolean {
  return value === undefined || sanitizeTerminalText(value) === value;
}

/** Whether hints may name executable `ukb` commands at all. */
function canRepeatCommands(hints: CommandHints | undefined): boolean {
  if (hints?.secretConnection === true) return false;
  return [hints?.dir, hints?.server, hints?.storage].every(
    survivesTerminalSanitizing,
  );
}

/**
 * What `hidden` counts, spelled out once: every open state is counted on the
 * whole board, but `someday` only inside the project in view, and finished
 * cards are never part of the number.
 */
function hiddenScopeNote(label: string | null): string {
  return label === null
    ? "counted: todo/doing/review everywhere, all someday; done not counted"
    : `counted: todo/doing/review everywhere, someday in ${label} only; done and other projects' someday not counted`;
}

/** What the claim view knows about the rest of the board, for its hint line. */
interface MineHiddenContext {
  readonly allCards: readonly Card[];
  /**
   * Project named in the hidden breakdown: the explicit `--project`, else the
   * cwd-inferred project. `null` means no project context is known.
   */
  readonly project?: string | null;
  /** The subproject filter the view applied, if any. */
  readonly subproject?: string | null;
}

/**
 * `ukb mine` — the claim view for concurrent work. Every view that filters the
 * board has to say what it filtered out; counting done cards as "hidden" would
 * drown the useful numbers, so the count covers other open work and the parked
 * cards in the project at hand.
 */
function mineHiddenLine(
  cards: readonly Card[],
  actor: string,
  context: MineHiddenContext,
  hints: CommandHints | undefined,
): string {
  const prefix = commandPrefix(hints);
  const repeatable = canRepeatCommands(hints);
  const shown = new Set(cards.map((card) => card.id));
  const project = context.project ?? null;
  const subproject = context.subproject ?? null;
  const label = project === null ? null : sanitizeTerminalText(project);
  const scopeLabel =
    label === null
      ? null
      : subproject === null
        ? label
        : `${label}/${sanitizeTerminalText(subproject)}`;
  const inScope = (card: Card): boolean =>
    project === null
      ? true
      : card.project === project &&
        (subproject === null || card.subproject === subproject);
  const hiddenOpen = context.allCards.filter(
    (card) => onRadar(card.state) && !shown.has(card.id),
  );
  const hiddenSomeday = context.allCards.filter(
    (card) => card.state === "someday" && inScope(card) && !shown.has(card.id),
  ).length;
  const total = hiddenOpen.length + hiddenSomeday;
  const unowned = hiddenOpen.filter((card) => card.assignee === null);
  const unownedHere = unowned.filter((card) => inScope(card)).length;
  const unownedElsewhere = unowned.length - unownedHere;
  // A todo card assigned to you is not claimed work: it is hidden from the
  // claim view and counted here, never listed with a "claim this" suggestion.
  const yourTodo = hiddenOpen.filter(
    (card) => card.assignee === actor && card.state === "todo",
  );
  const yourTodoHere = yourTodo.filter((card) => inScope(card)).length;
  const yourTodoElsewhere = yourTodo.length - yourTodoHere;
  const yourInPlay = hiddenOpen.filter(
    (card) => card.assignee === actor && isInPlay(card.state),
  );
  const yourInPlayHere = yourInPlay.filter((card) => inScope(card)).length;
  const yourInPlayElsewhere = yourInPlay.length - yourInPlayHere;
  const others = hiddenOpen.filter(
    (card) => card.assignee !== null && card.assignee !== actor,
  ).length;

  const parts: string[] = [];
  if (label !== null) {
    if (unownedHere > 0) {
      parts.push(`${countCards(unownedHere, "unowned open")} in ${label}`);
    }
    if (unownedElsewhere > 0) {
      parts.push(`${countCards(unownedElsewhere, "unowned open")} elsewhere`);
    }
    if (yourTodoHere > 0) {
      parts.push(
        `${countCards(yourTodoHere, "todo")} assigned to you in ${label}`,
      );
    }
    if (yourTodoElsewhere > 0) {
      parts.push(
        `${countCards(yourTodoElsewhere, "todo")} assigned to you elsewhere`,
      );
    }
    if (yourInPlayHere > 0) {
      parts.push(
        `${countCards(yourInPlayHere, "in-play")} assigned to you in ${label} outside this view`,
      );
    }
    if (yourInPlayElsewhere > 0) {
      parts.push(
        `${countCards(yourInPlayElsewhere, "open")} assigned to you elsewhere`,
      );
    }
  } else {
    if (unowned.length > 0) {
      parts.push(countCards(unowned.length, "unowned open"));
    }
    if (yourTodoHere > 0) {
      parts.push(`${countCards(yourTodoHere, "todo")} assigned to you`);
    }
    if (yourInPlayHere > 0) {
      parts.push(
        `${countCards(yourInPlayHere, "in-play")} assigned to you outside this view`,
      );
    }
  }
  if (others > 0) {
    parts.push(`${countCards(others, "open")} assigned to others`);
  }
  if (hiddenSomeday > 0) {
    parts.push(
      `${countCards(hiddenSomeday, "someday")}${label === null ? "" : ` in ${label}`}`,
    );
  }

  const outside = hiddenOpen.filter((card) => !inScope(card)).length;
  const commands: string[] = [];
  if (!repeatable) {
    commands.push(
      label === null
        ? "use the current connection options to see every card or the per-project counts"
        : `use the current connection options to see every state in ${label}${outside > 0 ? " or the whole board" : ""}`,
    );
  } else if (label === null) {
    commands.push(
      `ukb ${prefix}board — every card`,
      `ukb ${prefix}list — project counts`,
    );
  } else {
    commands.push(
      `ukb ${prefix}board ${flagArg("project", label)} — every state`,
    );
    if (outside > 0) commands.push(`ukb ${prefix}board — every card`);
  }
  const detail =
    parts.length === 0
      ? ""
      : ` (${parts.join(", ")}; ${hiddenScopeNote(scopeLabel)})`;
  return `hidden: ${countCards(total)} not shown${detail} — next: ${commands.join("; ")}`;
}

/** `ukb` in a project: its open work, not someone's assignment list. */
export interface ProjectOpenView {
  readonly project: string;
  readonly allCards: readonly Card[];
  readonly subproject?: string | null;
  readonly byId?: ReadonlyMap<number, Card>;
  /** Explicit non-secret board selectors to repeat in hint commands. */
  readonly hints?: CommandHints | undefined;
}

export function formatProjectOpen(view: ProjectOpenView): string {
  const { project, allCards, subproject = null, byId, hints } = view;
  const label = sanitizeTerminalText(project);
  const prefix = commandPrefix(hints);
  const repeatable = canRepeatCommands(hints);
  const cards = allCards.filter(
    (card) =>
      card.project === project &&
      onRadar(card.state) &&
      (subproject === null || card.subproject === subproject),
  );
  const shown = new Set(cards.map((card) => card.id));
  const hiddenOpen = allCards.filter(
    (card) => onRadar(card.state) && !shown.has(card.id),
  );
  const otherProjectsOpen = hiddenOpen.filter(
    (card) => card.project !== project,
  ).length;
  const sameProjectOpen = hiddenOpen.length - otherProjectsOpen;
  const hiddenSomeday = allCards.filter(
    (card) =>
      card.state === "someday" &&
      card.project === project &&
      !shown.has(card.id),
  ).length;
  const total = hiddenOpen.length + hiddenSomeday;

  const parts: string[] = [];
  if (subproject !== null) {
    if (sameProjectOpen > 0) {
      parts.push(
        `${countCards(sameProjectOpen, "open")} in other subprojects of ${label}`,
      );
    }
  } else if (sameProjectOpen > 0) {
    parts.push(
      `${countCards(sameProjectOpen, "open")} in ${label} outside this view`,
    );
  }
  if (otherProjectsOpen > 0) {
    parts.push(
      `${countCards(otherProjectsOpen, "open")} in other projects or untagged`,
    );
  }
  if (hiddenSomeday > 0) {
    parts.push(`${countCards(hiddenSomeday, "someday")} in ${label}`);
  }
  const commands: string[] = [];
  if (!repeatable) {
    commands.push(
      otherProjectsOpen > 0
        ? `use the current connection options to see project counts or every state in ${label}, including someday`
        : `use the current connection options to see every state in ${label}, including someday`,
    );
  } else {
    if (otherProjectsOpen > 0) {
      commands.push(`ukb ${prefix}list — project counts`);
    }
    commands.push(
      `ukb ${prefix}board ${flagArg("project", label)} — every state, including someday`,
    );
  }
  const detail =
    parts.length === 0
      ? ""
      : ` (${parts.join(", ")}; ${hiddenScopeNote(label)})`;
  const hiddenLine = `hidden: ${countCards(total)} not shown${detail} — next: ${commands.join("; ")}`;

  if (cards.length === 0) {
    const addHint = `add "<title>" ${flagArg("project", label)}`;
    return [
      `no open cards in ${label} (todo, doing, review).`,
      "",
      hiddenLine,
      "",
      repeatable
        ? `next: ukb ${prefix}${addHint} — or ukb ${prefix}list to pick another project`
        : `next: ${addHint} with the current connection options — or list the projects with the same options`,
    ].join("\n");
  }

  const lines = [`project ${label} — open cards (${cards.length}):`];
  for (const state of ["todo", "doing", "review"] as const) {
    const column = cards
      .filter((card) => card.state === state)
      .sort(compareByPriority);
    lines.push(`${state} (${column.length}):`);
    if (column.length === 0) lines.push("  (empty)");
    else {
      for (const card of column) {
        lines.push(`  ${formatCardBrief(card, byId)}`);
      }
    }
  }
  lines.push("", hiddenLine, "");
  const claimable = cards
    .filter((card) => card.state === "todo")
    .sort(compareByPriority);
  if (claimable.length > 0) {
    const id = claimable[0]?.id;
    lines.push(
      repeatable
        ? `next: claim a todo card before working it — ukb ${prefix}claim ${id} — then ukb ${prefix}show ${id} for the details`
        : `next: claim todo card #${id} with the current connection options, then show #${id} for the details`,
    );
  } else {
    lines.push(
      repeatable
        ? `next: finish what is in progress, then ukb ${prefix}review <id>`
        : "next: finish what is in progress, then review <id> with the current connection options",
    );
  }
  return lines.join("\n");
}

/** The `ukb mine` output: claimed work plus an explicit call to act. */
export function formatMine(
  cards: readonly Card[],
  actor: string,
  byId?: ReadonlyMap<number, Card>,
  hidden?: MineHiddenContext,
  hints?: CommandHints,
): string {
  const prefix = commandPrefix(hints);
  const repeatable = canRepeatCommands(hints);
  // Defense in depth: the claim view lists only work in play even if a caller
  // hands it the unfiltered board. A todo card has not been claimed yet.
  const claimed = cards.filter((card) => isInPlay(card.state));
  const hiddenLine =
    hidden === undefined ? null : mineHiddenLine(claimed, actor, hidden, hints);
  if (claimed.length === 0) {
    const lines = [`no cards in doing/review assigned to ${actor}.`];
    if (hiddenLine !== null) lines.push("", hiddenLine);
    lines.push(
      "",
      repeatable
        ? `ukb ${prefix}board — see the whole board`
        : "use the current connection options to see the whole board",
    );
    return lines.join("\n");
  }
  const lines = [`claimed by ${actor} (${claimed.length}):`, ""];
  for (const card of [...claimed].sort(compareByPriority)) {
    lines.push(`  ${formatCardBrief(card, byId)}`);
  }
  lines.push("");
  if (hiddenLine !== null) lines.push(hiddenLine, "");
  lines.push(
    repeatable
      ? `next: finish what is in progress, then ukb ${prefix}review <id>`
      : "next: finish what is in progress, then review <id> with the current connection options",
  );
  return lines.join("\n");
}

/**
 * What a card's place in the hierarchy looks like when you open it: the
 * umbrella it belongs to, and its own children with a derived progress line.
 * The caller resolves the related cards, because only it holds the projection.
 */
export interface CardHierarchy {
  readonly parent: Card | null;
  readonly children: readonly Card[];
  /** The card this one was merged into, resolved when available. */
  readonly mergedInto?: Card | null;
  /** Cards merged into this one. */
  readonly mergedFrom?: readonly Card[];
}

/**
 * `parent:` reads as `#id title`, or just `#id` when the caller passed no
 * resolved parent card, or `—` for a top-level card.
 */
function parentLabel(card: Card, parent: Card | null): string {
  if (parent) return `#${parent.id} ${sanitizeTerminalText(parent.title)}`;
  return card.parent === null ? "—" : `#${card.parent}`;
}

export function formatCard(
  card: Card,
  events: readonly Event[],
  hierarchy?: CardHierarchy,
): string {
  const lines = [
    `#${card.id} ${sanitizeTerminalText(card.title)} [${card.state}]`,
    `assignee: ${sanitizeTerminalText(card.assignee ?? "—")}`,
    `reviewer: ${sanitizeTerminalText(card.reviewer ?? "—")}`,
    `project: ${sanitizeTerminalText(cardScope(card) ?? "—")}`,
    `priority: ${card.priority}`,
    `blocked by: ${card.blockedBy.length > 0 ? card.blockedBy.map((id) => `#${id}`).join(", ") : "—"}`,
    `blocks: ${card.blocks.length > 0 ? card.blocks.map((id) => `#${id}`).join(", ") : "—"}`,
    `parent: ${parentLabel(card, hierarchy?.parent ?? null)}`,
    ...(card.mergedInto !== null
      ? [
          `merged into: #${card.mergedInto}${hierarchy?.mergedInto ? ` ${sanitizeTerminalText(hierarchy.mergedInto.title)}` : ""}`,
        ]
      : []),
    `created by: ${sanitizeTerminalText(card.createdBy)} · revision ${card.revision} · updated ${card.updatedAt}`,
  ];
  const children = hierarchy?.children ?? [];
  if (children.length > 0) {
    const { done } = childProgress(children);
    const byState = new Map<string, number>();
    for (const child of children) {
      byState.set(child.state, (byState.get(child.state) ?? 0) + 1);
    }
    // Fixed order so the breakdown does not depend on which child was added
    // first; matches the panel's read order.
    const counts = ["doing", "todo", "review", "someday", "done"]
      .map((state) => [state, byState.get(state) ?? 0] as const)
      .filter(([, count]) => count > 0)
      .map(([state, count]) => `${count} ${state}`)
      .join(" · ");
    lines.push(`children: ${done}/${children.length} (${counts})`);
    for (const child of [...children].sort(compareByPriority)) {
      lines.push(
        `  #${child.id} [${child.state}] ${sanitizeTerminalText(child.title)}`,
      );
    }
  }
  if ((hierarchy?.mergedFrom ?? []).length > 0) {
    lines.push(
      `merged from: ${(hierarchy?.mergedFrom ?? [])
        .map((entry) => `#${entry.id} ${sanitizeTerminalText(entry.title)}`)
        .join(", ")}`,
    );
  }
  if (card.body) {
    lines.push(
      "body:",
      ...sanitizeTerminalBlock(card.body).map((bodyLine) => `  ${bodyLine}`),
    );
  }
  if (card.notes.length > 0) {
    lines.push("notes:");
    for (const note of card.notes) {
      lines.push(
        `  #${note.id} ${sanitizeTerminalText(note.text)}${note.url ? ` — ${sanitizeTerminalText(note.url)}` : ""} (${sanitizeTerminalText(note.createdBy)}, ${note.createdAt})`,
      );
    }
  }
  if (events.length > 0) {
    lines.push("history:");
    for (const event of events) {
      lines.push(`  ${event.id}. ${event.ts} ${describeEvent(event)}`);
    }
  }
  return lines.join("\n");
}

function describeEvent(event: Event): string {
  const who = sanitizeTerminalText(
    `${event.actor.type}/${event.actor.name} via ${event.source}`,
  );
  switch (event.type) {
    case "card.created":
      return `created by ${who}`;
    case "card.updated":
      return `edited by ${who}`;
    case "card.moved": {
      const payload = event.payload as {
        from?: string;
        to?: string;
        action?: string;
      };
      return `${payload.action ?? "moved"} ${payload.from ?? "?"}→${payload.to ?? "?"} by ${who}`;
    }
    case "card.deleted":
      return `deleted by ${who}`;
    case "card.merged":
      return `merged into #${(event.payload as { into?: number }).into ?? "?"} by ${who}`;
    case "card.dependency_added":
      return `blocked on #${(event.payload as { blockedBy?: number }).blockedBy ?? "?"} by ${who}`;
    case "card.dependency_removed":
      return `unblocked from #${(event.payload as { blockedBy?: number }).blockedBy ?? "?"} by ${who}`;
    case "card.note_added":
      return `added a note by ${who}`;
    case "card.note_updated":
      return `edited a note by ${who}`;
    case "card.note_removed":
      return `removed note #${(event.payload as { note?: number }).note ?? "?"} by ${who}`;
    default:
      return `${event.type} by ${who}`;
  }
}

export function formatMutation(card: Card, verb: string): string {
  return `${verb} ${formatCardBrief(card)}`;
}
