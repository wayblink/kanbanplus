const CARD_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "integer" },
    title: { type: "string" },
    body: { type: ["string", "null"] },
    state: {
      type: "string",
      enum: ["someday", "todo", "doing", "review", "done"],
    },
    assignee: { type: ["string", "null"] },
    reviewer: { type: ["string", "null"] },
    subproject: {
      type: ["string", "null"],
      description:
        "direction inside the project — by convention the project is the repository name",
    },
    blockedBy: {
      type: "array",
      items: { type: "integer" },
      description: "upstream — the cards this one waits on",
    },
    blocks: {
      type: "array",
      items: { type: "integer" },
      description: "downstream — the cards waiting on this one",
    },
    parent: {
      type: ["integer", "null"],
      description:
        "the umbrella this card is part of, or null. One level only — see /api/cards/{id}/parent",
    },
    children: {
      type: "array",
      items: { type: "integer" },
      description: "the parts this card is composed of, if it is an umbrella",
    },
    notes: { type: "array", items: { $ref: "#/components/schemas/CardNote" } },
    createdBy: { type: "string" },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
    revision: { type: "integer" },
  },
} as const;

const CARD_NOTE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "integer", description: "the card.note_added event id" },
    text: { type: "string" },
    url: {
      type: ["string", "null"],
      description:
        "document link — https://… or a path to a local file the UI renders",
    },
    createdBy: { type: "string" },
    createdAt: { type: "string", format: "date-time" },
  },
} as const;

const ERROR_SCHEMA = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: {
          type: "string",
          enum: [
            "invalid_input",
            "card_not_found",
            "invalid_state",
            "claim_conflict",
            "forbidden",
            "revision_conflict",
            "unauthorized",
            "invalid_json",
            "invalid_actor",
            "payload_too_large",
            "not_found",
            "internal_error",
          ],
        },
        message: { type: "string" },
      },
    },
  },
} as const;

function jsonBody(schema: unknown): Record<string, unknown> {
  return {
    required: true,
    content: { "application/json": { schema } },
  };
}

