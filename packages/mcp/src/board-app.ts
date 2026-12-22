import { basename } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CARD_STATES, type Board, type Card } from "@wayblink/kanbanplus-core";

const read = (file: string) =>
  readFileSync(new URL("../app/" + file, import.meta.url), "utf8");
const html = read("board.html")
  .replace("/* BOARD_STYLES */", () => read("board.css"))
  .replace("/* BOARD_SCRIPT */", () => read("board.js"));
// A new renderer needs a new resource identity in hosts that cache app HTML.
const digest = createHash("sha256").update(html).digest("hex").slice(0, 12);
const uri = `ui://using-kanban/board-${digest}.html`;
const mimeType = "text/html;profile=mcp-app";

export const boardAppMetadata = {
  ui: { resourceUri: uri },
  "openai/ui": { entrypoints: [{ type: "thread" }, { type: "global" }] },
};

export function registerBoardApp(server: McpServer): void {
  const resource = (requested: URL) => ({
    contents: [{ uri: requested.href, mimeType, text: html }],
  });
  server.registerResource(
    "using-kanban-board",
    uri,
    { title: "Kanban", mimeType },
    resource,
  );
  // Desktop entrypoint discovery and the active thread may use different MCP
  // processes. Accept cached resource identities from either process.
  server.registerResource(
    "using-kanban-board-revision",
    new ResourceTemplate("ui://using-kanban/board-{revision}.html", {
      list: undefined,
    }),
    { title: "Kanban", mimeType },
    resource,
  );
  server.registerResource(
    "using-kanban-board-legacy",
    "ui://using-kanban/board.html",
    { title: "Kanban", mimeType },
    resource,
  );
}

export function boardAppSnapshot(
  board: Board,
  cards: readonly Card[],
  agent: string,
  project?: string,
  subproject?: string,
  owner?: string,
) {
  const projects = new Set(
    cards.flatMap((card) => (card.project === null ? [] : [card.project])),
  );
  return {
    agent,
    owner: owner ?? null,
    workspaceProject: basename(process.cwd()),
    project: project?.trim().toLowerCase() || null,
    subproject: subproject?.trim().toLowerCase() || null,
    projects: [...projects].sort(),
    cards: CARD_STATES.flatMap((state) =>
      board[state].map(
        ({
          id,
          title,
          parent,
          project,
          subproject,
          assignee,
          reviewer,
          priority,
          updatedAt,
          blockedBy,
        }) => ({
          id,
          title,
          state,
          parent,
          project,
          subproject,
          assignee,
          reviewer,
          priority,
          updatedAt,
          blockedBy,
        }),
      ),
    ),
  };
}
