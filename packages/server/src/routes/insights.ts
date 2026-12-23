import {
  DEFAULT_INSIGHT_DAYS,
  MAX_INSIGHT_DAYS,
  buildInsights,
} from "@wayblink/kanbanplus-core";
import { readRuntimeAgentsSnapshot } from "@wayblink/kanbanplus-telemetry";
import { HttpError, sendJson } from "../http.js";
import type { RequestContext } from "../router.js";

/**
 * `GET /api/insights?days=30&tz=Asia/Shanghai` — the board over time.
 *
 * The aggregate is computed here, not in the browser, because the raw material
 * is the whole event log: `/api/log` is a newest-first window capped at 500
 * rows, and a 90-day question on a busy board would need several pages of it
 * before the first number could be drawn.
 *
 * `tz` is an IANA zone rather than an offset: the same offset means different
 * days in summer and winter, and the client already knows its zone.
 */
export async function getInsights(ctx: RequestContext): Promise<void> {
  const days = parseDays(ctx);
  const timeZone = parseTimeZone(ctx);
  const rawProject = ctx.query.get("project");
  const project =
    rawProject === null || rawProject.trim() === ""
      ? null
      : rawProject.trim().toLowerCase();
  const runtime = readRuntimeAgentsSnapshot(ctx.options.dir);
  const pulseFrom = optionalQuery(ctx, "pulseFrom");
  const pulseTo = optionalQuery(ctx, "pulseTo");
  try {
    const insights = buildInsights({
      events: await ctx.kanban.events(),
      cards: await ctx.kanban.cards(),
      days,
      timeZone,
      project,
      liveAgents: runtime.state === "missing" ? undefined : runtime.agents,
      pulseFrom,
      pulseTo,
    });
    sendJson(ctx.res, 200, insights);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new HttpError(400, "invalid_input", error.message);
    }
    throw error;
  }
}

function optionalQuery(ctx: RequestContext, name: string): string | undefined {
  const value = ctx.query.get(name)?.trim();
  return value ? value : undefined;
}

function parseDays(ctx: RequestContext): number {
  const raw = ctx.query.get("days");
  if (raw === null || raw.trim() === "") return DEFAULT_INSIGHT_DAYS;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_INSIGHT_DAYS) {
    throw new HttpError(
      400,
      "invalid_input",
      `days must be an integer between 1 and ${MAX_INSIGHT_DAYS}`,
    );
  }
  return days;
}

function parseTimeZone(ctx: RequestContext): string {
  const raw = ctx.query.get("tz");
  if (raw === null || raw.trim() === "") return "UTC";
  const timeZone = raw.trim();
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  } catch {
    throw new HttpError(400, "invalid_input", `unknown time zone: ${timeZone}`);
  }
  return timeZone;
}