export function openApiSpec(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "using-kanban API",
      version: "0.1.0",
      description:
        "A kanban for agents and the operator who steers them. Board state is event-sourced; " +
        "subscribe to /api/events for live updates. Mutations require a bearer token.",
    },
    servers: [{ url: "/", description: "this server" }],
    components: {
      schemas: {
        Card: CARD_SCHEMA,
        CardNote: CARD_NOTE_SCHEMA,
        Error: ERROR_SCHEMA,
        AddCardInput: {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "string", minLength: 1 },
            body: { type: ["string", "null"] },
            assignee: { type: ["string", "null"] },
            reviewer: { type: ["string", "null"] },
            blockedBy: { type: "array", items: { type: "integer" } },
          },
        },
        EditCardInput: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1 },
            body: { type: ["string", "null"] },
            assignee: { type: ["string", "null"] },
            reviewer: { type: ["string", "null"] },
            expectedRevision: { type: "integer" },
          },
        },
        RelateInput: {
          type: "object",
          required: ["other", "direction"],
          properties: {
            other: {
              type: "integer",
              description: "the card on the other end of the relation",
            },
            direction: {
              type: "string",
              enum: ["upstream", "downstream"],
              description:
                'the side `other` sits on relative to this card — "upstream" makes this card wait on it',
            },
          },
        },
        UnrelateInput: {
          type: "object",
          required: ["other"],
          properties: { other: { type: "integer" } },
        },
        ParentInput: {
          type: "object",
          required: ["parent"],
          properties: {
            parent: {
              type: "integer",
              description:
                "the umbrella card this one is a part of. One level only. The two ends move together: a part cannot be in doing/review unless the umbrella is in doing, and an umbrella cannot be reviewed or done until every part is done",
            },
          },
        },
        AddNoteInput: {
          type: "object",
          required: ["text"],
          properties: {
            text: { type: "string", minLength: 1 },
            url: {
              type: ["string", "null"],
              description: "document link — https://… or a local file path",
            },
          },
        },
        UpdateNoteInput: {
          type: "object",
          properties: {
            text: { type: "string", minLength: 1 },
            url: { type: ["string", "null"], description: "null clears it" },
          },
        },
        MoveInput: {
          type: "object",
          required: ["to"],
          properties: {
            to: {
              type: "string",
              enum: ["someday", "todo", "doing", "review", "done"],
            },
            expectedRevision: { type: "integer" },
          },
        },
        BlockInput: {
          type: "object",
          required: ["blockedBy"],
          properties: { blockedBy: { type: "integer" } },
        },
      },
    },
    paths: {
      "/healthz": {
        get: {
          summary: "Liveness probe",
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/me": {
        get: {
          summary:
            "Current actor, the machine's owner, storage info, and column counts",
          responses: { "200": { description: "identity and counts" } },
        },
      },
      "/api/board": {
        get: {
          summary: "Full board grouped into columns",
          responses: { "200": { description: "board" } },
        },
      },
      "/api/insights": {
        get: {
          summary: "The board over time — throughput, flow, aging, cycle time",
          parameters: [
            {
              name: "days",
              in: "query",
              schema: { type: "integer", minimum: 1, maximum: 365 },
              description: "window length in days, ending today (default 30)",
            },
            {
              name: "tz",
              in: "query",
              schema: { type: "string" },
              description:
                "IANA time zone used to cut days, e.g. Asia/Shanghai (default UTC)",
            },
          ],
          responses: {
            "200": {
              description:
                "{ days, from, to, series, states, projects, previous, aging, cycle, live, last24h, runtimeSeries }",
            },
          },
        },
      },
      "/api/log": {
        get: {
          summary: "The event log, newest first — the audit view",
          parameters: [
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", minimum: 1, maximum: 500 },
              description: "how many events to return (default 100)",
            },
            {
              name: "before",
              in: "query",
              schema: { type: "integer" },
              description:
                "event id cursor — return events older than this one",
            },
            {
              name: "project",
              in: "query",
              schema: { type: "string" },
              description: "only events that touched a card in this project",
            },
          ],
          responses: {
            "200": {
              description:
                "{ events, hasMore, total } — events are newest first and each carries its attributed project; total is the size of the filtered log",
            },
          },
        },
      },
      "/api/cards": {
        get: {
          summary: "List cards",
          parameters: [
            {
              name: "state",
              in: "query",
              schema: {
                type: "string",
                enum: ["open", "someday", "todo", "doing", "review", "done"],
              },
            },
            {
              name: "assignee",
              in: "query",
              schema: { type: "string" },
              description: 'actor name or "me"',
            },
            {
              name: "reviewer",
              in: "query",
              schema: { type: "string" },
              description: 'actor name or "me"',
            },
            {
              name: "q",
              in: "query",
              schema: { type: "string" },
              description: "case-insensitive title/body search",
            },
          ],
          responses: { "200": { description: "cards" } },
        },
        post: {
          summary: "Create a card in todo",
          requestBody: jsonBody({ $ref: "#/components/schemas/AddCardInput" }),
          responses: {
            "201": { description: "created" },
            "400": { description: "invalid input" },
          },
        },
      },
      "/api/cards/{id}": {
        get: {
          summary: "Card detail with event history",
          responses: {
            "200": { description: "card" },
            "404": { description: "not found" },
          },
        },
        patch: {
          summary: "Edit card fields (creator or assignee)",
          requestBody: jsonBody({ $ref: "#/components/schemas/EditCardInput" }),
          responses: {
            "200": { description: "updated" },
            "403": { description: "forbidden" },
          },
        },
        delete: {
          summary: "Delete a card (creator only)",
          parameters: [
            {
              name: "If-Match",
              in: "header",
              required: false,
              schema: { type: "string" },
              description:
                'positive integer revision, optionally quoted or weak: 3, "3", or W/"3"',
            },
            {
              name: "expectedRevision",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1 },
              description:
                "positive integer revision; the body field of the same name is also accepted",
            },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    expectedRevision: { type: "integer", minimum: 1 },
                  },
                },
              },
            },
          },
          responses: {
            "204": { description: "deleted" },
            "400": {
              description:
                "explicit but invalid expectedRevision or If-Match; nothing was deleted",
            },
            "403": { description: "forbidden" },
            "409": {
              description:
                "revision_conflict — the card changed or was deleted since the supplied revision",
            },
          },
        },
      },
      "/api/cards/{id}/history": {
        get: {
          summary: "Event history for a card",
          responses: { "200": { description: "events" } },
        },
      },
      "/api/cards/{id}/claim": {
        post: {
          summary: "todo → doing, assigned to the actor",
          responses: {
            "200": { description: "claimed" },
            "409": { description: "conflict" },
          },
        },
      },
      "/api/cards/{id}/review": {
        post: {
          summary: "→ review",
          responses: { "200": { description: "in review" } },
        },
      },
      "/api/cards/{id}/done": {
        post: {
          summary: "→ done (idempotent)",
          responses: { "200": { description: "done" } },
        },
      },
      "/api/cards/{id}/reopen": {
        post: {
          summary: "→ todo",
          responses: { "200": { description: "reopened" } },
        },
      },
      "/api/cards/{id}/move": {
        post: {
          summary: "Move to an arbitrary column",
          requestBody: jsonBody({ $ref: "#/components/schemas/MoveInput" }),
          responses: { "200": { description: "moved" } },
        },
      },
      "/api/cards/{id}/block": {
        post: {
          summary: "Add a dependency",
          requestBody: jsonBody({ $ref: "#/components/schemas/BlockInput" }),
          responses: { "200": { description: "blocked" } },
        },
      },
      "/api/cards/{id}/unblock": {
        post: {
          summary: "Remove a dependency",
          requestBody: jsonBody({ $ref: "#/components/schemas/BlockInput" }),
          responses: { "200": { description: "unblocked" } },
        },
      },
      "/api/cards/{id}/parent": {
        post: {
          summary:
            "Make this card a child of an umbrella — composition, one level",
          requestBody: jsonBody({ $ref: "#/components/schemas/ParentInput" }),
          responses: {
            "200": { description: "child linked" },
            "400": { description: "self-parent or would exceed one level" },
          },
        },
      },
      "/api/cards/{id}/unparent": {
        post: {
          summary: "Make this card top-level again",
          responses: { "200": { description: "parent cleared" } },
        },
      },
      "/api/cards/{id}/relate": {
        post: {
          summary:
            "Relate two cards — upstream/downstream, many-to-many, either side",
          requestBody: jsonBody({ $ref: "#/components/schemas/RelateInput" }),
          responses: {
            "200": { description: "related" },
            "400": { description: "cycle, self-relation, or bad direction" },
          },
        },
      },
      "/api/cards/{id}/unrelate": {
        post: {
          summary: "Remove a relation, whichever way round it runs",
          requestBody: jsonBody({ $ref: "#/components/schemas/UnrelateInput" }),
          responses: { "200": { description: "unrelated" } },
        },
      },
      "/api/cards/{id}/notes": {
        post: {
          summary: "Add a note — a remark with an optional document link",
          requestBody: jsonBody({ $ref: "#/components/schemas/AddNoteInput" }),
          responses: {
            "201": { description: "note added" },
            "400": { description: "invalid input" },
          },
        },
      },
      "/api/cards/{id}/notes/{noteId}": {
        patch: {
          summary: "Edit a note's text and/or link",
          requestBody: jsonBody({
            $ref: "#/components/schemas/UpdateNoteInput",
          }),
          responses: {
            "200": { description: "note updated" },
            "404": { description: "note not on this card" },
          },
        },
        delete: {
          summary: "Remove a note",
          responses: { "204": { description: "removed" } },
        },
      },
      "/api/doc": {
        get: {
          summary:
            "The document behind a note's link — markdown/HTML/text, plus raw bytes with ?raw=1",
          description:
            "Always needs the token: it reads files off this machine. The path " +
            "must resolve inside a --doc-root directory, the store directory, " +
            "or the server's working directory.",
          parameters: [
            {
              name: "path",
              in: "query",
              required: true,
              schema: { type: "string" },
              description: "absolute path, or one relative to an allowed root",
            },
            {
              name: "raw",
              in: "query",
              schema: { type: "string", enum: ["1"] },
              description: "stream the file itself instead of JSON",
            },
          ],
          responses: {
            "200": { description: "document" },
            "403": { description: "path outside the allowed roots" },
            "404": { description: "no such document" },
          },
        },
      },
      "/api/events": {
        get: {
          summary: "SSE stream of board events",
          parameters: [
            {
              name: "since",
              in: "query",
              schema: { type: "integer" },
              description: "backfill after this event id",
            },
          ],
          responses: { "200": { description: "text/event-stream" } },
        },
      },
    },
  };
}
