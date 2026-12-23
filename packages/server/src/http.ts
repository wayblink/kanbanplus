import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { KanbanError, type KanbanErrorCode } from "@wayblink/kanbanplus-core";

/** An HTTP-level failure (bad JSON, bad actor header, …). */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

const STATUS_BY_CODE: Record<KanbanErrorCode, number> = {
  invalid_input: 400,
  card_not_found: 404,
  // no board in this directory — the client is pointed at the wrong place
  board_not_found: 404,
  invalid_state: 409,
  claim_conflict: 409,
  conflict: 409,
  forbidden: 403,
  revision_conflict: 409,
  internal_error: 500,
};

/**
 * Compress anything above this size. Below it the gzip envelope costs more
 * bytes than it saves, and most API responses (health, one card) are tiny.
 */
export const GZIP_MIN_BYTES = 1024;

/** True when the client's `Accept-Encoding` admits gzip. */
export function acceptsGzip(res: ServerResponse): boolean {
  const header = res.req?.headers["accept-encoding"];
  const value = Array.isArray(header) ? header.join(",") : (header ?? "");
  return /\bgzip\b/i.test(value);
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  if (res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  // The board is the payload that matters: 500 KB+ of JSON over a slow link is
  // seconds of blank columns. Browsers send gzip in `Accept-Encoding` already;
  // answering in kind is nearly free on the server.
  const compress = payload.length >= GZIP_MIN_BYTES && acceptsGzip(res);
  const bytes = compress ? gzipSync(payload) : payload;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": bytes.length,
    Vary: "Accept-Encoding",
    ...(compress ? { "Content-Encoding": "gzip" } : {}),
  });
  res.end(bytes);
}

export function sendNoContent(res: ServerResponse): void {
  if (res.writableEnded) return;
  res.writeHead(204);
  res.end();
}

export function sendHttpError(res: ServerResponse, error: HttpError): void {
  sendJson(res, error.status, {
    error: { code: error.code, message: error.message },
  });
}

/** Maps domain + HTTP errors onto a stable JSON error envelope. */
export function sendFailure(res: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) {
    sendHttpError(res, error);
    return;
  }
  if (error instanceof KanbanError) {
    sendJson(res, STATUS_BY_CODE[error.code], {
      error: { code: error.code, message: error.message },
    });
    return;
  }
  const message = error instanceof Error ? error.message : "unexpected error";
  sendJson(res, 500, { error: { code: "internal_error", message } });
}

const MAX_BODY_BYTES = 1_000_000;

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) {
      throw new HttpError(
        413,
        "payload_too_large",
        `body exceeds ${maxBytes} bytes`,
      );
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;

  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "invalid_json", "request body is not valid JSON");
  }
}

/** Reads the request body as an object, for handlers that need named fields. */
export function readBodyObject(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      400,
      "invalid_json",
      "request body must be a JSON object",
    );
  }
  return body as Record<string, unknown>;
}

export function setCorsHeaders(res: ServerResponse, origin: string): void {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PATCH, DELETE, OPTIONS",
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Actor-Name, X-Actor-Type, X-Source, If-Match",
  );
  res.setHeader("Access-Control-Expose-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
}

/**
 * `If-Match: 3` / `If-Match: "3"` / `If-Match: W/"3"` → 3.
 *
 * A missing header means "no precondition". A header that is present but
 * malformed is different: it is an explicit condition the server could not
 * understand, so it is refused with 400 rather than silently dropped (which
 * would turn a guarded delete into an unconditional one).
 */
export function parseIfMatch(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = /^(?:W\/)?(?:"(\d+)"|(\d+))$/.exec(value.trim());
  const raw = match?.[1] ?? match?.[2];
  const revision = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(revision) || revision <= 0) {
    throw new HttpError(
      400,
      "invalid_input",
      'If-Match must be a positive integer revision (for example 3, "3", or W/"3")',
    );
  }
  return revision;
}
