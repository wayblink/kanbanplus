/* using-kanban — default Web UI
 *
 * Zero dependencies. The pure helpers at the top are exported so they can be
 * unit-tested in node; everything below only runs in a browser.
 */

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

/** How many finished cards a collapsed `done` column shows before "show the rest". */
export const DONE_PREVIEW = 8;

/**
 * Which cards a column renders, and whether it is showing a preview.
 *
 * `done` is history and `someday` is a shelf, so both are previewed by
 * default: on a centralised board either can grow without bound, and rendering
 * all of them pushes the live columns off the screen. The three live columns
 * are never previewed — a long review queue is exactly what someone needs to
 * see.
 */
/**
 * Sanitise the server's runtime series before drawing it. Segments are the
 * contract: a break between them is missing telemetry and must never be joined
 * by a line. A malformed/legacy payload simply draws no runtime line.
 */
export function runtimeSeriesSegments(series) {
  if (!series || !Array.isArray(series.segments)) return [];
  return series.segments
    .map((segment) => {
      if (!Array.isArray(segment)) return [];
      return segment
        .filter(
          (point) =>
            point !== null &&
            typeof point === "object" &&
            Number.isFinite(Date.parse(point.ts)) &&
            Number.isFinite(point.running) &&
            point.running >= 0,
        )
        .map((point) => ({ ts: point.ts, running: point.running }));
    })
    .filter((segment) => segment.length > 0);
}

/**
 * Geometry inputs for the runtime overlay. `peak` is the real observed
 * maximum (0 is a true zero, null means no samples at all) while `scaleMax`
 * is only the divisor used to draw the line; never label `scaleMax` as peak.
 */
export function runtimeSeriesChart(series) {
  const segments = runtimeSeriesSegments(series);
  const points = segments.flat();
  const peak =
    points.length === 0
      ? null
      : Math.max(...points.map((point) => point.running));
  return {
    segments,
    hasTelemetry: points.length > 0,
    peak,
    scaleMax: Math.max(1, peak ?? 0),
  };
}

/** The i18n key for the "no samples" notice, or null when samples exist. */
export function runtimeSeriesNotice(series) {
  return runtimeSeriesChart(series).hasTelemetry
    ? null
    : "insights.pulseRuntimeEmpty";
}

/** The right axis edge is "now" only when the range actually ends now. */
export function pulseAxisEndShowsNow(to, now = Date.now()) {
  const end = Date.parse(to);
  return Number.isFinite(end) && end >= now - 60_000;
}

export function previewCards(cards, columnId, expanded = false) {
  const all = [...cards];
  if (
    (columnId !== "done" && columnId !== "someday") ||
    all.length <= DONE_PREVIEW ||
    expanded
  ) {
    return { cards: all, shown: all.length, hidden: 0, collapsed: false };
  }
  return {
    cards: all.slice(0, DONE_PREVIEW),
    shown: DONE_PREVIEW,
    hidden: all.length - DONE_PREVIEW,
    collapsed: true,
  };
}

// Flow order: the work first, history third-from-last, the shelf last. `someday`
// used to lead the board; parking a card is a rare action, so it belongs at the
// edge instead of in the reading path.
export const COLUMNS = [
  { id: "todo", label: "Todo" },
  { id: "doing", label: "Doing" },
  { id: "review", label: "Review" },
  { id: "done", label: "Done" },
  { id: "someday", label: "Someday" },
];

/**
 * Dropping a card on a column maps to the matching intent verb, not a blind
 * move. `someday` is the exception: there is no intent verb for parking, so it
 * is a `move` with `{ to: "someday" }` — see the drop handler.
 */
const COLUMN_ACTIONS = {
  someday: "move",
  todo: "reopen",
  doing: "claim",
  review: "review",
  done: "done",
};

export function actionForColumn(column) {
  const action = COLUMN_ACTIONS[column];
  if (!action) throw new Error(`unknown column: ${column}`);
  return action;
}

export function filterCards(cards, filter = {}) {
  const q = searchQuery(filter.q);
  const assignee = String(filter.assignee ?? "").trim();
  const reviewer = String(filter.reviewer ?? "").trim();
  const project = String(filter.project ?? "").trim();
  const subproject = String(filter.subproject ?? "").trim();

  return cards.filter((card) => {
    if (assignee && card.assignee !== assignee) return false;
    if (reviewer && card.reviewer !== reviewer) return false;
    if (project && card.project !== project) return false;
    if (subproject && card.subproject !== subproject) return false;
    if (q && !cardHaystack(card).includes(q)) return false;
    return true;
  });
}

/**
 * The needle a text search runs on.
 *
 * Cards are named `#983` everywhere the id is shown, so `#983` is what people
 * type — but the haystack holds the bare number. Dropping a leading `#` (and
 * the whitespace around it) makes both spellings hit the same card.
 */
export function searchQuery(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^#+/, "")
    .toLowerCase();
}

/**
 * The card id in a `#/card/42` hash, or null.
 *
 * The card page is addressed by hash because the UI may be served from any
 * path (a reverse proxy, a file bundle) and a hash link needs no server-side
 * route. Exported so the parser is tested without a DOM.
 */
export function cardIdFromHash(hash) {
  const match = /^#?\/?card\/(\d+)(?:[/?].*)?$/.exec(String(hash ?? ""));
  return match ? Number(match[1]) : null;
}

/** The shareable path of a card. */
export function cardPath(id) {
  return `#/card/${id}`;
}

/**
 * The history state for a card entry.
 *
 * A browser Back followed by Forward re-enters the card without calling
 * `openCard()`, so the origin has to live on that history entry instead of in
 * page state (which leaving the card clears). Existing state is kept.
 */
export function cardHistoryState(previous, origin) {
  return { ...(previous ?? {}), cardReturnHash: origin };
}

/**
 * Where closing the card in this history entry should go.
 *
 * A card opened by a link records its origin on its own entry. A cold link or
 * an older entry has none, and then the current board filters are the only
 * sensible place to land.
 */
export function cardReturnHashFromHistory(historyState, fallback) {
  const origin = historyState?.cardReturnHash;
  return typeof origin === "string" && origin !== "" ? origin : fallback;
}

/**
 * The board hash that carries every active filter.
 *
 * The hash is what makes a filtered board shareable, reloadable, and — more
 * importantly for everyday use — restorable after opening a card. Empty
 * filters are left out so a clean board stays a plain `#/board`.
 */
export function boardFilterHash(filter = {}) {
  const params = new URLSearchParams();
  const project = String(filter.project ?? "");
  for (const key of ["q", "project", "subproject", "assignee", "reviewer"]) {
    // A direction only exists inside a project. Never write an orphan into a
    // shareable link, even if a caller hands us one.
    if (key === "subproject" && project === "") continue;
    const value = String(filter[key] ?? "");
    if (value !== "") params.set(key, value);
  }
  const query = params.toString();
  return query ? `#/board?${query}` : "#/board";
}

/**
 * Where a successful card delete should land.
 *
 * A reloaded card page restores its board origin from history, but a cold
 * start leaves the live board filter empty. Keep a recorded board route
 * intact; other origins still land on the board's current filters.
 */
export function cardDeleteReturnHash(recordedHash, filter = {}) {
  return typeof recordedHash === "string" && recordedHash.startsWith("#/board")
    ? recordedHash
    : boardFilterHash(filter);
}

/**
 * Directions available under the selected project.
 *
 * A subproject is scoped to its repository, so choosing none offers no
 * directions: without a project there is no scope the UI or API can honor.
 */
export function subprojectOptions(cards, project = "") {
  if (!project) return [];
  const names = new Set();
  for (const card of cards) {
    if (!card.subproject || card.project !== project) continue;
    names.add(card.subproject);
  }
  return [...names].sort();
}

/**
 * What a filter <select> should offer, and the value it must keep selected.
 *
 * The URL and the reader's own changes own `state.filter`; rendering only
 * projects it into the control. A selected value that is missing from the
 * fresh options — before the first board read, or after the last card under
 * that slice was deleted — becomes a temporary option instead of being
 * silently cleared.
 */
export function filterSelectView(values, filter = {}, key = "") {
  const selected = String(filter?.[key] ?? "");
  const options = [...values];
  if (selected !== "" && !options.includes(selected)) options.push(selected);
  return { options, selected };
}

/** Everything a text search looks at — the id, notes included, links and all. */
function cardHaystack(card) {
  const notes = (card.notes ?? [])
    .map((note) => `${note.text ?? ""} ${note.url ?? ""}`)
    .join(" ");
  return `${card.id} ${card.title} ${card.body ?? ""} ${notes}`.toLowerCase();
}

/**
 * The gist of a card body, for the board.
 *
 * A board card has room for a hint and no more: the title says what the card
 * is, the excerpt says whether it matters to the reader right now. Three rules
 * keep it readable at card size — markdown noise (`#`, `-`, `**`, fences,
 * link targets) is stripped so it reads as prose, whitespace collapses because
 * bodies are hard-wrapped by whoever wrote them, and the cut lands on a word
 * boundary so the tail is a word and an ellipsis rather than half a word.
 */
export function bodyExcerpt(body, maxChars = 140) {
  const text = String(body ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxChars) return text;
  // Look one character past the limit so a space sitting exactly on the edge
  // still counts as a boundary.
  const cut = text.slice(0, maxChars + 1);
  const boundary = cut.lastIndexOf(" ");
  // A boundary in the first half means the text has no spaces to speak of
  // (a long URL, CJK) — cutting mid-run beats truncating to almost nothing.
  const head =
    boundary > maxChars * 0.5
      ? cut.slice(0, boundary)
      : text.slice(0, maxChars);
  return `${head.trimEnd()}…`;
}

/* ------------------------------------------------------------------ *
 * Charts
 *
 * Inline SVG, hand-built: the Web UI ships as one self-contained page with no
 * assets and no dependencies, so a chart library is a non-starter. These
 * helpers are pure and exported so the geometry can be tested without a DOM.
 * ------------------------------------------------------------------ */

/** The columns in the order the charts stack them (the workflow order). */
// Chart bands stay in flow order oldest→newest; the board's display order is
// COLUMNS, which puts `someday` last.
export const CHART_STATES = ["someday", "todo", "doing", "review", "done"];

/**
 * A trailing average that starts on day one.
 *
 * A fixed window would leave the first six days of a 7-day view blank, which
 * is exactly the stretch a reader is looking at. Averaging the days that exist
 * gives an honest — if noisier — start.
 */
export function movingAverage(values, window = 7) {
  const out = [];
  let sum = 0;
  for (let index = 0; index < values.length; index += 1) {
    sum += values[index];
    if (index >= window) sum -= values[index - window];
    out.push(sum / Math.min(index + 1, window));
  }
  return out;
}

/**
 * The top of a value axis: `0` stays `0`, anything else rounds up to a step a
 * human would have picked. The steps are finer than the usual 1/2/5 so a
 * maximum of 3 does not stretch to 5 and flatten the line.
 *
 * Above 4 the result is a multiple of 4, so the four grid intervals land on
 * whole numbers — an axis labelled 0 / 3.75 / 7.5 reads like a bug. Below 4 it
 * is simply the next whole number, because a 0–4 axis with four intervals is
 * still fractional.
 */
export function niceMax(value) {
  if (!(value > 0)) return 1;
  if (value <= 4) return Math.ceil(value);
  return Math.ceil(value / 4) * 4;
}

/** The values the gridlines sit on — four intervals, and integers by then. */
export function axisTicks(max) {
  if (max <= 4) {
    return Array.from({ length: Math.round(max) + 1 }, (_, index) => index);
  }
  const step = max / 4;
  return [0, step, step * 2, step * 3, max];
}

/** An SVG path through `[x, y]` points, with one decimal of precision. */
export function polylinePath(points) {
  return points
    .map(
      ([x, y], index) =>
        `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`,
    )
    .join(" ");
}

/**
 * Cumulative totals per band, bottom-up.
 *
 * `stackedTotals(rows, keys)[band][day]` is the height of that band's ceiling —
 * the number the area chart needs to draw the day. Bands lower in the stack sum
 * the ones below them, which is why a flow diagram reads as a set of steps.
 */
export function stackedTotals(rows, keys) {
  const totals = [];
  for (let band = 0; band < keys.length; band += 1) {
    const line = [];
    for (let day = 0; day < rows.length; day += 1) {
      let sum = 0;
      for (let below = 0; below <= band; below += 1) {
        sum += Number(rows[day]?.[keys[below]] ?? 0);
      }
      line.push(sum);
    }
    totals.push(line);
  }
  return totals;
}

/** Which day indexes get an x-axis label, so 90 labels do not collide. */
export function tickIndices(count) {
  if (count <= 7) return [...Array(count).keys()];
  const step = count <= 30 ? 5 : 15;
  const ticks = [];
  for (let index = 0; index < count; index += step) ticks.push(index);
  const last = count - 1;
  const tail = ticks[ticks.length - 1];
  if (tail === undefined) return [0];
  // A final label that nearly touches the previous one is a smudge, not a
  // tick: move the previous one to the end instead of adding a second.
  if (last - tail >= step * 0.6) ticks.push(last);
  else ticks[ticks.length - 1] = last;
  return ticks;
}

/** `2026-10-19` → `10-19`, the shortest label that still reads as a date. */
export function shortDate(date) {
  return String(date ?? "").slice(5);
}

/**
 * A card's scope as one token: `project` or `project/subproject`.
 *
 * The same spelling the CLI, MCP and the overlay use, so a direction is named
 * one way everywhere. Null when the card has no project.
 */
export function cardScope(card) {
  if (!card.project) return null;
  return card.subproject ? `${card.project}/${card.subproject}` : card.project;
}

/** Priority bands, in the order the board's other doors use. */
const PRIORITY_ORDER = ["high", "normal", "low"];

/** The closed set, in sort order — the card dialog and the modal both use it. */
const PRIORITY_OPTIONS = [...PRIORITY_ORDER];

function priorityRank(card) {
  const index = PRIORITY_ORDER.indexOf(card.priority ?? "normal");
  return index === -1 ? PRIORITY_ORDER.indexOf("normal") : index;
}

/**
 * Priority first, then most recently touched.
 *
 * Recency alone was the right rule when every card was equally wanted. With
 * priorities it puts a shelved idea above live work just because someone
 * touched it last week, which is the same complaint the overlay's ordering
 * fixes. Within a band, the top of a column is still where work is happening.
 */
export function sortCards(cards) {
  return [...cards].sort((a, b) => {
    const byPriority = priorityRank(a) - priorityRank(b);
    if (byPriority !== 0) return byPriority;
    if (a.updatedAt === b.updatedAt) return b.id - a.id;
    return a.updatedAt < b.updatedAt ? 1 : -1;
  });
}

/** Ids that cannot be worked yet: any blocker that is not done (or is gone). */
export function blockedCardIds(cards) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const blocked = new Set();
  for (const card of cards) {
    for (const dep of card.blockedBy ?? []) {
      const blocker = byId.get(dep);
      if (!blocker || blocker.state !== "done") blocked.add(card.id);
    }
  }
  return blocked;
}

export function formatRelativeTime(iso, now = Date.now()) {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.round(months / 12)}y ago`;
}

export function isRuntimeLiveSource(source) {
  return source === "runtime" || source === "dsh";
}

/** Presentation shared by the cockpit source chip and its render regression. */
export function runtimeSourceChipProps(source) {
  const runtime = isRuntimeLiveSource(source);
  return {
    className: `cockpit-source-chip ${runtime ? "runtime" : "board"}`,
    labelKey: runtime
      ? "insights.liveSourceRuntime"
      : "insights.liveSourceBoard",
  };
}

/**
 * A fresh runtime snapshot is only trustworthy for as long as its writer TTL:
 * the telemetry reader rejects snapshots older than 60 seconds. Board-derived
 * numbers are a snapshot of the board itself and never age out this way.
 */
export const LIVE_STALE_AFTER_MS = 60_000;

function liveModelsOf(live) {
  if (Array.isArray(live?.models)) return live.models;
  if (Array.isArray(live?.activeModels)) return live.activeModels;
  return [];
}

const LIVE_TONE_COLORS = {
  runtime: "var(--ck-green)",
  board: "var(--ck-muted)",
  stale: "var(--ck-amber)",
  pending: "var(--ck-sky)",
  empty: "var(--ck-faint)",
};

function timestampOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * When a merged runtime frame stops being live. The server reports the
 * earliest writer deadline as `expiresAt`, so one slow writer cannot extend
 * another's snapshot using the newest `updatedAt`. Older servers without
 * `expiresAt` fall back to `updatedAt + ttlMs`, then to the receipt time.
 */
export function liveFreshnessExpiresAt(live, fallbackReceivedAt = null) {
  if (!live || typeof live !== "object" || !isRuntimeLiveSource(live.source)) {
    return null;
  }
  const expiresAt = timestampOf(live.expiresAt);
  if (expiresAt !== null) return expiresAt;
  const ttlMs =
    typeof live.ttlMs === "number" &&
    Number.isFinite(live.ttlMs) &&
    live.ttlMs > 0
      ? live.ttlMs
      : LIVE_STALE_AFTER_MS;
  const base = timestampOf(live.updatedAt) ?? timestampOf(fallbackReceivedAt);
  return base === null ? null : base + ttlMs;
}

/** How long one single-flight Insights request may stay unanswered. */
export const INSIGHTS_REQUEST_TIMEOUT_MS = 25_000;

/**
 * A quiet poll must never supersede an in-flight request for the same scope.
 * A reconnect sync is not a quiet poll: a request that started before the
 * stream dropped is already stale and must not coalesce the new one.
 */
export function quietInsightsRefreshIsRedundant(
  quiet,
  scope,
  inFlightScopeKey,
  { reconnectSync = false } = {},
) {
  return !reconnectSync && Boolean(quiet) && inFlightScopeKey === scope;
}

/**
 * A response may end the post-reconnect wait only when it was requested for
 * the latest reconnect generation. An answer requested before the stream
 * dropped can still land afterwards; it must never paint LIVE.
 */
export function insightsResponseSettlesReconnect(
  requestReconnectGeneration,
  currentReconnectGeneration,
) {
  return requestReconnectGeneration === currentReconnectGeneration;
}

/**
 * Arm the abort deadline for one Insights request and return the signal the
 * fetch must carry. A request that never settles would otherwise hold the
 * scope's single-flight slot and coalesce every later quiet poll forever.
 */
export function startInsightsRequestTimeout(
  timeoutMs = INSIGHTS_REQUEST_TIMEOUT_MS,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cancel() {
      clearTimeout(timer);
    },
  };
}

/**
 * Harness ids behind runtime telemetry. Generic `runtime` is not a harness
 * name, so it is never labelled as DSH; legacy `dsh` and optional `sources`
 * lists do name the writers that reported.
 */
export function liveHarnessSources(live) {
  const raw = live?.sources ?? live?.harnesses;
  const sources = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const name =
        typeof item === "string"
          ? item
          : (item?.source ?? item?.harness ?? item?.name ?? item?.id);
      if (typeof name === "string" && name.trim() !== "") {
        sources.push(name.trim());
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const key of Object.keys(raw)) {
      if (key.trim() !== "") sources.push(key.trim());
    }
  }
  if (sources.length === 0 && typeof live?.source === "string") {
    const source = live.source.trim();
    if (source !== "" && source !== "runtime" && source !== "board") {
      sources.push(source);
    }
  }
  return [...new Set(sources)];
}

/** A clock time the reader can compare at a glance, in their own time zone. */
export function formatClockTime(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * The one source of truth for what the cockpit's live row is allowed to say.
 *
 * The status is derived from the server payload, not from whether a badge is
 * on screen: retained data after a failed refresh is stale, expired runtime
 * telemetry is stale, and only fresh runtime telemetry may be called live.
 */
export function liveCockpitStatus({
  live = null,
  freshness,
  updatedAt,
  receivedAt,
  loading = false,
  error = null,
  reconnecting = false,
  now = Date.now(),
} = {}) {
  const hasLive = live !== null && typeof live === "object";
  const runtime = hasLive && isRuntimeLiveSource(live.source);
  const models = hasLive ? liveModelsOf(live) : [];
  const activeAgents = hasLive ? Number(live.activeAgents) || 0 : 0;
  // A fresh runtime snapshot that reports zero agents is still runtime data
  // (for example every agent is idle, or a writer explicitly reported none).
  // Only the board estimate needs a non-zero signal to mean anything.
  const empty =
    !hasLive || (!runtime && activeAgents === 0 && models.length === 0);
  const marker = String(
    live?.freshness ?? live?.status ?? freshness ?? "",
  ).toLowerCase();
  const markedStale =
    marker === "stale" ||
    marker === "expired" ||
    marker === "outdated" ||
    live?.fresh === false ||
    live?.stale === true;
  // Snapshot age is the writer's `updatedAt`, never the moment the browser
  // received the answer: a five-minute-old snapshot is stale the instant it
  // arrives. `receivedAt` is only a compatibility fallback for an older
  // server that does not send `live.updatedAt`.
  const snapshotUpdatedAt = timestampOf(live?.updatedAt);
  const receivedTime = timestampOf(receivedAt);
  const lastUpdated = runtime
    ? (snapshotUpdatedAt ?? receivedTime ?? timestampOf(updatedAt))
    : (receivedTime ?? timestampOf(updatedAt));
  const expiresAt = runtime ? liveFreshnessExpiresAt(live, receivedTime) : null;
  const ageStale =
    expiresAt !== null && Number.isFinite(now) && now > expiresAt;
  const staleReason = error
    ? "error"
    : markedStale
      ? "freshness"
      : ageStale
        ? "age"
        : null;
  const stale = hasLive && staleReason !== null;

  let state = "board";
  if (stale) state = "stale";
  else if (reconnecting) state = "reconnecting";
  else if (loading) state = "refreshing";
  else if (empty) state = "empty";
  else if (runtime) state = "runtime";

  const tone =
    state === "runtime"
      ? "runtime"
      : state === "board"
        ? "board"
        : state === "stale"
          ? "stale"
          : state === "empty"
            ? "empty"
            : "pending";
  const badgeKey =
    state === "runtime"
      ? "insights.liveSourceRuntime"
      : state === "board"
        ? "insights.liveSourceBoard"
        : state === "stale"
          ? "insights.liveStatusStale"
          : state === "refreshing"
            ? hasLive
              ? "insights.liveStatusRefreshing"
              : "insights.liveStatusLoading"
            : state === "reconnecting"
              ? "insights.liveStatusReconnecting"
              : "insights.liveStatusEmpty";
  const missing = !hasLive;
  const titleKey = missing
    ? "insights.liveAgentsNeutral"
    : runtime
      ? "insights.liveAgentsRuntime"
      : "insights.liveAgentsBoard";

  let noteKey = "insights.liveBoardOwners";
  let noteParams;
  if (state === "stale") {
    if (staleReason === "error") {
      noteKey = "insights.liveStaleNote";
      noteParams = {
        error: error instanceof Error ? error.message : String(error),
      };
    } else {
      noteKey = "insights.liveStaleAge";
    }
  } else if (state === "reconnecting") {
    noteKey = "insights.liveReconnectingNote";
  } else if (state === "refreshing") {
    noteKey = hasLive
      ? "insights.liveRefreshingNote"
      : "insights.liveLoadingNote";
  } else if (state === "empty") {
    if (error && missing) {
      noteKey = "insights.liveEmptyError";
      noteParams = {
        error: error instanceof Error ? error.message : String(error),
      };
    } else if (missing) {
      noteKey = "insights.liveEmptyNoData";
    } else if (runtime) {
      noteKey = "insights.liveEmptyRuntime";
    } else {
      noteKey = "insights.liveEmptyBoard";
    }
  } else if (runtime) {
    noteKey = "insights.liveAgentsRuntimeNote";
    noteParams = {
      main: Number(live.mainAgents) || 0,
      sub: Number(live.subagents) || 0,
      orchestrating: Number(live.orchestratingAgents) || 0,
      idle: Number(live.idleAgents) || 0,
    };
  }

  const rowTagKey =
    state === "runtime"
      ? "insights.liveRow"
      : state === "board"
        ? "insights.liveBoardRow"
        : state === "stale"
          ? "insights.liveStaleRow"
          : state === "refreshing"
            ? "insights.liveRefreshingRow"
            : state === "reconnecting"
              ? "insights.liveReconnectingRow"
              : "insights.liveEmptyRow";

  return {
    state,
    tone,
    runtime,
    hasLive,
    empty,
    stale,
    staleReason,
    loading,
    titleKey,
    badgeKey,
    noteKey,
    noteParams,
    modelsLabelKey: runtime ? null : "insights.liveBoardModels",
    rowTagKey,
    sources: runtime ? liveHarnessSources(live) : [],
    updatedAt: lastUpdated,
    updatedAtKind:
      lastUpdated === null
        ? null
        : runtime && snapshotUpdatedAt !== null
          ? "snapshot"
          : "fetched",
    expiresAt,
  };
}

/** Render the exact strings a status produces, in the requested language. */
export function liveCockpitCopy(view, lang = "en") {
  const table = I18N[lang] ?? I18N.en;
  const translate = (key, params) => {
    const template = table[key] ?? I18N.en[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name)
        ? String(params[name])
        : match,
    );
  };
  const sources = Array.isArray(view?.sources) ? view.sources : [];
  return {
    title: translate(view.titleKey),
    badge: translate(view.badgeKey),
    note: view.noteKey ? translate(view.noteKey, view.noteParams) : "",
    modelsLabel: view.modelsLabelKey ? translate(view.modelsLabelKey) : "",
    rowTag: translate(view.rowTagKey),
    sources:
      sources.length > 0
        ? translate("insights.liveSources", { sources: sources.join(", ") })
        : "",
    updated:
      view.updatedAt !== null && view.updatedAt !== undefined
        ? translate(
            view.updatedAtKind === "fetched"
              ? "insights.liveFetched"
              : "insights.liveUpdated",
            {
              time: formatClockTime(view.updatedAt),
            },
          )
        : "",
  };
}

const HTML_ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Card titles and bodies are user content — never inject them raw. */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/* ------------------------------------------------------------------ *
 * Documents behind a note's link
 * ------------------------------------------------------------------ */

const MARKDOWN_FILE = /\.(md|markdown|mdown|mkd)$/i;
const HTML_FILE = /\.(?:x?html?)$/i;

/**
 * What the UI does with a note's link.
 *
 * `link` is a hosted URL — open it in a tab. Everything else is treated as a
 * path to a file on this machine, which the server reads for the UI (see
 * `GET /api/doc`), so a note can point at the design doc in the repo the card
 * is about without that doc being served anywhere.
 */
export function docKindOf(url) {
  const value = String(url ?? "").trim();
  if (value === "") return null;
  if (/^https?:\/\//i.test(value)) return "link";
  const path = value.replace(/^file:\/\//, "").split(/[?#]/)[0] ?? "";
  if (MARKDOWN_FILE.test(path)) return "markdown";
  if (HTML_FILE.test(path)) return "html";
  return "text";
}

/** ASCII C0 controls and DEL, which WHATWG URL parsing would strip. */
function hasAsciiControl(value) {
  const text = String(value ?? "");
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * URL allowed in an href/src.
 *
 * Control characters are rejected before trimming: WHATWG URL parsing strips
 * them, so `\u0001javascript:` would otherwise normalize into a live script
 * URL. Everything that remains is resolved against a throwaway origin and its
 * normalized protocol must be http, https or mailto. Relative document paths
 * (`docs/design.md`, `#anchor`, `/api/doc?...`) resolve to the base origin and
 * stay allowed; javascript, data, vbscript and unknown schemes do not.
 */
function safeUrl(url) {
  const raw = String(url ?? "");
  if (hasAsciiControl(raw)) return "";
  const value = raw.trim();
  if (value === "") return "";
  try {
    const parsed = new URL(value, "https://kanban.local/");
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "mailto:"
    ) {
      return "";
    }
  } catch {
    return "";
  }
  return value;
}

/** One markdown list item, or null when the line is not one. */
function listItemOf(line) {
  const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (!match) return null;
  return {
    indent: match[1]?.length ?? 0,
    ordered: /\d/.test(match[2] ?? ""),
    text: match[3] ?? "",
  };
}

function isSeparatorRow(line) {
  return /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line) && line.includes("-");
}

function tableCells(row) {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** Does this line start a block that a paragraph must not swallow? */
function startsBlock(line) {
  return (
    line.trim() === "" ||
    /^\s*(?:```|~~~)/.test(line) ||
    /^#{1,6}\s/.test(line) ||
    /^\s*>/.test(line) ||
    /^\s*\|/.test(line) ||
    listItemOf(line) !== null ||
    /^\s*(?:[-*_]\s*){3,}$/.test(line)
  );
}

/**
 * A small, dependency-free markdown renderer.
 *
 * The document is the user's own file, but it is still escaped before any
 * markdown is applied: markup inside a doc renders as text, never as DOM.
 * It covers what a design doc actually uses — headings, lists, tables, code
 * fences, quotes, links and images — and nothing more.
 *
 * `resolveHref` / `resolveSrc` map a relative reference onto a URL the server
 * can serve, so a doc sitting next to its diagrams still renders them.
 */
export function markdownToHtml(markdown, options = {}) {
  const lines = String(markdown ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const out = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    const fence = /^\s*(```|~~~)\s*(\S*)\s*$/.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const body = [];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (current.trim().startsWith(marker)) break;
        body.push(current);
        index += 1;
      }
      index += 1; // the closing fence
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      out.push(
        `<h${level}>${inlineMarkdown(heading[2] ?? "", options)}</h${level}>`,
      );
      index += 1;
      continue;
    }

    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      out.push("<hr />");
      index += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoted = [];
      while (index < lines.length && /^\s*>/.test(lines[index] ?? "")) {
        quoted.push((lines[index] ?? "").replace(/^\s*>\s?/, ""));
        index += 1;
      }
      out.push(
        `<blockquote>${markdownToHtml(quoted.join("\n"), options)}</blockquote>`,
      );
      continue;
    }

    // A table needs a header row plus a `|---|` separator directly under it.
    if (/^\s*\|/.test(line)) {
      const rows = [];
      let peek = index;
      while (peek < lines.length && /^\s*\|/.test(lines[peek] ?? "")) {
        rows.push(lines[peek] ?? "");
        peek += 1;
      }
      if (rows.length >= 2 && isSeparatorRow(rows[1] ?? "")) {
        const head = tableCells(rows[0] ?? "");
        const body = rows.slice(2).map(tableCells);
        const cells = (values, tag) =>
          values
            .map(
              (value) => `<${tag}>${inlineMarkdown(value, options)}</${tag}>`,
            )
            .join("");
        out.push(
          `<table><thead><tr>${cells(head, "th")}</tr></thead><tbody>${body
            .map((row) => `<tr>${cells(row, "td")}</tr>`)
            .join("")}</tbody></table>`,
        );
        index = peek;
        continue;
      }
    }

    if (listItemOf(line)) {
      const [html, next] = renderListBlock(lines, index, options);
      out.push(html);
      index = next;
      continue;
    }

    const paragraph = [];
    while (index < lines.length && !startsBlock(lines[index] ?? "")) {
      paragraph.push(lines[index] ?? "");
      index += 1;
    }
    if (paragraph.length === 0) {
      index += 1;
      continue;
    }
    out.push(
      `<p>${inlineMarkdown(paragraph.join("\n"), options).replace(
        /\n/g,
        "<br />",
      )}</p>`,
    );
  }

  return out.join("\n");
}

function renderListBlock(lines, start, options) {
  const first = listItemOf(lines[start] ?? "") ?? {
    indent: 0,
    ordered: false,
    text: "",
  };
  const { indent: baseIndent, ordered } = first;
  // Inner HTML per item, so a nested list can be appended inside its <li>.
  const contents = [];
  let index = start;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (line.trim() === "") {
      // A blank line only continues the list when another item follows.
      let peek = index + 1;
      while (peek < lines.length && (lines[peek] ?? "").trim() === "") {
        peek += 1;
      }
      const next = listItemOf(lines[peek] ?? "");
      if (next && next.indent >= baseIndent && next.ordered === ordered) {
        index = peek;
        continue;
      }
      break;
    }

    const item = listItemOf(line);
    if (!item || item.ordered !== ordered) break;
    if (item.indent < baseIndent) break;

    if (item.indent > baseIndent) {
      const [nested, next] = renderListBlock(lines, index, options);
      const last = contents.length - 1;
      if (last >= 0) contents[last] = `${contents[last] ?? ""}${nested}`;
      else contents.push(nested);
      index = next;
      continue;
    }

    let text = item.text;
    index += 1;
    // Indented lines are a continuation of this item, not a new block.
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (next.trim() === "") break;
      if (listItemOf(next)) break;
      if (!/^\s{2,}\S/.test(next)) break;
      text += ` ${next.trim()}`;
      index += 1;
    }
    contents.push(inlineMarkdown(text, options));
  }

  const tag = ordered ? "ol" : "ul";
  const items = contents.map((content) => `<li>${content}</li>`).join("");
  return [`<${tag}>${items}</${tag}>`, index];
}

/**
 * Flanking rules for a `*` or `_` delimiter run. The caller passes Unicode
 * code points, not UTF-16 halves, so an emoji next to `_em_` counts as a
 * symbol rather than as half a surrogate.
 */
function delimiterFlanking(before, after) {
  const beforeSpace = before === "" || /\s/u.test(before);
  const afterSpace = after === "" || /\s/u.test(after);
  const beforePunct = before !== "" && /[\p{P}\p{S}]/u.test(before);
  const afterPunct = after !== "" && /[\p{P}\p{S}]/u.test(after);
  const leftFlanking =
    !afterSpace && (!afterPunct || beforeSpace || beforePunct);
  const rightFlanking =
    !beforeSpace && (!beforePunct || afterSpace || afterPunct);
  return { leftFlanking, rightFlanking, beforePunct, afterPunct };
}

/**
 * CommonMark's delimiter-stack pairing for `*` and `_`.
 *
 * Runs are split into one entry per delimiter character and paired in stack
 * order, so tags can only nest and never cross. `openersBottom` and `jumps`
 * remember failed searches, which keeps unclosed runs (`"_a ".repeat(n)`)
 * linear instead of quadratic. `_` has already been given CommonMark's
 * intraword restriction by the tokenizer.
 */
function balanceInlineDelimiters(delimiters) {
  const max = delimiters.length;
  if (max === 0) return;
  const openersBottom = {
    "*": [-1, -1, -1, -1, -1, -1],
    _: [-1, -1, -1, -1, -1, -1],
  };
  const jumps = [];
  let headerIdx = 0;
  let lastTokenIdx = -2;

  for (let closerIdx = 0; closerIdx < max; closerIdx += 1) {
    const closer = delimiters[closerIdx];
    jumps.push(0);

    if (
      delimiters[headerIdx].marker !== closer.marker ||
      lastTokenIdx !== closer.token - 1
    ) {
      headerIdx = closerIdx;
    }
    lastTokenIdx = closer.token;
    if (!closer.close) continue;

    const bottoms = openersBottom[closer.marker];
    const bottomKey = (closer.open ? 3 : 0) + (closer.length % 3);
    const minOpenerIdx = bottoms[bottomKey];
    let openerIdx = headerIdx - jumps[headerIdx] - 1;
    let newMinOpenerIdx = openerIdx;

    for (; openerIdx > minOpenerIdx; openerIdx -= jumps[openerIdx] + 1) {
      const opener = delimiters[openerIdx];
      if (opener.marker !== closer.marker) continue;
      if (!opener.open || opener.end >= 0) continue;

      let isOddMatch = false;
      if (opener.close || closer.open) {
        if ((opener.length + closer.length) % 3 === 0) {
          if (opener.length % 3 !== 0 || closer.length % 3 !== 0) {
            isOddMatch = true;
          }
        }
      }
      if (isOddMatch) continue;

      // A run that cannot open lets future searches skip it wholesale.
      const lastJump =
        openerIdx > 0 && !delimiters[openerIdx - 1].open
          ? jumps[openerIdx - 1] + 1
          : 0;
      jumps[closerIdx] = closerIdx - openerIdx + lastJump;
      jumps[openerIdx] = lastJump;
      closer.open = false;
      opener.end = closerIdx;
      opener.close = false;
      newMinOpenerIdx = -1;
      lastTokenIdx = -2;
      break;
    }

    if (newMinOpenerIdx !== -1) {
      bottoms[bottomKey] = newMinOpenerIdx;
    }
  }
}

/** Turn matched delimiters into `em`/`strong` open and close markers. */
function applyInlineEmphasis(tokens, delimiters) {
  for (let i = delimiters.length - 1; i >= 0; i -= 1) {
    const startDelimiter = delimiters[i];
    if (
      (startDelimiter.marker !== "*" && startDelimiter.marker !== "_") ||
      startDelimiter.end === -1
    ) {
      continue;
    }
    const endDelimiter = delimiters[startDelimiter.end];
    if (!endDelimiter) continue;
    const isStrong =
      i > 0 &&
      delimiters[i - 1].end === startDelimiter.end + 1 &&
      delimiters[i - 1].marker === startDelimiter.marker &&
      delimiters[i - 1].token === startDelimiter.token - 1 &&
      delimiters[startDelimiter.end + 1]?.token === endDelimiter.token + 1;
    const openToken = tokens[startDelimiter.token];
    const closeToken = tokens[endDelimiter.token];
    if (!openToken || !closeToken) continue;
    openToken.type = isStrong ? "strong_open" : "em_open";
    openToken.value = "";
    closeToken.type = isStrong ? "strong_close" : "em_close";
    closeToken.value = "";
    if (isStrong) {
      const first = tokens[delimiters[i - 1].token];
      const last = tokens[delimiters[startDelimiter.end + 1].token];
      if (first) {
        first.type = "text";
        first.value = "";
      }
      if (last) {
        last.type = "text";
        last.value = "";
      }
      i -= 1;
    }
  }
}

/**
 * Inline Markdown as a small AST.
 *
 * Code spans, explicit links, images and bare URLs are recognized before
 * emphasis and become atomic tokens, so delimiters inside them are never
 * rewritten. Only the text between those tokens (and link labels) is balanced
 * with the linear delimiter stack; the renderer escapes text on its way out.
 */
function inlineMarkdownNodes(text, options = {}) {
  const source = String(text ?? "");
  const allowLinks = options.allowLinks !== false;
  const allowImages = options.allowImages !== false;
  const allowUrls = options.allowUrls !== false;
  const resolveHref = options.resolveHref ?? ((href) => href);
  const resolveSrc = options.resolveSrc ?? ((src) => src);
  const tokens = [];
  const delimiters = [];
  // WHATWG URL parsing silently strips these, so reject them on the raw
  // destination before resolveHref can encode the value into a safe path.

  const appendText = (value) => {
    if (value === "") return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === "text") last.value += value;
    else tokens.push({ type: "text", value });
  };
  const charBefore = (index) => {
    if (index <= 0) return "";
    const code = source.codePointAt(index - 1) ?? 0;
    if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
      return String.fromCodePoint(source.codePointAt(index - 2) ?? 0);
    }
    return String.fromCodePoint(code);
  };
  const charAfter = (index) => {
    if (index >= source.length) return "";
    return String.fromCodePoint(source.codePointAt(index) ?? 0);
  };
  // The scanner visits openers in source order, so the next `]` and `](`
  // positions only move forward. Cache them instead of scanning the same
  // suffix again for every `[`.
  let nextCloseAt = -2;
  let nextLinkCloseAt = -2;
  const findNextClose = (from) => {
    if (nextCloseAt === -1 || nextCloseAt >= from) return nextCloseAt;
    nextCloseAt = source.indexOf("]", from);
    return nextCloseAt;
  };
  const findNextLinkClose = (from) => {
    if (nextLinkCloseAt === -1 || nextLinkCloseAt >= from) {
      return nextLinkCloseAt;
    }
    nextLinkCloseAt = source.indexOf("](", from);
    return nextLinkCloseAt;
  };
  // Once a scan from an opener proves there is no `]` or `](` left, every
  // later `[` fails for the same reason; remember that boundary instead of
  // re-scanning the remaining suffix for each opener.
  let noLinkFrom = Infinity;
  const readBracketLink = (open) => {
    if (open >= noLinkFrom) return null;
    const close = findNextClose(open + 1);
    if (close === -1) {
      noLinkFrom = Math.min(noLinkFrom, open + 1);
      return null;
    }
    if (source[close + 1] !== "(") {
      if (findNextLinkClose(open + 1) === -1) {
        noLinkFrom = Math.min(noLinkFrom, open + 1);
      }
      return null;
    }
    const closeParen = source.indexOf(")", close + 2);
    if (closeParen === -1) {
      noLinkFrom = Math.min(noLinkFrom, open + 1);
      return null;
    }
    const destination = source.slice(close + 2, closeParen).trim();
    if (destination === "") {
      if (findNextLinkClose(close + 2) === -1) {
        noLinkFrom = Math.min(noLinkFrom, open + 1);
      }
      return null;
    }
    const parts = /^(\S+)(?:\s+"[^"]*")?$/u.exec(destination);
    if (!parts) {
      if (findNextLinkClose(close + 2) === -1) {
        noLinkFrom = Math.min(noLinkFrom, open + 1);
      }
      return null;
    }
    return {
      label: source.slice(open + 1, close),
      href: parts[1],
      end: closeParen + 1,
    };
  };

  let index = 0;
  while (index < source.length) {
    const char = source[index];

    if (char === "`") {
      const end = source.indexOf("`", index + 1);
      if (end > index + 1) {
        tokens.push({ type: "code", value: source.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
    }

    if (char === "!" && source[index + 1] === "[" && allowImages) {
      const link = readBracketLink(index + 1);
      if (link) {
        const resolved = hasAsciiControl(link.href)
          ? ""
          : safeUrl(resolveSrc(link.href));
        if (resolved) {
          tokens.push({ type: "image", src: resolved, alt: link.label });
        } else {
          appendText(link.label);
        }
        index = link.end;
        continue;
      }
    }

    if (char === "[" && allowLinks) {
      const link = readBracketLink(index);
      if (link) {
        const children = inlineMarkdownNodes(link.label, {
          ...options,
          allowLinks: false,
          allowImages: false,
          allowUrls: false,
        });
        const resolved = hasAsciiControl(link.href)
          ? ""
          : safeUrl(resolveHref(link.href));
        if (resolved) {
          tokens.push({ type: "link", href: resolved, children });
        } else {
          for (const child of children) tokens.push(child);
        }
        index = link.end;
        continue;
      }
    }

    if (
      char === "h" &&
      allowUrls &&
      (source.startsWith("http://", index) ||
        source.startsWith("https://", index)) &&
      (index === 0 || /[\s(]/u.test(source[index - 1]))
    ) {
      let end = index;
      while (end < source.length && !/[\s<>()]/u.test(source[end])) end += 1;
      // Mixed trailing delimiter runs can close nested emphasis outside the
      // URL (`**_see https://…_**`). Split the whole `*`/`_` suffix into
      // same-character runs so the delimiter stack can pair each run; any
      // run that remains unmatched is restored below.
      let urlEnd = end;
      while (
        urlEnd > index &&
        (source[urlEnd - 1] === "*" || source[urlEnd - 1] === "_")
      ) {
        urlEnd -= 1;
      }
      const url = source.slice(index, urlEnd);
      const href = safeUrl(url);
      if (href) {
        const urlIndex = tokens.length;
        tokens.push({ type: "url", href, value: url });
        let tail = urlEnd;
        while (tail < end) {
          const marker = source[tail];
          let run = 1;
          while (tail + run < end && source[tail + run] === marker) {
            run += 1;
          }
          const before = charBefore(tail);
          const after = charAfter(tail + run);
          const { leftFlanking, rightFlanking, afterPunct } = delimiterFlanking(
            before,
            after,
          );
          // A marker split off a bare URL may only close emphasis that wraps
          // the URL; it must not open a new emphasis range after the link.
          const canClose =
            marker === "_"
              ? rightFlanking && (!leftFlanking || afterPunct)
              : rightFlanking;
          for (let offset = 0; offset < run; offset += 1) {
            tokens.push({
              type: "delim",
              value: marker,
              fromUrlTail: true,
              fromUrlIndex: urlIndex,
            });
            delimiters.push({
              marker,
              length: run,
              token: tokens.length - 1,
              open: false,
              close: canClose,
              end: -1,
            });
          }
          tail += run;
        }
        index = end;
      } else {
        appendText(source.slice(index, end));
        index = end;
      }
      continue;
    }

    if (char === "*" || char === "_") {
      let run = 1;
      while (source[index + run] === char) run += 1;
      const before = charBefore(index);
      const after = charAfter(index + run);
      const { leftFlanking, rightFlanking, beforePunct, afterPunct } =
        delimiterFlanking(before, after);
      const canOpen =
        char === "_"
          ? leftFlanking && (!rightFlanking || beforePunct)
          : leftFlanking;
      const canClose =
        char === "_"
          ? rightFlanking && (!leftFlanking || afterPunct)
          : rightFlanking;
      for (let offset = 0; offset < run; offset += 1) {
        tokens.push({ type: "delim", value: char });
        delimiters.push({
          marker: char,
          length: run,
          token: tokens.length - 1,
          open: canOpen,
          close: canClose,
          end: -1,
        });
      }
      index += run;
      continue;
    }

    appendText(char);
    index += 1;
  }

  balanceInlineDelimiters(delimiters);
  applyInlineEmphasis(tokens, delimiters);

  // Fold back only the still-unmatched delimiters starting right after the
  // URL. Once a closer has been used for emphasis, anything after it stays
  // ordinary text: it must not jump across the closing tag into the href.
  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex];
    if (token.type !== "url") continue;
    let runEnd = tokenIndex + 1;
    let suffix = "";
    while (
      runEnd < tokens.length &&
      tokens[runEnd].fromUrlTail &&
      tokens[runEnd].fromUrlIndex === tokenIndex &&
      tokens[runEnd].type === "delim"
    ) {
      suffix += tokens[runEnd].value;
      runEnd += 1;
    }
    if (suffix === "") continue;
    const fullUrl = token.value + suffix;
    const href = safeUrl(fullUrl);
    if (!href) continue;
    token.value = fullUrl;
    token.href = href;
    for (let consume = tokenIndex + 1; consume < runEnd; consume += 1) {
      tokens[consume].consumed = true;
    }
  }
  // Compact once instead of splicing in a loop (the latter is quadratic on
  // long runs of URL trailing delimiters).
  let writeIndex = 0;
  for (let readIndex = 0; readIndex < tokens.length; readIndex += 1) {
    const token = tokens[readIndex];
    if (token.consumed) continue;
    tokens[writeIndex] = token;
    writeIndex += 1;
  }
  tokens.length = writeIndex;

  const root = [];
  const stack = [root];
  const appendTo = (list, value) => {
    if (value === "") return;
    const last = list[list.length - 1];
    if (last && last.type === "text") last.value += value;
    else list.push({ type: "text", value });
  };
  for (const token of tokens) {
    if (token.type === "em_open" || token.type === "strong_open") {
      const node = {
        type: token.type === "em_open" ? "em" : "strong",
        children: [],
      };
      stack[stack.length - 1].push(node);
      stack.push(node.children);
    } else if (token.type === "em_close" || token.type === "strong_close") {
      if (stack.length > 1) stack.pop();
    } else if (token.type === "delim" || token.type === "text") {
      appendTo(stack[stack.length - 1], token.value);
    } else {
      stack[stack.length - 1].push(token);
    }
  }
  return root;
}

/**
 * Attribute escaping for URLs. Every `&` must become `&amp;`: otherwise the
 * browser decodes entities such as `&#58;` after `safeUrl` has already
 * approved the string, which could turn a relative path into `https:` or
 * even `javascript:` once it is inserted with `innerHTML`. Quotes and angle
 * brackets cannot break out of the attribute or open a tag.
 */
function escapeUrlAttribute(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/** Render the inline AST as escaped HTML with an explicit stack. */
function renderInlineNodes(nodes) {
  let html = "";
  const stack = [];
  const pushChildren = (children) => {
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  };
  pushChildren(nodes);
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === "string") {
      html += node;
    } else if (node.type === "text") {
      html += escapeHtml(node.value);
    } else if (node.type === "code") {
      html += `<code>${escapeHtml(node.value)}</code>`;
    } else if (node.type === "em") {
      html += "<em>";
      stack.push("</em>");
      pushChildren(node.children);
    } else if (node.type === "strong") {
      html += "<strong>";
      stack.push("</strong>");
      pushChildren(node.children);
    } else if (node.type === "link") {
      const external = /^https?:\/\//i.test(node.href);
      const extra = external
        ? ' target="_blank" rel="noopener noreferrer"'
        : "";
      html += `<a href="${escapeUrlAttribute(node.href)}"${extra}>`;
      stack.push("</a>");
      pushChildren(node.children);
    } else if (node.type === "url") {
      html += `<a href="${escapeUrlAttribute(node.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(node.value)}</a>`;
    } else if (node.type === "image") {
      html += `<img src="${escapeUrlAttribute(node.src)}" alt="${escapeHtml(node.alt)}" loading="lazy" />`;
    }
  }
  return html;
}

/** Inline Markdown rendered through the AST above. */
function inlineMarkdown(text, options = {}) {
  return renderInlineNodes(inlineMarkdownNodes(text, options));
}

export function parseActor(stored, fallback) {
  try {
    const parsed = JSON.parse(stored);
    if (
      parsed &&
      typeof parsed.name === "string" &&
      parsed.name.trim() !== "" &&
      (parsed.type === "human" || parsed.type === "agent")
    ) {
      return { name: parsed.name.trim(), type: parsed.type };
    }
  } catch {
    // fall through
  }
  return fallback;
}

/** Distinct actor names on the board, for the filter dropdowns. */
export function actorOptions(cards, role) {
  const names = new Set();
  for (const card of cards) {
    const value = card[role];
    if (value) names.add(value);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * Resolves a reference inside a document onto a URL the server can serve.
 *
 * A note's link is a path on this machine, and the document it points at lives
 * next to its own screenshots and sibling pages — so a relative reference has
 * to be resolved against the document's directory and then read through
 * `/api/doc`, not against the UI's origin.
 */
export function resolveDocRef(ref, docPath) {
  const value = String(ref ?? "").trim();
  if (value === "" || /^(?:https?:|data:|mailto:|tel:|#|\/\/)/i.test(value)) {
    return value;
  }
  const clean = value.replace(/^file:\/\//, "");
  const base = String(docPath ?? "")
    .replace(/\\/g, "/")
    .replace(/\/[^/]*$/, "");
  const joined =
    clean.startsWith("/") || clean.startsWith("~") ? clean : `${base}/${clean}`;
  return `/api/doc?raw=1&path=${encodeURIComponent(normaliseDocPath(joined))}`;
}

/** Collapses `.` and `..` without touching the filesystem. */
export function normaliseDocPath(path) {
  const out = [];
  for (const segment of String(path ?? "").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return `/${out.join("/")}`;
}

/** Rewrites relative `src`/`href` attributes in an HTML document. */
export function rewriteDocRefs(html, docPath) {
  return String(html ?? "").replace(
    /(\ssrc|\shref)\s*=\s*(["'])(.*?)\2/gi,
    (match, attribute, quote, value) =>
      `${attribute}=${quote}${resolveDocRef(value, docPath)}${quote}`,
  );
}

/* ------------------------------------------------------------------ *
 * Internationalisation
 * ------------------------------------------------------------------ */

export const LANGUAGES = [
  { code: "en", label: "EN" },
  { code: "zh", label: "中文" },
];

export const THEME_MODES = ["system", "light", "dark"];
export const THEME_STORAGE_KEY = "using-kanban.theme";

/** Unknown or missing stored preferences fall back to following the system. */
export function normaliseThemeMode(value) {
  return THEME_MODES.includes(value) ? value : "system";
}

/** Follow system → light → dark → follow system. */
export function nextThemeMode(mode) {
  const index = THEME_MODES.indexOf(normaliseThemeMode(mode));
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

/** The concrete scheme painted for a mode under the current system setting. */
export function resolveTheme(mode, systemDark) {
  const resolved = normaliseThemeMode(mode);
  return resolved === "dark" || (resolved === "system" && systemDark)
    ? "dark"
    : "light";
}

export const I18N = {
  en: {
    "nav.docs": "Docs",
    "nav.board": "Board",
    "nav.insights": "Insights",
    "nav.events": "Events",
    "theme.mode.system": "System",
    "theme.mode.light": "Light",
    "theme.mode.dark": "Dark",
    "theme.toggle": "Theme — click to switch",
    "insights.title": "Insights",
    "insights.lead":
      "Where the work is going. The Events page is the per-event record.",
    "insights.window": "window",
    "insights.range7": "7 days",
    "insights.range30": "30 days",
    "insights.range90": "90 days",
    "insights.loading": "Reading the log…",
    "insights.failed": "Could not load insights.",
    "insights.outdated":
      "This page is newer than the server it is talking to. Restart ukb web (or ukb-server), then press Retry.",
    "insights.retry": "Retry",
    "insights.states": "Board right now",
    "insights.statesLead": "Every card, by the column it sits in.",
    "insights.open": "Open",
    "insights.inPlay": "In play",
    "insights.period": "{created} created · {done} done",
    "insights.vsPrevious": "vs previous {n}d",
    "insights.noBaseline": "no earlier data",
    "insights.throughput": "Throughput",
    "insights.throughputLead":
      "Cards finished per day, against the cards created.",
    "insights.createdSeries": "Created",
    "insights.average": "7-day average",
    "insights.projects": "Projects",
    "insights.projectsLead":
      "Current cards by project and state. Click one to open it on the board.",
    "insights.noProject": "No project",
    "insights.openProject": "Open {project} on the board",
    "insights.flow": "Cumulative flow",
    "insights.flowLead": "The board's shape at the end of each day.",
    "insights.health": "Flow health",
    "insights.healthLead":
      "Cycle time for this window; column counts and blocked work as of now.",
    "insights.stuck": "Stuck cards",
    "insights.stuckLead":
      "Doing for {doing}+ days, review for {review}+ days — the ten oldest, as of now. The window above does not move this list.",
    "insights.stuckCounts":
      "{doing} in doing · {review} in review · {stale} past the threshold",
    "insights.stuckEmptyState": "Nothing is in doing or review.",
    "insights.stuckEmptyThreshold": "Nothing is past the threshold yet.",
    "insights.stuckEmptyProject": "Nothing stuck in {project}.",
    "insights.filterAllProjects": "all projects",
    "insights.openCard": "Open card #{id}",
    "insights.colCard": "Card",
    "insights.colState": "State",
    "insights.colDays": "Days",
    "insights.colProject": "Project",
    "insights.colOwner": "Owner",
    "insights.colSince": "Since",
    "insights.ageDays": "{n}d",
    "insights.blocked": "{n} waiting on an upstream card",
    "insights.cycle": "{n} finished this window — median {median}d, P85 {p85}d",
    "insights.cycleNone": "Nothing finished in this window.",
    "insights.empty": "No cards yet.",
    "insights.chartThroughput": "Throughput over time",
    "insights.chartFlow": "Cumulative flow over time",
    "insights.pulseTitle": "Tasks Panel",
    "insights.pulseLead":
      "Row 1 is the current snapshot — runtime telemetry when a harness reports it, otherwise a board estimate; Row 2 summarizes the selected time range — both obey the project filter.",
    "insights.liveRow": "Live status · NOW",
    "insights.liveBoardRow": "Board estimate · NOW",
    "insights.liveStaleRow": "Stale · last known",
    "insights.liveRefreshingRow": "Refreshing…",
    "insights.liveReconnectingRow": "Reconnecting…",
    "insights.liveEmptyRow": "No data · NOW",
    "insights.row24h": "Task Events",
    "insights.rangeFrom": "From",
    "insights.rangeTo": "To",
    "insights.rangeApply": "Apply",
    "insights.rangeReset": "Reset 24h",
    "insights.rangeInvalid": "Choose a valid start and end time.",
    "insights.rangeOrder": "Start must be before end.",
    "insights.rangeFuture": "End cannot be in the future.",
    "insights.rangeTooLong": "Range cannot exceed 366 days.",
    "insights.liveAgents": "Active Agents",
    "insights.liveAgentsRuntime": "Active Agents · Runtime",
    "insights.liveAgentsRuntimeNote":
      "{main} main · {sub} sub-agents · {orchestrating} orchestrating · {idle} idle",
    "insights.liveAgentsBoard": "Doing owners (estimated)",
    "insights.liveAgentsNeutral": "Agent activity",
    "insights.liveSourceRuntime": "Runtime live",
    "insights.liveSourceBoard": "Board estimated",
    "insights.liveStatusStale": "Stale",
    "insights.liveStatusRefreshing": "Refreshing…",
    "insights.liveStatusLoading": "Loading…",
    "insights.liveStatusReconnecting": "Reconnecting…",
    "insights.liveStatusEmpty": "No data",
    "insights.liveUpdated": "Updated {time}",
    "insights.liveFetched": "Fetched {time}",
    "insights.liveSources": "Harness sources: {sources}",
    "insights.liveStaleNote":
      "Last successful update; refresh failed: {error}. Data may be out of date.",
    "insights.liveStaleAge":
      "Snapshot no longer fresh; data may be out of date.",
    "insights.liveReconnectingNote":
      "Live stream reconnecting; showing the last data.",
    "insights.liveRefreshingNote": "Refreshing data…",
    "insights.liveLoadingNote": "Loading live status…",
    "insights.liveEmptyRuntime": "Runtime snapshot reports no active agents.",
    "insights.liveEmptyBoard":
      "No runtime snapshot and no Doing cards to estimate.",
    "insights.liveEmptyNoData": "No live telemetry or Doing cards yet.",
    "insights.liveEmptyError": "Could not load live status: {error}",
    "insights.liveBoardOwners":
      "Inferred from Doing cards and each card's latest recorded event",
    "insights.liveBoardModels": "Inferred from events / owners",
    "insights.liveBoardModelsEmpty": "No model families inferred yet",
    "insights.liveDoing": "In Progress",
    "insights.liveDoingNote": "Cards currently claimed",
    "insights.liveReview": "Awaiting Review",
    "insights.liveReviewNote": "Waiting at the review gate",
    "insights.liveTodo": "Ready Queue",
    "insights.liveTodoNote": "Todo cards ready to claim",
    "insights.modelOther": "Other",
    "insights.pulseDone": "Completed",
    "insights.pulseNet": "Net Cleared",
    "insights.pulseMomentum": "Momentum",
    "insights.pulseActors": "Contributors",
    "insights.pulsePrevious": "vs previous period",
    "insights.pulseFresh": "Fresh sprint",
    "insights.pulseBalanced": "Balanced",
    "insights.pulseExpanded": "+{n} scope",
    "insights.pulseCards": "{n} cards",
    "insights.pulseTransitions": "{n} transitions",
    "insights.pulsePeople": "{humans} human · {agents} agents",
    "insights.pulseChart": "Agent & Task Trace",
    "insights.pulseScatterHint":
      "Click legend pills to toggle · Hover any dot for card & transition details",
    "insights.pulseScatterEmpty":
      "No state transitions recorded in the selected period.",
    "insights.pulseRuntime": "Running agents",
    "insights.pulseRuntimeHint":
      "Sampled from runtime snapshots every 30s; a gap means no telemetry, not zero",
    "insights.pulseRuntimePeak": "{n} peak",
    "insights.pulseRuntimeEmpty": "No runtime telemetry in this range",
    "insights.actionClaim": "Claim",
    "insights.actionReview": "Review",
    "insights.actionDone": "Done",
    "insights.actionMove": "Other moves",
    "insights.pulseProjects": "Selected period by Project",
    "insights.pulseProjectsLead":
      "Click a project row to scope the command center and scatter plot.",
    "insights.pulseRecent": "Recent Wins (Latest 8)",
    "insights.pulseRecentLead":
      "Completed in the selected period and still Done — click to inspect.",
    "insights.pulseMore": "{n} more completed cards in the Done column.",
    "insights.pulseQuiet": "The board was quiet over the selected period.",
    "insights.pulsePush":
      "{n} cards moved in the selected period but none reached Done yet — keep pushing!",
    "insights.pulseNow": "Now",
    "events.title": "Events",
    "events.project": "Project",
    "events.anyProject": "all projects",
    "events.filterPlaceholder":
      "Filter this page by card, project, actor or action…",
    "events.perPage": "per page",
    "events.perPageOption": "{n} / page",
    "events.perPageAuto": "Auto · {n} / page",
    "events.refresh": "Refresh",
    "events.colTime": "Time",
    "events.colProject": "Project",
    "events.colActor": "Actor",
    "events.colSource": "Source",
    "events.colEvent": "Event",
    "events.colCard": "Card",
    "events.newer": "Newer",
    "events.older": "Older",
    "events.page": "Page {n} · {count} of {total} events",
    "events.pageNoTotal": "Page {n} · {count} events",
    "events.empty": "No events match.",
    "controls.filterPlaceholder": "Search #id / title / body…",
    "controls.anyAssignee": "any assignee",
    "controls.anyReviewer": "any reviewer",
    "controls.newCard": "+ New card",
    "column.someday": "Someday",
    "column.todo": "Todo",
    "column.doing": "Doing",
    "column.review": "Review",
    "column.done": "Done",
    "column.showRest": "show the other {n}",
    "column.showLess": "show less",
    "column.empty": "nothing here",
    "bulk.region": "Bulk actions",
    "bulk.enter": "Select",
    "bulk.exit": "Exit selection",
    "bulk.selected": "{n} selected",
    "bulk.selectCard": "Select card #{id}",
    "bulk.selectColumn": "Select all shown cards in {column}",
    "bulk.moveTo": "Move to…",
    "bulk.move": "Move",
    "bulk.delete": "Delete selected",
    "bulk.clear": "Clear selection",
    "bulk.confirmDeleteOne": "Delete the selected card? This cannot be undone.",
    "bulk.confirmDeleteMany":
      "Delete the {n} selected cards? This cannot be undone.",
    "bulk.confirmMoveOne": "Move the selected card to {column}?",
    "bulk.confirmMoveMany": "Move the {n} selected cards to {column}?",
    "bulk.allFailures": "View all {n} failure details",
    "bulk.movedOne": "Moved 1 card",
    "bulk.movedMany": "Moved {n} cards",
    "bulk.deletedOne": "Deleted 1 card",
    "bulk.deletedMany": "Deleted {n} cards",
    "bulk.alreadyThere": "Selected cards are already in that column",
    "bulk.partialMoved": "{done} moved, {failed} failed",
    "bulk.partialDeleted": "{done} deleted, {failed} failed",
    "board.loading": "Loading the board…",
    "board.loadFailed": "Could not load the board.",
    "board.retry": "Retry",
    "cardPage.back": "← Board",
    "cardPage.copyLink": "Copy link",
    "cardPage.copied": "Link copied",
    "cardPage.loading": "Opening card…",
    "cardPage.loadFailed": "Could not open this card.",
    "cardPage.retry": "Retry",
    "card.project": "project:",
    "card.subproject": "sub:",
    "drawer.subproject": "Subproject",
    "drawer.subprojectPlaceholder": "direction, e.g. auth",
    "drawer.subprojectFirst": "set a project first",
    "card.priority": "priority:",
    "priority.high": "high",
    "priority.normal": "normal",
    "priority.low": "low",
    "filter.anyProject": "any project",
    "filter.anySubproject": "any subproject",
    "filter.subprojectFirst": "Pick a project first",
    "filter.anyAssignee": "any assignee",
    "filter.anyReviewer": "any reviewer",
    "card.reviewer": "reviewer:",
    "card.blockedBy": "blocked-by:",
    "card.blocks": "blocks:",
    "card.parent": "parent:",
    "card.children": "children:",
    "card.mergedInto": "merged into:",
    "card.mergedFrom": "merged from:",
    "card.notes": "notes:",
    "time.justNow": "just now",
    "time.minutes": "{n}m ago",
    "time.hours": "{n}h ago",
    "time.days": "{n}d ago",
    "time.months": "{n}mo ago",
    "time.years": "{n}y ago",
    "drawer.assignee": "Assignee",
    "drawer.reviewer": "Reviewer",
    "drawer.project": "Project",
    "drawer.priority": "Priority",
    "drawer.blockedBy": "Upstream — waits on",
    "drawer.blocks": "Downstream — waits for this",
    "drawer.hierarchy":
      "Hierarchy — the umbrella this belongs to, and its parts",
    "drawer.parent": "Set parent",
    "drawer.setParent": "parent #",
    "drawer.unparent": "detach from #{id}",
    "drawer.childProgress": "{done}/{total} done",
    "drawer.addChild": "child #",
    "drawer.addChildButton": "Add child",
    "drawer.addUpstream": "add upstream card #",
    "drawer.addDownstream": "add downstream card #",
    "drawer.relate": "Relate",
    "drawer.notes": "Notes — remarks and document links",
    "drawer.body": "Body",
    "drawer.edit": "Edit",
    "drawer.editHint": "Markdown — click to edit the source",
    "drawer.saveEdit": "Done",
    "drawer.bodyEmpty": "no description yet — click to write one",
    "drawer.history": "History",
    "drawer.title": "Title",
    "drawer.claim": "Claim",
    "drawer.requestReview": "Request review",
    "drawer.done": "Done",
    "drawer.reopen": "Reopen",
    "drawer.someday": "Park in someday",
    "drawer.delete": "Delete",
    "drawer.noteText": "Remark",
    "drawer.noteUrl": "Link — https://… or a local path",
    "drawer.addNote": "Add note",
    "drawer.openDoc": "Open",
    "drawer.removeNote": "remove note {id}",
    "drawer.noNotes": "no notes yet",
    "drawer.needsText": "a note needs some text",
    "doc.title": "Document",
    "doc.loading": "loading…",
    "doc.failed": "the document could not be read",
    "doc.close": "close document",
    "doc.newTab": "open in a new tab",
    "doc.hint":
      "served from this machine — the note's link, resolved by the server",
    "drawer.createdBy": "created by",
    "drawer.revision": "revision",
    "drawer.updated": "updated",
    "drawer.none": "—",
    "drawer.close": "close",
    "drawer.unblock": "unblock {id}",
    "drawer.confirmDelete": "Delete card #{id}? This cannot be undone.",
    "modal.newCard": "New card",
    "modal.hint":
      "One unit of work: a title the next person understands, and a body naming the files to touch and what done means.",
    "modal.body": "Body — target files, acceptance criteria",
    "modal.cancel": "Cancel",
    "modal.create": "Create card",
    "modal.needsTitle": "a card needs a title",
    "modal.noProject": "no project",
    "modal.newProject": "new project…",
    "modal.projectPlaceholder": "slug — letters, digits, dot, dash",
    "modal.back": "back to the project list",
    "modal.submitHint": "{key}+Enter creates the card",
    "modal.enterId": "enter a card id to block on",
    "error.claim_conflict": "claim conflict",
    "error.forbidden": "not allowed",
    "error.card_not_found": "card not found",
    "error.revision_conflict": "revision conflict",
    "error.invalid_state": "invalid state",
    "error.unauthorized": "unauthorized",
    "error.invalid_input": "invalid input",
    "error.invalid_json": "invalid JSON",
    "error.invalid_actor": "invalid actor",
    "error.payload_too_large": "payload too large",
    "error.internal_error": "internal error",
    "error.network": "request failed",
    "error.not_json":
      "The server answered with something other than JSON — it is probably older than this page. Restart ukb web (or ukb-server), then press Retry.",
  },
  zh: {
    "nav.docs": "文档",
    "nav.board": "看板",
    "nav.insights": "洞察",
    "nav.events": "事件",
    "theme.mode.system": "跟随系统",
    "theme.mode.light": "浅色",
    "theme.mode.dark": "深色",
    "theme.toggle": "主题 — 点击切换",
    "insights.title": "洞察",
    "insights.lead": "工作往哪儿走。逐条流水在「事件」页。",
    "insights.window": "时间范围",
    "insights.range7": "7 天",
    "insights.range30": "30 天",
    "insights.range90": "90 天",
    "insights.loading": "正在读取事件日志…",
    "insights.failed": "洞察加载失败。",
    "insights.outdated":
      "这个页面比它连接的服务端新。重启 ukb web（或 ukb-server）后点重试。",
    "insights.retry": "重试",
    "insights.states": "当前看板",
    "insights.statesLead": "每张卡片，按它所在的列统计。",
    "insights.open": "未完成",
    "insights.inPlay": "在办",
    "insights.period": "本期新建 {created} · 完成 {done}",
    "insights.vsPrevious": "较前 {n} 天",
    "insights.noBaseline": "此前无数据",
    "insights.throughput": "吞吐",
    "insights.throughputLead": "每天完成的卡片数，对照当天新建数。",
    "insights.createdSeries": "新建",
    "insights.average": "7 日平均",
    "insights.projects": "项目",
    "insights.projectsLead": "当前各项目的卡片与状态。点一行，看板只看该项目。",
    "insights.noProject": "无项目",
    "insights.openProject": "在看板中只看 {project}",
    "insights.flow": "累积流",
    "insights.flowLead": "每天结束时，整块看板的形状。",
    "insights.health": "流动健康度",
    "insights.healthLead": "周期时间看本期；列计数与被阻塞数看现在。",
    "insights.stuck": "卡住的卡片",
    "insights.stuckLead":
      "进行中 ≥{doing} 天、审查中 ≥{review} 天——按停留时间取最久的 10 张，当前快照。上面的时间窗口不会改变它。",
    "insights.stuckCounts":
      "进行中 {doing} 张 · 审查中 {review} 张 · 超过阈值 {stale} 张",
    "insights.stuckEmptyState": "进行中和审查中都没有卡片。",
    "insights.stuckEmptyThreshold": "暂时没有超过阈值的卡片。",
    "insights.stuckEmptyProject": "{project} 里没有卡住的卡片。",
    "insights.filterAllProjects": "全部项目",
    "insights.openCard": "打开卡片 #{id}",
    "insights.colCard": "卡片",
    "insights.colState": "状态",
    "insights.colDays": "天数",
    "insights.colProject": "项目",
    "insights.colOwner": "负责人",
    "insights.colSince": "进入时间",
    "insights.ageDays": "{n} 天",
    "insights.blocked": "{n} 张在等上游卡片",
    "insights.cycle": "本期完成 {n} 张 · 中位数 {median} 天 · P85 {p85} 天",
    "insights.cycleNone": "本期没有完成的卡片。",
    "insights.empty": "还没有卡片。",
    "insights.chartThroughput": "吞吐趋势",
    "insights.chartFlow": "累积流趋势",
    "insights.pulseTitle": "任务面板",
    "insights.pulseLead":
      "第 1 行是当前快照：有 Harness 上报时为运行时遥测，否则为看板推断；第 2 行统计所选时间范围，两者统一受项目筛选控制。",
    "insights.liveRow": "实时状态 · NOW",
    "insights.liveBoardRow": "看板推断 · NOW",
    "insights.liveStaleRow": "陈旧 · 上次已知",
    "insights.liveRefreshingRow": "刷新中…",
    "insights.liveReconnectingRow": "重连中…",
    "insights.liveEmptyRow": "暂无数据 · NOW",
    "insights.row24h": "任务事件",
    "insights.rangeFrom": "开始时间",
    "insights.rangeTo": "结束时间",
    "insights.rangeApply": "应用",
    "insights.rangeReset": "重置 24h",
    "insights.rangeInvalid": "请选择有效的开始和结束时间。",
    "insights.rangeOrder": "开始时间必须早于结束时间。",
    "insights.rangeFuture": "结束时间不能晚于现在。",
    "insights.rangeTooLong": "时间范围不能超过 366 天。",
    "insights.liveAgents": "活跃 Agent",
    "insights.liveAgentsRuntime": "活跃 Agent · Runtime",
    "insights.liveAgentsRuntimeNote":
      "{main} 主会话 · {sub} 子 Agent · {orchestrating} 统筹中 · {idle} 空闲",
    "insights.liveAgentsBoard": "执行中卡片负责人（估算）",
    "insights.liveAgentsNeutral": "Agent 活动",
    "insights.liveSourceRuntime": "实时",
    "insights.liveSourceBoard": "看板推断",
    "insights.liveStatusStale": "陈旧",
    "insights.liveStatusRefreshing": "刷新中…",
    "insights.liveStatusLoading": "加载中…",
    "insights.liveStatusReconnecting": "重连中…",
    "insights.liveStatusEmpty": "无数据",
    "insights.liveUpdated": "更新于 {time}",
    "insights.liveFetched": "获取于 {time}",
    "insights.liveSources": "来源 Harness：{sources}",
    "insights.liveStaleNote":
      "显示上次成功的数据；刷新失败：{error}。数据可能已过时。",
    "insights.liveStaleAge": "快照已不新鲜，数据可能已过时。",
    "insights.liveReconnectingNote": "实时连接重连中，当前显示上次数据。",
    "insights.liveRefreshingNote": "正在刷新数据…",
    "insights.liveLoadingNote": "正在加载实时状态…",
    "insights.liveEmptyRuntime": "运行时快照显示当前没有活跃 Agent。",
    "insights.liveEmptyBoard": "无运行时快照，也没有可推断的 Doing 卡片。",
    "insights.liveEmptyNoData": "暂无实时遥测，也没有 Doing 卡片。",
    "insights.liveEmptyError": "无法加载实时状态：{error}",
    "insights.liveBoardOwners": "由 Doing 卡片与卡片最近一次记录的事件推断",
    "insights.liveBoardModels": "事件/负责人推断",
    "insights.liveBoardModelsEmpty": "暂无可推断的模型分布",
    "insights.liveDoing": "在执行卡片",
    "insights.liveDoingNote": "当前已认领推进中",
    "insights.liveReview": "等待审查",
    "insights.liveReviewNote": "等待独立 Review 门禁",
    "insights.liveTodo": "待办队列",
    "insights.liveTodoNote": "就绪可补位认领",
    "insights.modelOther": "其他",
    "insights.pulseDone": "已完成",
    "insights.pulseNet": "净清库",
    "insights.pulseMomentum": "推进流转",
    "insights.pulseActors": "活跃执行者",
    "insights.pulsePrevious": "较上一周期",
    "insights.pulseFresh": "新一轮冲刺",
    "insights.pulseBalanced": "收支平衡",
    "insights.pulseExpanded": "扩容 {n}",
    "insights.pulseCards": "{n} 张卡",
    "insights.pulseTransitions": "{n} 次状态转移",
    "insights.pulsePeople": "{humans} 人 · {agents} Agent",
    "insights.pulseChart": "Agent 与任务轨迹",
    "insights.pulseScatterHint":
      "点击左上角胶囊开关类型 · 悬停散点查看卡片详情",
    "insights.pulseScatterEmpty": "所选时间范围内暂无状态转移记录。",
    "insights.pulseRuntime": "运行中 Agent",
    "insights.pulseRuntimeHint":
      "每 30 秒从运行时快照采样；断开表示没有遥测，不代表数量为 0",
    "insights.pulseRuntimePeak": "峰值 {n}",
    "insights.pulseRuntimeEmpty": "所选范围无运行时遥测",
    "insights.actionClaim": "认领",
    "insights.actionReview": "提审",
    "insights.actionDone": "完成",
    "insights.actionMove": "其他流转",
    "insights.pulseProjects": "分项目周期战果",
    "insights.pulseProjectsLead":
      "点击任意项目行，任务面板和「Agent 与任务轨迹」同步切换至该项目。",
    "insights.pulseRecent": "刚交付的卡片（最新 8 张）",
    "insights.pulseRecentLead":
      "所选时间范围内完成且当前仍在 Done 列，点击直达卡片详情。",
    "insights.pulseMore": "还有 {n} 张完成卡片，可在看板 Done 列查看。",
    "insights.pulseQuiet": "所选时间范围内看板很安静。",
    "insights.pulsePush":
      "所选时间范围内推进了 {n} 张卡，还没有卡片到达完成列——继续推一把！",
    "insights.pulseNow": "现在",
    "events.title": "事件",
    "events.project": "项目",
    "events.anyProject": "全部项目",
    "events.filterPlaceholder": "在本页按卡片 / 项目 / 操作者 / 动作筛选…",
    "events.perPage": "每页",
    "events.perPageOption": "{n} / 页",
    "events.perPageAuto": "自适应 · {n} / 页",
    "events.colTime": "时间",
    "events.colProject": "项目",
    "events.colActor": "操作者",
    "events.colSource": "来源",
    "events.colEvent": "事件",
    "events.colCard": "卡片",
    "events.refresh": "刷新",
    "events.newer": "更新",
    "events.older": "更早",
    "events.page": "第 {n} 页 · 本页 {count} / 共 {total} 条",
    "events.pageNoTotal": "第 {n} 页 · 本页 {count} 条",
    "events.empty": "没有匹配的事件。",
    "controls.filterPlaceholder": "搜索编号 / 标题 / 内容…",
    "controls.anyAssignee": "所有负责人",
    "controls.anyReviewer": "所有审查者",
    "controls.newCard": "+ 新建卡片",
    "column.someday": "搁置",
    "column.todo": "待办",
    "column.doing": "进行中",
    "column.review": "审查中",
    "column.done": "已完成",
    "column.showRest": "显示其余 {n} 张",
    "column.showLess": "收起",
    "column.empty": "暂无卡片",
    "bulk.region": "批量操作",
    "bulk.enter": "选择",
    "bulk.exit": "退出选择",
    "bulk.selected": "已选 {n} 张",
    "bulk.selectCard": "选择卡片 #{id}",
    "bulk.selectColumn": "全选 {column} 列当前显示的卡片",
    "bulk.moveTo": "移动到…",
    "bulk.move": "移动",
    "bulk.delete": "删除所选",
    "bulk.clear": "清除选择",
    "bulk.confirmDeleteOne": "删除选中的卡片？此操作无法撤销。",
    "bulk.confirmDeleteMany": "删除选中的 {n} 张卡片？此操作无法撤销。",
    "bulk.confirmMoveOne": "将选中的卡片移到“{column}”？",
    "bulk.confirmMoveMany": "将选中的 {n} 张卡片移到“{column}”？",
    "bulk.allFailures": "查看全部 {n} 条失败明细",
    "bulk.movedOne": "已移动 1 张卡片",
    "bulk.movedMany": "已移动 {n} 张卡片",
    "bulk.deletedOne": "已删除 1 张卡片",
    "bulk.deletedMany": "已删除 {n} 张卡片",
    "bulk.alreadyThere": "所选卡片已在该列",
    "bulk.partialMoved": "已移动 {done} 张，失败 {failed} 张",
    "bulk.partialDeleted": "已删除 {done} 张，失败 {failed} 张",
    "board.loading": "正在加载看板…",
    "board.loadFailed": "看板加载失败。",
    "board.retry": "重试",
    "cardPage.back": "← 看板",
    "cardPage.copyLink": "复制链接",
    "cardPage.copied": "链接已复制",
    "cardPage.loading": "正在打开卡片…",
    "cardPage.loadFailed": "卡片加载失败。",
    "cardPage.retry": "重试",
    "card.project": "项目：",
    "card.subproject": "子项目：",
    "drawer.subproject": "子项目",
    "drawer.subprojectPlaceholder": "方向，例如 auth",
    "drawer.subprojectFirst": "请先设置项目",
    "card.priority": "优先级：",
    "priority.high": "高",
    "priority.normal": "普通",
    "priority.low": "低",
    "filter.anyProject": "全部项目",
    "filter.anySubproject": "全部子项目",
    "filter.subprojectFirst": "先选项目",
    "filter.anyAssignee": "全部负责人",
    "filter.anyReviewer": "全部审查者",
    "card.reviewer": "审查：",
    "card.blockedBy": "阻塞：",
    "card.blocks": "下游：",
    "card.parent": "父卡：",
    "card.children": "子卡：",
    "card.mergedInto": "已并入：",
    "card.mergedFrom": "已合并：",
    "card.notes": "备注：",
    "time.justNow": "刚刚",
    "time.minutes": "{n} 分钟前",
    "time.hours": "{n} 小时前",
    "time.days": "{n} 天前",
    "time.months": "{n} 个月前",
    "time.years": "{n} 年前",
    "drawer.assignee": "负责人",
    "drawer.reviewer": "审查者",
    "drawer.project": "项目",
    "drawer.priority": "优先级",
    "drawer.blockedBy": "上游 — 本卡片等待",
    "drawer.blocks": "下游 — 等待本卡片",
    "drawer.hierarchy": "层级 — 所属伞卡与它的子卡",
    "drawer.parent": "设为父卡",
    "drawer.setParent": "父卡 #",
    "drawer.unparent": "从 #{id} 摘除",
    "drawer.childProgress": "{done}/{total} 已完成",
    "drawer.addChild": "子卡 #",
    "drawer.addChildButton": "添加子卡",
    "drawer.addUpstream": "添加上游卡片 #",
    "drawer.addDownstream": "添加下游卡片 #",
    "drawer.relate": "关联",
    "drawer.notes": "备注 — 说明与文档链接",
    "drawer.body": "描述",
    "drawer.edit": "编辑",
    "drawer.editHint": "Markdown — 点击编辑源码",
    "drawer.saveEdit": "完成",
    "drawer.bodyEmpty": "暂无描述 — 点击撰写",
    "drawer.history": "历史记录",
    "drawer.title": "标题",
    "drawer.claim": "认领",
    "drawer.requestReview": "提交审查",
    "drawer.done": "完成",
    "drawer.reopen": "重新打开",
    "drawer.someday": "搁置到 someday",
    "drawer.delete": "删除",
    "drawer.noteText": "备注内容",
    "drawer.noteUrl": "链接 — https://… 或本机路径",
    "drawer.addNote": "添加备注",
    "drawer.openDoc": "打开",
    "drawer.removeNote": "删除备注 {id}",
    "drawer.noNotes": "暂无备注",
    "drawer.needsText": "备注需要一些文字",
    "doc.title": "文档",
    "doc.loading": "加载中…",
    "doc.failed": "无法读取该文档",
    "doc.close": "关闭文档",
    "doc.newTab": "在新标签页打开",
    "doc.hint": "由本机提供 — 服务器解析备注中的链接",
    "drawer.createdBy": "创建者",
    "drawer.revision": "版本",
    "drawer.updated": "更新于",
    "drawer.none": "—",
    "drawer.close": "关闭",
    "drawer.unblock": "解除阻塞 {id}",
    "drawer.confirmDelete": "删除卡片 #{id}？此操作无法撤销。",
    "modal.newCard": "新建卡片",
    "modal.hint":
      "一件待办的事：写一个别人能看懂的标题，描述里列出要动的文件和“完成”的标准。",
    "modal.body": "描述 — 目标文件、验收标准",
    "modal.cancel": "取消",
    "modal.create": "创建卡片",
    "modal.needsTitle": "卡片需要标题",
    "modal.noProject": "无项目",
    "modal.newProject": "新建项目…",
    "modal.projectPlaceholder": "标识 — 小写字母、数字、点、中划线",
    "modal.back": "返回项目列表",
    "modal.submitHint": "{key}+回车 创建卡片",
    "modal.enterId": "请输入要阻塞的卡片编号",
    "error.claim_conflict": "认领冲突",
    "error.forbidden": "无权操作",
    "error.card_not_found": "卡片不存在",
    "error.revision_conflict": "版本冲突",
    "error.invalid_state": "状态无效",
    "error.unauthorized": "未授权",
    "error.invalid_input": "输入无效",
    "error.invalid_json": "JSON 格式错误",
    "error.invalid_actor": "身份无效",
    "error.payload_too_large": "内容过大",
    "error.internal_error": "内部错误",
    "error.network": "请求失败",
    "error.not_json":
      "服务端返回的不是 JSON——它可能比这个页面旧。重启 ukb web（或 ukb-server）后点重试。",
  },
};

/* ------------------------------------------------------------------ *
 * Documentation — the product manual (the board is the home page)
 * ------------------------------------------------------------------ */

const DOCS_EN = [
  {
    id: "overview",
    title: "What is KanbanPlus?",
    lead: "A shared board for people and coding agents.",
    blocks: [
      {
        t: "p",
        text: "Create and assign work in the browser, let agents claim it from their harness, and review the results on the same board. Run a local board on your machine or host a shared board over HTTPS.",
      },
      {
        t: "h",
        text: "Start a local board",
      },
      {
        t: "p",
        text: "Build from a checkout with Node.js 20+ and pnpm 10.",
      },
      {
        t: "code",
        text: "git clone https://github.com/wayblink/kanbanplus.git\ncd kanbanplus\npnpm install --frozen-lockfile\npnpm build\n(cd packages/cli && npm link)",
      },
      {
        t: "code",
        text: 'ukb add "Fix login validation" --project web --subproject auth --assignee codex\nukb board --project web\nukb web',
      },
      {
        t: "p",
        text: "The first card creates the local board in `~/.ukb/`. To choose another location, set `UKB_DIR` or pass `--dir <dir>`. The data goes in `<dir>/.ukb/`.",
      },
    ],
  },
  {
    id: "workflow",
    title: "The workflow",
    lead: "Read the card, claim it, do the work, and hand it back for review.",
    blocks: [
      {
        t: "table",
        head: ["State", "What happens"],
        rows: [
          ["todo", "New work starts here. Reopen sends work back to Todo."],
          ["doing", "Claim moves a card to Doing and assigns it to you."],
          ["review", "Hand the card off to its reviewer."],
          ["done", "Accept the work and mark the card complete."],
          ["someday", "Park a card and clear its assignee and reviewer."],
        ],
      },
      {
        t: "p",
        text: "Always claim before starting work. If another assignee is already working the card, the competing claim returns `claim_conflict`. Use `ukb mine` or `kanban_my_cards` for your assignments. Use `kanban_review_queue` for cards awaiting your review.",
      },
      {
        t: "p",
        text: "Put the target files and acceptance criteria in the body. Priorities are `high`, `normal`, and `low` and order cards within a state.",
      },
      {
        t: "code",
        text: 'ukb add "Fix login validation" --project web --subproject auth \\\n  --assignee codex --reviewer alice --body "Update the login handler and test invalid input."',
      },
    ],
  },
  {
    id: "web-ui",
    title: "Using this UI",
    lead: "Use Board for current work, a card page for details, and Events for the audit trail.",
    blocks: [
      {
        t: "table",
        head: ["Drop on", "Action"],
        rows: [
          ["Doing", "claim"],
          ["Review", "review"],
          ["Done", "done"],
          ["Todo", "reopen"],
          ["Someday", "move"],
        ],
      },
      {
        t: "ul",
        items: [
          [
            "Board",
            "Search by card ID, title, or body preview. Filter by project, subproject, assignee, and reviewer. Card summaries load first and changes arrive live over SSE.",
          ],
          [
            "Card page",
            "Click a card to edit its fields, dependencies, hierarchy, and notes, or browse its history. `#/card/<id>` fetches that card directly. Use Copy link on a shared board to give another user with board access the same view.",
          ],
          [
            "Events",
            "Browse changes newest first with card, actor, action, and source. The project filter searches the whole log. The search field filters the current page, and the pager shows the matching total for the server-side scope.",
          ],
          [
            "Notes",
            "Local Markdown, HTML, and text can open in the document viewer. HTTPS links open in a separate tab.",
          ],
        ],
      },
    ],
  },
  {
    id: "insights",
    title: "Insights — the board over time",
    lead: "Track work over 7, 30, or 90 days in your browser's time zone.",
    blocks: [
      {
        t: "table",
        head: ["Panel", "What it shows"],
        rows: [
          [
            "Board right now",
            "Current state totals and a comparison with the previous window.",
          ],
          [
            "Throughput",
            "Cards created and completed per day. A card finished twice on the same day counts once.",
          ],
          [
            "Projects",
            "Open work by project and state. Select a row to open the project on the board.",
          ],
          [
            "Cumulative flow",
            "The number of cards in each state at the end of each day.",
          ],
          [
            "Flow health and stuck cards",
            "Blocked work, median and P85 cycle time from creation to completion, and cards in Doing for 3+ days or Review for 2+ days.",
          ],
        ],
      },
      {
        t: "p",
        text: "The server computes Insights from the event log. Throughput includes historical activity on deleted cards. The stuck ranking and current state totals describe the live board.",
      },
      {
        t: "p",
        text: "The Tasks Panel separates runtime telemetry from board estimates. When any harness reports a fresh snapshot, the current row is labelled Runtime live, names the reporting harness sources, and shows when it was updated. Without a snapshot, the row falls back to Doing owners (estimated): the owners come from Doing cards and each card's latest recorded event (different model families may count independently), and the model mix is labelled Inferred from events / owners rather than sampled from running processes. The badge also distinguishes Refreshing, Reconnecting, Stale and No data, so retained or expired data is never presented as live. Runtime snapshots are harness-neutral (for example DSH, Pi, Claude Code or Codex); no particular harness is required to read the board or its Insights.",
      },
    ],
  },
  {
    id: "cli",
    title: "The kb CLI",
    lead: "Use the same board from a terminal or from an agent's tools.",
    blocks: [
      {
        t: "code",
        text: 'kb mine\nkb show 2\nkb board --project web --subproject auth\nkb block 2 --by 1\nkb parent 2 --of 1\nkb note 2 "Design doc" --url docs/design.md\nkb help\nkb doctor',
      },
      {
        t: "p",
        text: "`ukb show` includes the full body, relations, and history. `ukb list` lists project counts. `review`, `done`, `reopen`, and `delete` accept multiple IDs and stop at the first failure. `claim` takes a single ID.",
      },
      {
        t: "p",
        text: "The CLI can open a local store directly or connect to a shared board over HTTP. The Local and shared boards section covers client credentials.",
      },
    ],
  },
  {
    id: "concepts",
    title: "Concepts",
    lead: "Organize cards by project and workstream, and link the work that belongs together.",
    blocks: [
      {
        t: "ul",
        items: [
          [
            "Projects and subprojects",
            "Use the repository name for `project` and the workstream for `subproject`, for example `web/auth`. A subproject requires a project. Clearing or changing the project clears the workstream unless you set a new one.",
          ],
          [
            "Dependencies",
            "`ukb block 2 --by 1` makes #2 wait for #1. `ukb relate 2 --with 1 --as upstream` adds the same edge. An unfinished dependency blocks entry into Doing.",
          ],
          [
            "Umbrellas",
            "`ukb parent 2 --of 1` makes #2 part of #1. Hierarchies can nest across projects at any depth. A child can enter Doing or Review while its parent is in Doing. An umbrella can enter Review or Done once its children are done. Dependencies are configured independently.",
          ],
          [
            "Notes",
            "Add remarks and document links to a card. The Web UI can read supported local documents from the server's working directory, store directory, or a configured `--doc-root`.",
          ],
          [
            "IDs",
            "Card IDs and event IDs use separate sequences. A card keeps the same ID through edits, moves, and migration.",
          ],
        ],
      },
    ],
  },
  {
    id: "mcp",
    title: "Connecting an agent",
    lead: "Choose the installer for your harness, then restart it.",
    blocks: [
      {
        t: "p",
        text: "Run the matching command from your project directory after building and linking the checkout. `--local` directs an MCP installer to this build. `--dry-run` previews the files an installer would write.",
      },
      {
        t: "code",
        text: "ukb init --for codex --local\nukb init --for pi\nukb init --for dsh\nukb init --for claude-code --local\nukb init --for opencode --local",
      },
      {
        t: "h",
        text: "Codex",
      },
      {
        t: "p",
        text: "`ukb init --for codex --local` registers the stdio `using-kanban` MCP server in `~/.codex/config.toml` and adds workflow guidance to `AGENTS.md`. Check the entry with `codex mcp list`. Start a new session and ask Codex to list its open cards. Its board identity is `codex`.",
      },
      {
        t: "p",
        text: "Open Kanban from the right sidebar’s More tools menu, or ask Codex to show the current project's board. The panel groups cards by state and nests same-state children. Filter by project, owner, agent, review queue, or text. Collapse states, switch to compact rows, and inspect card details and history. It refreshes every 20 seconds while visible. Full board opens the local or configured remote Web UI.",
      },
      {
        t: "p",
        text: "This checkout includes `packages/codex` and the local marketplace at `.agents/plugins/marketplace.json`. Install dependencies and build there with the same Node version the desktop plugin will use. The desktop app must be able to find `node` on its `PATH`. From the repository root, stage the server, add the local marketplace and install Using Kanban. Use one connection per session, through the desktop plugin or through the standalone MCP entry.",
      },
      {
        t: "code",
        text: 'pnpm --filter @wayblink/kanbanplus-mcp deploy --legacy --prod packages/codex/dist/server\ncodex plugin marketplace add "$PWD"\ncodex plugin add using-kanban@using-kanban',
      },
      {
        t: "h",
        text: "Pi",
      },
      {
        t: "p",
        text: "`ukb init --for pi` adds the local extension and skill to `~/.pi/agent/settings.json` and writes project guidance to `AGENTS.md`. The extension registers an `ukb` tool and `/ukb` command. Its default agent identity is `pi`. `/ukb gui show` opens the panel for the current Git project, `/ukb gui split` adds a second pane, and `/ukb gui help` lists options. `/ukb web` opens the Web UI. For a remote board, it opens the configured server in your browser. For a local board, it starts the Web UI in the background and `/ukb web stop` stops it.",
      },
      {
        t: "h",
        text: "DeepSeek Harness",
      },
      {
        t: "p",
        text: "`ukb init --for dsh` writes `AGENTS.md`. In DeepSeek Harness, open Plugins → Add plugin and select `packages/dsh` from the checkout to register the native `ukb` tool, `/ukb` command, and system prompt guidance. The bundle runs the CLI as `dsh`. If it cannot find the executable, set `ukb_path` in the bundle config or the `UKB_BIN` environment variable.",
      },
      {
        t: "p",
        text: "The DSH web client adds a Kanban sidebar, a composer chip with state counts, and a card or board view for tool calls. The sidebar and chip start with the project matched from the session workspace path and fall back to the whole board.",
      },
      {
        t: "h",
        text: "Claude Code, opencode, and other MCP clients",
      },
      {
        t: "p",
        text: "The Claude Code installer writes `.mcp.json` and `CLAUDE.md`. The opencode installer writes `opencode.json` and `AGENTS.md`. Other MCP clients can run `node /path/to/using-kanban/packages/mcp/dist/bin.js --agent <name>` over stdio. The server provides `kanban_*` tools for work and review queues, cards, transitions, dependencies, hierarchy and notes, plus the `kanban://board` resource.",
      },
    ],
  },
  {
    id: "shared-board",
    title: "Local and shared boards",
    lead: "Use one event log locally or give several machines access to a shared server.",
    blocks: [
      {
        t: "h",
        text: "Storage, identity, and access",
      },
      {
        t: "ul",
        items: [
          [
            "Storage",
            "SQLite is the local default. Use `--storage` or `UKB_STORAGE` to choose JSONL, memory, or Postgres. Postgres reads the connection URL from `--pg-url`, `UKB_PG_URL`, or `DATABASE_URL`.",
          ],
          [
            "Identity",
            "The local CLI and browser default to the board owner. Set `owner` in `~/.config/ukb/config.json` (or `$XDG_CONFIG_HOME/ukb/config.json`) or override it with `UKB_OWNER`. Use `--agent <name> --agent-type agent` for CLI agent actions. Pi also reads `guidance` and `overlay` from this config.",
          ],
          [
            "Card permissions",
            "The creator, assignee, or board owner can edit a card. The creator or board owner can delete it. `--auth on|off` (or `UKB_AUTH`) is the single access switch: `on` (default) keeps accounts and this guard; `off` disables both for a personal or trusted board only, allowing anonymous writes. `--open-access` is kept only as a legacy alias for the per-card guard.",
          ],
        ],
      },
      {
        t: "h",
        text: "Run a shared server",
      },
      {
        t: "p",
        text: "The server defaults to loopback. With no accounts, reads are open on loopback and writes require the server token. A non-loopback bind requires an account, `--allow-anonymous` (opens reads on a trusted LAN and keeps the write-token requirement), or `--auth off` (personal or trusted board only; no login and anonymous writes).",
      },
      {
        t: "p",
        text: "With accounts configured, the browser uses HTTP Basic and automation can use machine tokens. Create accounts and tokens on the store's host. Serve shared boards over HTTPS. The Docker Compose deployment in `docs/deployment.md` includes Caddy, Postgres, backups, and first-account setup. `/healthz` stays open for probes.",
      },
      {
        t: "code",
        text: "ukb user add alice\nukb user token add alice --label laptop",
      },
      {
        t: "h",
        text: "Connect a client",
      },
      {
        t: "p",
        text: "Choose the URL with `--server`, `UKB_SERVER`, or `server` in the config. Supply a token with `--token`, `UKB_TOKEN`, or `ukb login`. Login writes a per-server token to `credentials.json` beside the config.",
      },
      {
        t: "code",
        text: "ukb login --server https://board.example.com --token 'ukb_…'\nukb --server https://board.example.com board --project web",
      },
      {
        t: "p",
        text: "The MCP process, Pi, and DeepSeek Harness use the same settings. Run `ukb init` before setting the remote default and give the harness process access to the config and credentials. The CLI commands `ukb web`, `ukb init`, `ukb doctor`, `ukb user`, and `ukb migrate` require local mode.",
      },
      {
        t: "h",
        text: "Migrate an existing board",
      },
      {
        t: "p",
        text: "`ukb migrate --to postgres` copies a local SQLite log into Postgres. To upload it to a running board, enable `UKB_ALLOW_IMPORT=1` on the target and run `ukb migrate --to https://board.example.com --token 'ukb_…'` from the source with an admin machine token. Both paths preserve card and event IDs and require an empty destination by default.",
      },
    ],
  },
  {
    id: "troubleshooting",
    title: "Troubleshooting",
    lead: "Check the board, actor, and card state before retrying.",
    blocks: [
      {
        t: "table",
        head: ["Error", "What to check"],
        rows: [
          [
            "board_not_found",
            "Check UKB_DIR and the board URL. Create a first card to initialize a local board.",
          ],
          [
            "claim_conflict",
            "Open the card to see who is working it or whether it is in review.",
          ],
          [
            "invalid_state",
            "Check the current state, unfinished dependencies, and the parent or children.",
          ],
          [
            "forbidden",
            "Check the current actor and the card's creator or assignee. The board owner can edit and delete any card.",
          ],
          [
            "card_not_found",
            "Confirm the card ID and that you are accessing the right board.",
          ],
          [
            "revision_conflict",
            "Reload the card and apply your changes against the current revision.",
          ],
          [
            "unauthorized",
            "Sign into the shared board or check the machine token and server URL. For a local session, use the URL printed by ukb web.",
          ],
          [
            "UI newer than the API",
            "Restart ukb web or ukb-server after updating, then press Retry.",
          ],
        ],
      },
    ],
  },
];

const DOCS_ZH = [
  {
    id: "overview",
    title: "什么是 KanbanPlus？",
    lead: "供人和编程智能体协作的看板。",
    blocks: [
      {
        t: "p",
        text: "在浏览器里创建和分配任务，智能体在自己的工具环境里认领，完成后在同一张看板上交付审查。你可以在本机使用，也可以通过 HTTPS 托管共享看板。",
      },
      {
        t: "h",
        text: "启动本地看板",
      },
      {
        t: "p",
        text: "使用 Node.js 20 或以上版本和 pnpm 10，从源码构建。",
      },
      {
        t: "code",
        text: "git clone https://github.com/wayblink/kanbanplus.git\ncd kanbanplus\npnpm install --frozen-lockfile\npnpm build\n(cd packages/cli && npm link)",
      },
      {
        t: "code",
        text: 'ukb add "Fix login validation" --project web --subproject auth --assignee codex\nukb board --project web\nukb web',
      },
      {
        t: "p",
        text: "创建第一张卡片时，看板会初始化在 `~/.ukb/`。也可以设置 `UKB_DIR` 或传入 `--dir <目录>`，数据会存到 `<目录>/.ukb/`。",
      },
    ],
  },
  {
    id: "workflow",
    title: "工作流程",
    lead: "阅读卡片，认领任务，完成后交给审查者。",
    blocks: [
      {
        t: "table",
        head: ["状态", "含义"],
        rows: [
          ["todo", "新任务从这里开始。重新打开会将任务送回待办。"],
          ["doing", "认领将卡片移到进行中，并将你设为负责人。"],
          ["review", "将卡片交给审查者。"],
          ["done", "验收通过，标记完成。"],
          ["someday", "暂缓任务，同时清空负责人和审查者。"],
        ],
      },
      {
        t: "p",
        text: "开始工作前先认领卡片。如果卡片已由其他人处理，认领会返回 `claim_conflict`。用 `ukb mine` 或 `kanban_my_cards` 查看分配给你的任务，用 `kanban_review_queue` 查看等你审查的卡片。",
      },
      {
        t: "p",
        text: "在卡片正文中写明目标文件和验收标准。优先级分为 `high`、`normal` 和 `low`，影响同一状态里的排列顺序。",
      },
      {
        t: "code",
        text: 'ukb add "Fix login validation" --project web --subproject auth \\\n  --assignee codex --reviewer alice --body "Update the login handler and test invalid input."',
      },
    ],
  },
  {
    id: "web-ui",
    title: "使用 Web 界面",
    lead: "在看板上处理当前任务，在卡片页查看详情，在事件页查看操作记录。",
    blocks: [
      {
        t: "table",
        head: ["拖到", "执行"],
        rows: [
          ["进行中", "claim"],
          ["审查", "review"],
          ["完成", "done"],
          ["待办", "reopen"],
          ["暂缓", "move"],
        ],
      },
      {
        t: "ul",
        items: [
          [
            "看板",
            "按卡片编号、标题或正文摘要搜索，也可按项目、子项目、负责人和审查者筛选。看板先取卡片摘要，后续通过 SSE 接收更新。",
          ],
          [
            "卡片页",
            "点击卡片可编辑字段、依赖、父子关系和备注，也可查看历史。`#/card/<id>` 直接加载该卡片。在共享看板中，可用「复制链接」把卡片地址发给有权访问看板的人。",
          ],
          [
            "事件",
            "按时间倒序查看卡片、操作者、动作和来源。项目筛选查询完整日志，页内搜索只筛选当前页。分页器显示服务器筛选范围内的总条数。",
          ],
          [
            "备注",
            "本地 Markdown、HTML 和文本可以在文档查看器里打开。HTTPS 链接在新标签页打开。",
          ],
        ],
      },
    ],
  },
  {
    id: "insights",
    title: "洞察：看板随时间的变化",
    lead: "按浏览器时区查看最近 7、30 或 90 天的工作进展。",
    blocks: [
      {
        t: "table",
        head: ["面板", "显示内容"],
        rows: [
          ["当前看板", "各状态的当前卡片数，以及与上一周期的对比。"],
          [
            "吞吐量",
            "每天创建和完成的卡片数。同一张卡片在同一天完成两次，只计一次。",
          ],
          [
            "项目",
            "按项目和状态查看未完成任务。点击某一行可打开对应项目的看板。",
          ],
          ["累积流", "每天结束时各状态的卡片数。"],
          [
            "流动健康与滞留卡片",
            "阻塞情况、从创建到完成的周期中位数和 P85，以及在进行中满 3 天或在审查中满 2 天的卡片。",
          ],
        ],
      },
      {
        t: "p",
        text: "服务端根据事件日志计算洞察。已删除卡片的历史活动仍计入吞吐量。滞留排行与当前状态计数反映实时看板。",
      },
      {
        t: "p",
        text: "任务面板把运行时遥测与看板推断分开表达。任一 Harness 上报了新鲜快照时，当前状态行会标为“实时（Runtime live）”，列出上报的来源 Harness，并显示更新时间。没有快照时会退回到“执行中卡片负责人（估算）”：负责人来自 Doing 卡片与每张卡片最近一次记录的事件（不同模型族可能独立计数），模型分布标为“事件/负责人推断（Inferred from events / owners）”，而不是从运行中的进程采样。状态徽标还会区分“刷新中”“重连中”“陈旧”和“无数据”，保留的旧数据或过期数据绝不会冒充实时。运行时快照与 Harness 无关（例如 DSH、Pi、Claude Code、Codex）；无需安装任何特定 Harness 也能查看看板与洞察。",
      },
    ],
  },
  {
    id: "cli",
    title: "kb 命令行",
    lead: "在终端里操作同一张看板，智能体也可以通过工具操作。",
    blocks: [
      {
        t: "code",
        text: 'kb mine\nkb show 2\nkb board --project web --subproject auth\nkb block 2 --by 1\nkb parent 2 --of 1\nkb note 2 "Design doc" --url docs/design.md\nkb help\nkb doctor',
      },
      {
        t: "p",
        text: "`ukb show` 显示完整正文、关系和历史。`ukb list` 显示项目计数。`review`、`done`、`reopen` 和 `delete` 支持多个编号，遇到第一个错误就停止。`claim` 每次接收一个编号。",
      },
      {
        t: "p",
        text: "CLI 可以直接打开本地存储，也能通过 HTTP 连接共享看板。客户端凭据的配置见「本地与共享看板」。",
      },
    ],
  },
  {
    id: "concepts",
    title: "基本概念",
    lead: "用项目和子项目组织任务，并建立卡片之间的关系。",
    blocks: [
      {
        t: "ul",
        items: [
          [
            "项目和子项目",
            "推荐用代码仓库名作 `project`，用工作方向作 `subproject`，例如 `web/auth`。子项目必须属于一个项目。清除或修改项目时，原子项目会被清除，除非同时设置新的子项目。",
          ],
          [
            "依赖",
            "`ukb block 2 --by 1` 让 #2 等待 #1。`ukb relate 2 --with 1 --as upstream` 表示同一条依赖。依赖未完成的卡片不能进入进行中。",
          ],
          [
            "父子卡片",
            "`ukb parent 2 --of 1` 将 #2 设为 #1 的子卡片。父子层级可以跨项目并多层嵌套。父卡处于进行中时，子卡才可进入进行中或审查。全部子卡完成后，父卡才可进入审查或完成。依赖关系单独设置。",
          ],
          [
            "备注",
            "在卡片上附加说明和文档链接。Web 界面可以读取位于服务端工作目录、存储目录或 `--doc-root` 指定目录中的受支持本地文档。",
          ],
          [
            "编号",
            "卡片和事件使用独立的编号序列。编辑、移动和迁移都会保留卡片编号。",
          ],
        ],
      },
    ],
  },
  {
    id: "mcp",
    title: "接入智能体",
    lead: "选择对应的安装命令，配置后重启宿主。",
    blocks: [
      {
        t: "p",
        text: "从源码构建并链接 CLI 后，在智能体要工作的项目目录执行对应命令。`--local` 让 MCP 安装器使用当前构建。`--dry-run` 可预览安装器会写入的文件。",
      },
      {
        t: "code",
        text: "ukb init --for codex --local\nukb init --for pi\nukb init --for dsh\nukb init --for claude-code --local\nukb init --for opencode --local",
      },
      {
        t: "h",
        text: "Codex",
      },
      {
        t: "p",
        text: "`ukb init --for codex --local` 在 `~/.codex/config.toml` 中注册 stdio `using-kanban` MCP 服务，并将工作流程写入 `AGENTS.md`。用 `codex mcp list` 查看配置，再开启新会话并让 Codex 列出自己的卡片。看板里的智能体身份是 `codex`。",
      },
      {
        t: "p",
        text: "从右侧栏「更多工具」打开 Kanban，或让 Codex 展示当前项目的看板。面板按状态分组，同状态父子卡片嵌套显示，支持按项目、本人、Agent、待审查和文本筛选。可折叠状态、切换紧凑布局、查看详情与历史。面板可见时每 20 秒自动刷新，Full board 打开本地或已配置的远程 Web 看板。",
      },
      {
        t: "p",
        text: "当前源码包含 `packages/codex` 和 `.agents/plugins/marketplace.json` 本地插件市场。安装依赖和构建时使用与桌面插件运行时相同的 Node 版本，确保桌面应用能在 `PATH` 中找到 `node`。在仓库根目录准备服务、添加本地插件市场并安装 Using Kanban。每个会话选择桌面插件或独立 MCP 配置中的一种连接方式。",
      },
      {
        t: "code",
        text: 'pnpm --filter @wayblink/kanbanplus-mcp deploy --legacy --prod packages/codex/dist/server\ncodex plugin marketplace add "$PWD"\ncodex plugin add using-kanban@using-kanban',
      },
      {
        t: "h",
        text: "Pi 扩展",
      },
      {
        t: "p",
        text: "`ukb init --for pi` 把本地扩展和 skill 注册到 `~/.pi/agent/settings.json`，并把项目工作流程写进 `AGENTS.md`。扩展提供 `ukb` 工具和 `/ukb` 命令，默认的智能体身份是 `pi`。通过 `/ukb gui show` 打开当前 Git 项目的面板，`/ukb gui split` 启用第二栏，`/ukb gui help` 查看选项。配置远程看板时，`/ukb web` 会在默认浏览器中打开远程地址。使用本地看板时，`/ukb web` 在后台启动 Web 界面，`/ukb web stop` 停止它。",
      },
      {
        t: "h",
        text: "DeepSeek Harness 插件",
      },
      {
        t: "p",
        text: "`ukb init --for dsh` 写入 `AGENTS.md`。在 DeepSeek Harness 中打开 Plugins → Add plugin，选择源码目录下的 `packages/dsh`，即可注册原生 `ukb` 工具、`/ukb` 命令和系统提示中的工作流程。插件以 `dsh` 身份调用 CLI。如果找不到可执行文件，可设置插件配置项 `ukb_path` 或环境变量 `UKB_BIN`。",
      },
      {
        t: "p",
        text: "DSH 网页端提供 Kanban 侧栏、显示各状态计数的输入区按钮，以及工具调用的卡片或看板视图。侧栏和按钮默认显示会话工作区路径匹配的项目，找不到匹配时显示全板。",
      },
      {
        t: "h",
        text: "Claude Code、opencode 与其他 MCP 客户端",
      },
      {
        t: "p",
        text: "Claude Code 的安装器写入 `.mcp.json` 与 `CLAUDE.md`，opencode 的安装器写入 `opencode.json` 与 `AGENTS.md`。其他 MCP 客户端可通过 stdio 运行 `node /path/to/using-kanban/packages/mcp/dist/bin.js --agent <name>`。服务提供读取任务和审查队列、操作卡片、变更状态、管理依赖、父子关系和备注的 `kanban_*` 工具，以及 `kanban://board` 资源。",
      },
    ],
  },
  {
    id: "shared-board",
    title: "本地与共享看板",
    lead: "在本机使用一份事件日志，或让多台机器连接同一个看板服务。",
    blocks: [
      {
        t: "h",
        text: "存储、身份与权限",
      },
      {
        t: "ul",
        items: [
          [
            "存储",
            "本地默认使用 SQLite。用 `--storage` 或 `UKB_STORAGE` 可以选择 JSONL、内存或 Postgres。Postgres 连接地址来自 `--pg-url`、`UKB_PG_URL` 或 `DATABASE_URL`。",
          ],
          [
            "身份",
            "本地 CLI 和浏览器默认使用看板所有者身份。在 `~/.config/ukb/config.json`（或 `$XDG_CONFIG_HOME/ukb/config.json`）里设置 `owner`，也可用 `UKB_OWNER` 覆盖。智能体调用 CLI 时可传 `--agent <名称> --agent-type agent`。Pi 也从这个文件读取 `guidance` 和 `overlay`。",
          ],
          [
            "卡片权限",
            "创建者、负责人和看板所有者可以编辑卡片。创建者和看板所有者可以删除卡片。`--auth on|off`（或 `UKB_AUTH`）是唯一的访问开关：`on`（默认）保留账号校验和这层权限守卫；`off` 仅在个人或受信任看板上同时关闭两者，并允许匿名写入。`--open-access` 仅作为卡片权限守卫的旧别名保留。",
          ],
        ],
      },
      {
        t: "h",
        text: "运行共享服务",
      },
      {
        t: "p",
        text: "服务默认绑定回环地址。没有账户时，本机可直接读取，写入需要服务端令牌。绑定非回环地址需要先创建账户，或在受信任的局域网显式使用 `--allow-anonymous` 开放读取（仍要求写入令牌），或用 `--auth off` 关闭登录与卡片守卫（仅限个人或受信任主机，允许匿名写入）。",
      },
      {
        t: "p",
        text: "配置账户后，浏览器使用 HTTP Basic 登录，自动化客户端可用机器令牌。在运行存储的主机上管理账户和令牌。共享看板使用 HTTPS。`docs/deployment.md` 介绍了包含 Caddy、Postgres 和备份的 Docker Compose 方案，以及首个账户的创建步骤。`/healthz` 可匿名探测。",
      },
      {
        t: "code",
        text: "ukb user add alice\nukb user token add alice --label laptop",
      },
      {
        t: "h",
        text: "连接客户端",
      },
      {
        t: "p",
        text: "使用 `--server`、`UKB_SERVER` 或配置文件中的 `server` 选择服务地址。通过 `--token`、`UKB_TOKEN` 或 `ukb login` 提供令牌。登录命令会按服务地址将令牌存入配置文件旁的 `credentials.json`。",
      },
      {
        t: "code",
        text: "ukb login --server https://board.example.com --token 'ukb_…'\nukb --server https://board.example.com board --project web",
      },
      {
        t: "p",
        text: "MCP 进程、Pi 和 DeepSeek Harness 使用同一套配置。在设置远程默认地址前运行 `ukb init`，并让宿主进程能读取配置与凭据。命令行中的 `ukb web`、`ukb init`、`ukb doctor`、`ukb user` 和 `ukb migrate` 需要在本地模式下运行。",
      },
      {
        t: "h",
        text: "迁移已有看板",
      },
      {
        t: "p",
        text: "`ukb migrate --to postgres` 将本地 SQLite 事件日志复制到 Postgres。通过 HTTP 迁移时，先在目标服务启用 `UKB_ALLOW_IMPORT=1`，再从源端用管理员的机器令牌运行 `ukb migrate --to https://board.example.com --token 'ukb_…'`。两种方式都保留卡片和事件编号，并默认要求目标为空。",
      },
    ],
  },
  {
    id: "troubleshooting",
    title: "故障排查",
    lead: "重试前先检查当前看板、操作身份和卡片状态。",
    blocks: [
      {
        t: "table",
        head: ["错误", "检查项"],
        rows: [
          [
            "board_not_found",
            "检查 UKB_DIR 和服务地址。创建第一张卡片可初始化本地看板。",
          ],
          ["claim_conflict", "打开卡片，检查当前负责人和卡片是否已进入审查。"],
          ["invalid_state", "检查当前状态、未完成的依赖、父卡片或子卡片。"],
          [
            "forbidden",
            "确认当前操作者是否是创建者或负责人。看板所有者可编辑和删除任意卡片。",
          ],
          ["card_not_found", "核对卡片编号和当前连接的看板。"],
          ["revision_conflict", "重新加载卡片，再基于最新版本应用修改。"],
          [
            "unauthorized",
            "登录共享看板，或检查客户端的机器令牌和服务地址。本地会话使用 ukb web 打印的地址。",
          ],
          ["界面比 API 新", "更新后重启 ukb web 或 ukb-server，再点击重试。"],
        ],
      },
    ],
  },
];

export const DOCS = { en: DOCS_EN, zh: DOCS_ZH };

export const DOCS_SECTIONS = DOCS_EN;

// StepFun's official circular matrix mark. Inline so the single-file UI has
// no runtime asset dependency; brand color from platform.stepfun.com.
export const MODEL_LOGOS = {
  gemini:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><defs><linearGradient id="kp-gm" x1="0" y1="0" x2="24" y2="24"><stop offset="0%" stop-color="#60a5fa"/><stop offset="50%" stop-color="#a78bfa"/><stop offset="100%" stop-color="#f472b6"/></linearGradient></defs><path d="M12 2C12 8.2 15.8 12 22 12C15.8 12 12 15.8 12 22C12 15.8 8.2 12 2 12C8.2 12 12 8.2 12 2Z" fill="url(#kp-gm)"/></svg>',
  deepseek:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M19.8 9.2c-.8-.3-1.8-.1-2.5.4-.7-2.6-3-4.6-6-4.6-3.7 0-6.5 2.9-6.5 6.6 0 3.7 2.8 6.4 6.9 6.4 3.4 0 6.2-1.9 7.3-4.7.9-.3 1.8-1 2.2-2 .3-.8-.5-1.7-1.4-2.1Z" fill="#4d6bfe"/><circle cx="10.2" cy="10.6" r="1.35" fill="#fff"/><path d="M6.2 13.8c1.3 1.4 3.3 2 5.4 1.6" stroke="#93c5fd" stroke-width="1.4" stroke-linecap="round"/></svg>',
  step: '<svg width="15" height="15" viewBox="0 0 24 24" fill="#00A9FF" fill-rule="evenodd" aria-hidden="true"><path d="M12 0C5.372 0 0 5.372 0 12s5.372 12 12 12 12-5.372 12-12S18.628 0 12 0zM8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z"/></svg>',
  gpt: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M12 3.2v5.2M19.6 7.6l-4.5 2.6M19.6 16.4l-4.5-2.6M12 20.8v-5.2M4.4 16.4l4.5-2.6M4.4 7.6l4.5 2.6"/><circle cx="12" cy="12" r="8.6" stroke-dasharray="6 4" opacity="0.65"/></svg>',
  claude:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fb923c" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></svg>',
  other:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.5" fill="#94a3b8"/></svg>',
};

/* ------------------------------------------------------------------ *
 * Browser app
 * ------------------------------------------------------------------ */

if (typeof document !== "undefined" && typeof window !== "undefined") {
  startApp();
}

function startApp() {
  const TOKEN = new URLSearchParams(window.location.search).get("token") ?? "";
  const LANG_KEY = "using-kanban.lang";
  const THEME_KEY = THEME_STORAGE_KEY;
  const prefersDark =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : { matches: false, addEventListener: null };
  /** How this keyboard labels the submit chord — spelled in the modal's hint. */
  const SUBMIT_KEY = /mac|iphone|ipad/i.test(navigator.userAgent)
    ? "⌘"
    : "Ctrl";

  const els = {
    board: document.getElementById("board"),
    insights: document.getElementById("insights"),
    docs: document.getElementById("docs"),
    events: document.getElementById("events"),
    boardControls: document.getElementById("board-controls"),
    boardBulk: document.getElementById("board-bulk"),
    selectCards: document.getElementById("select-cards"),
    filterQ: document.getElementById("filter-q"),
    filters: document.getElementById("filters"),
    filterProject: document.getElementById("filter-project"),
    filterSubproject: document.getElementById("filter-subproject"),
    filterAssignee: document.getElementById("filter-assignee"),
    filterReviewer: document.getElementById("filter-reviewer"),
    newCard: document.getElementById("new-card"),
    cardPage: document.getElementById("card-page"),
    progress: document.getElementById("top-progress"),
    modalBackdrop: document.getElementById("modal-backdrop"),
    modal: document.getElementById("modal"),
    docBackdrop: document.getElementById("doc-backdrop"),
    docViewer: document.getElementById("doc-viewer"),
    toasts: document.getElementById("toasts"),
    themeToggle: document.getElementById("theme-toggle"),
    themeLabel: document.querySelector("#theme-toggle .theme-label"),
    themeIcon: document.querySelector("#theme-toggle .theme-icon"),
  };

  const state = {
    cards: [],
    /** First board load: show progress, not five empty columns. */
    boardLoading: true,
    boardLoaded: false,
    boardError: null,
    actor: { name: "me", type: "human" },
    filter: {
      q: "",
      project: "",
      subproject: "",
      assignee: "",
      reviewer: "",
    },
    /** Columns the user has expanded past their collapsed preview. */
    expanded: new Set(),
    /** Checkboxes, select-all and the bar exist only after "Select" is pressed. */
    selectionMode: false,
    /**
     * Card ids the user has ticked, mapped to the column they were ticked in.
     * Only rendered cards qualify; a live move to another column drops the
     * tick, so a stale selection can never feed a later batch action.
     */
    selection: new Map(),
    /** Target column picked in the bulk bar, kept across selection changes. */
    bulkTarget: "",
    /** A bulk request is in flight: selection controls wait for it to settle. */
    bulkBusy: false,
    /** The last partial-failure summary, rendered in the current language. */
    bulkNotice: null,
    /** The card page: which card it is showing, and whether it has loaded. */
    openCardId: null,
    cardPageFor: null,
    cardPageRelated: new Map(),
    /** The board hash to return to when the card page is closed. */
    cardReturnHash: "",
    dragCardId: null,
    /** Ids dragged together: the selection when a selected card is dragged. */
    dragIds: [],
    route: currentRoute(),
    lang: loadLanguage(),
    themeMode: loadThemeMode(),
    /** EventSource health for the cockpit's freshness badge. */
    liveConnection: "connecting",
    /** Projects in use, for the audit page's filter. Filled by `refresh`. */
    projects: [],
    /** The audit page: a newest-first window over the event log. */
    events: {
      items: [],
      hasMore: false,
      newestId: 0,
      loading: false,
      query: "",
      project: "",
      /** `auto` (fit the window) or a fixed count from EVENT_PAGE_SIZES. */
      pageSize: 25,
      /** The count the current page was fetched with; see `scheduleEventFit`. */
      resolvedSize: null,
      /** Size of the whole filtered log — what the pager counts against.
       *  null when the server did not report one (an older server). */
      total: null,
      page: 0,
      /** The `before` cursor each page was fetched with; page 0 is newest. */
      cursors: [null],
    },
    /** The Insights page: the aggregate over the selected window. */
    insights: {
      data: null,
      /** The scope (`project + days + pulse range`) `data` was fetched for. */
      dataScope: null,
      /** Monotonic request sequence, so a late answer can never overwrite. */
      requestSeq: 0,
      /** The scope of the newest request (and its in-flight answer). */
      scopeKey: null,
      /** Scope of the request still in flight, so quiet polls can coalesce. */
      inFlightScopeKey: null,
      /** Last successful project list; keeps the error page switchable. */
      projects: [],
      /** SSE reconnected; wait for a fresh successful frame before LIVE. */
      syncing: false,
      /** Incremented on every SSE reconnect; answers from an older generation
       *  must never settle the reconnect wait. */
      reconnectGeneration: 0,
      loading: false,
      error: null,
      days: 30,
      project: "",
      /** Project filter for the top live + 24h command center (`""` = all). */
      pulseProject: "",
      /** Optional ISO bounds for the command center's historical statistics. */
      pulseFrom: null,
      pulseTo: null,
      pulseRangeError: null,
      /** Client time of the last successful Insights answer, in epoch ms. */
      receivedAt: null,
      /** Unsaved custom-range input, so background redraws keep the draft. */
      rangeDraft: null,
      /** A failed background refresh; the page keeps its last good data. */
      refreshError: null,
      /** Hidden action categories in the 24h state transition scatter plot. */
      hiddenActions: new Set(),
    },
  };

  /** Guards against re-rendering the docs when only the section hash changes. */
  let docsRendered = false;

  /** Translate a key, with optional `{n}` / `{id}` interpolation. */
  function t(key, params) {
    const table = I18N[state.lang] ?? I18N.en;
    const template = table[key] ?? I18N.en[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name)
        ? String(params[name])
        : match,
    );
  }

  function loadThemeMode() {
    try {
      return normaliseThemeMode(window.localStorage.getItem(THEME_KEY));
    } catch {
      return "system";
    }
  }

  /** Paint the resolved scheme and relabel the cycle button. */
  function applyTheme() {
    const dark = resolveTheme(state.themeMode, prefersDark.matches) === "dark";
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.dataset.themeMode = state.themeMode;
    if (els.themeLabel) {
      els.themeLabel.textContent = t(`theme.mode.${state.themeMode}`);
    }
    if (els.themeIcon) {
      els.themeIcon.textContent =
        state.themeMode === "system"
          ? "◐"
          : state.themeMode === "light"
            ? "☀"
            : "☾";
    }
    if (els.themeToggle) {
      const label = `${t("theme.toggle")}: ${t(`theme.mode.${state.themeMode}`)}`;
      els.themeToggle.setAttribute("aria-label", label);
      els.themeToggle.title = label;
    }
  }

  function setThemeMode(mode) {
    if (!THEME_MODES.includes(mode)) return;
    state.themeMode = mode;
    try {
      if (mode === "system") window.localStorage.removeItem(THEME_KEY);
      else window.localStorage.setItem(THEME_KEY, mode);
    } catch {
      // A blocked storage API must not make the theme control unusable.
    }
    applyTheme();
  }

  function applyLanguage() {
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    applyTheme();

    // static markup that is not re-rendered per route
    els.filterQ.placeholder = t("controls.filterPlaceholder");
    els.newCard.textContent = t("controls.newCard");
    syncSelectionModeUI();
    for (const link of document.querySelectorAll(".nav-link")) {
      link.textContent = t(`nav.${link.dataset.route}`);
    }
    for (const button of document.querySelectorAll(".lang-option")) {
      const active = button.dataset.lang === state.lang;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
    // the card page is built from translated labels, so rebuild it in place
    if (state.route === "card" && state.openCardId !== null) {
      void renderCardPage();
    }
    render();
    if (state.route === "docs") void renderDocs();
    // A language switch only relabels the page: the numbers do not change, so
    // the data already in hand is redrawn rather than fetched again.
    if (state.route === "insights" && state.insights.data) renderInsights();
  }

  /** The hash without `#/`, query included — `board?project=web`. */
  function hashPath() {
    return window.location.hash.replace(/^#\/?/, "");
  }

  /** Query parameters carried on the hash, e.g. `#/board?project=web`. */
  function hashParams() {
    const hash = hashPath();
    const index = hash.indexOf("?");
    return new URLSearchParams(index === -1 ? "" : hash.slice(index + 1));
  }

  /**
   * `#/board` (the home page), `#/insights`, `#/events`, `#/docs` or
   * `#/card/<id>`.
   *
   * An empty hash is the board. A tool people open every day should not land
   * on its own manual; the docs are still one click away.
   */
  function currentRoute() {
    const hash = hashPath();
    if (hash.startsWith("card/")) return "card";
    if (hash.startsWith("board")) return "board";
    if (hash.startsWith("insights")) return "insights";
    if (hash.startsWith("events")) return "events";
    if (hash.startsWith("docs")) return "docs";
    return "board";
  }

  /** The card id of the current `#/card/<id>` route, or null. */
  function currentCardId() {
    return cardIdFromHash(window.location.hash);
  }

  /**
   * Adopt the board's filters from its hash.
   *
   * This is how a project bar on Insights drills through, and how opening a
   * card and coming back keeps the slice the reader was on: the hash carries
   * every filter, so the view is linkable and the back button works. A bare
   * `#/board` means the whole board.
   */
  function syncBoardDeepLink() {
    const params = hashParams();
    const project = params.get("project") ?? "";
    const orphanSubproject = project === "" && params.has("subproject");
    state.filter.project = project;
    const subproject = params.get("subproject");
    // A direction without a repository is not a scope.
    state.filter.subproject = project ? (subproject ?? "") : "";
    state.filter.q = params.get("q") ?? "";
    state.filter.assignee = params.get("assignee") ?? "";
    state.filter.reviewer = params.get("reviewer") ?? "";
    els.filterQ.value = state.filter.q;
    // Rewrite a hand-edited or stale `#/board?subproject=…` link once, so a
    // reload or a copied URL cannot bring the orphan back.
    if (orphanSubproject && state.route === "board") {
      const next = boardFilterHash(state.filter);
      if (window.location.hash !== next) {
        window.history.replaceState(null, "", next);
      }
    }
  }

  /**
   * Write the filters back to the board hash without adding a history entry.
   *
   * Opening a card pushes its own hash, so the card's ← Board and the browser's
   * Back both land on the filtered board the reader left. `replaceState` keeps
   * typing in the search box from filling the Back stack.
   */
  function syncBoardHash() {
    if (state.route !== "board") return;
    const next = boardFilterHash(state.filter);
    if (window.location.hash === next) return;
    window.history.replaceState(null, "", next);
  }

  /** The section targeted by `#/docs/<id>`, if any. */
  function currentSection() {
    const match = /^docs\/([\w-]+)$/.exec(hashPath());
    return match ? match[1] : null;
  }

  function applyRoute() {
    state.route = currentRoute();
    // Insights polling and its freshness deadline belong to that page only.
    if (state.route !== "insights") stopInsightsPolling();
    const onDocs = state.route === "docs";
    const onEvents = state.route === "events";
    const onCard = state.route === "card";

    // Selection belongs to the board. Leaving it must not leave a bar behind
    // or let a later action touch cards the reader is no longer looking at.
    if (state.route !== "board") {
      state.selectionMode = false;
      state.selection.clear();
      state.bulkTarget = "";
      state.bulkNotice = null;
      els.boardBulk.hidden = true;
      syncSelectionModeUI();
    }

    els.board.hidden = state.route !== "board";
    els.insights.hidden = state.route !== "insights";
    els.docs.hidden = !onDocs;
    els.events.hidden = !onEvents;
    els.cardPage.hidden = !onCard;
    els.boardControls.hidden = state.route !== "board";
    if (state.route === "board") syncBoardDeepLink();

    for (const link of document.querySelectorAll(".nav-link")) {
      const active = link.dataset.route === state.route;
      link.classList.toggle("active", active);
      link.setAttribute("aria-current", active ? "page" : "false");
    }

    if (onCard) {
      closeModal();
      const id = currentCardId();
      if (id === null) {
        // `#/card/` with no number is not a card; the board is the way out.
        window.location.hash = boardFilterHash(state.filter);
        return;
      }
      // Back/Forward reaches a card without openCard(), so the entry's own
      // state is the source of truth for where closing it should go.
      state.cardReturnHash = cardReturnHashFromHistory(
        window.history.state,
        boardFilterHash(state.filter),
      );
      state.openCardId = id;
      state.cardPageFor = null;
      state.cardPageRelated.clear();
      els.cardPage.scrollTop = 0;
      void renderCardPage();
      return;
    }

    // Leaving the card page: drop its content and restore the document title.
    clearCardPage();

    if (onEvents) {
      closeModal();
      void renderEvents();
      return;
    }

    if (state.route === "insights") {
      closeModal();
      // The container keeps its scroll across route changes; arriving at the
      // page is the one time that is wrong.
      els.insights.scrollTop = 0;
      syncInsightsPolling();
      void loadInsights();
      return;
    }

    if (!onDocs) {
      void refresh();
      return;
    }

    // Only build the docs once. A section link must scroll, not re-render —
    // re-rendering would reset the scroll position.
    if (!docsRendered) {
      docsRendered = true;
      closeModal();
      void renderDocs();
      return;
    }
    scrollToSection(currentSection());
  }

  function scrollToSection(sectionId) {
    if (!sectionId) return;
    const target = els.docs.querySelector(`#docs-${sectionId}`);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    markTocActive(sectionId);
  }

  /** Highlights the table-of-contents entry for the section in view. */
  function markTocActive(sectionId) {
    for (const link of els.docs.querySelectorAll(".docs-toc a")) {
      const active = link.dataset.section === sectionId;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
  }

  /**
   * Scroll-spy via IntersectionObserver: the first section intersecting the
   * top band of the scroll container is the active one. Robust to where a
   * smooth scroll actually lands.
   */
  function watchDocsScroll() {
    const container = els.docs;
    if (!container || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const first = visible[0];
        if (first) markTocActive(first.target.id.replace("docs-", ""));
      },
      { root: container, rootMargin: "-120px 0px -55% 0px", threshold: 0 },
    );

    for (const section of container.querySelectorAll(".docs-section")) {
      observer.observe(section);
    }
  }

  window.addEventListener("hashchange", applyRoute);

  /* ------------------------------- api ------------------------------- */

  function apiUrl(path) {
    const separator = path.includes("?") ? "&" : "?";
    return TOKEN
      ? `${path}${separator}token=${encodeURIComponent(TOKEN)}`
      : path;
  }

  /* ---------------------------- progress ----------------------------- */

  let pendingRequests = 0;
  let progressTimer = null;

  /**
   * A 2px bar for work that takes long enough to notice.
   *
   * Requests are counted, not tracked individually: a burst of SSE-triggered
   * board reads is one visible "busy" period. The bar waits 120ms so an
   * instant local read does not flash.
   */
  function beginRequest() {
    pendingRequests += 1;
    if (progressTimer !== null) return;
    progressTimer = window.setTimeout(() => {
      progressTimer = null;
      if (pendingRequests > 0) els.progress.hidden = false;
    }, 120);
  }

  function endRequest() {
    pendingRequests = Math.max(0, pendingRequests - 1);
    if (pendingRequests > 0) return;
    if (progressTimer !== null) {
      window.clearTimeout(progressTimer);
      progressTimer = null;
    }
    els.progress.hidden = true;
  }

  async function api(path, options = {}) {
    beginRequest();
    try {
      return await apiRequest(path, options);
    } finally {
      endRequest();
    }
  }

  async function apiRequest(path, options = {}) {
    // `identity: false` asks the server who we are without telling it — see
    // `loadActor`. Otherwise every call carries the acting identity.
    const anonymous = options.identity === false;
    const response = await fetch(apiUrl(path), {
      method: options.method ?? "GET",
      headers: {
        ...(options.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
        ...(anonymous
          ? {}
          : {
              "X-Actor-Name": state.actor.name,
              "X-Actor-Type": state.actor.type,
            }),
        ...(options.headers ?? {}),
      },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
    if (!response.ok) {
      let code = "internal_error";
      let message = `${response.status} ${response.statusText}`;
      try {
        const payload = await response.json();
        if (typeof payload?.error?.message === "string")
          message = payload.error.message;
        if (typeof payload?.error?.code === "string") code = payload.error.code;
      } catch {
        // keep the status message
      }
      // The server speaks English; localise the code so the user sees a known
      // label, and keep the server's detail for the specifics.
      const label = t(`error.${code}`);
      const error = new Error(
        label === code ? message : `${label}: ${message}`,
      );
      // Batch actions keep the structured code and untranslated detail so a
      // later language switch can redraw the same failure in the new locale.
      error.code = code;
      error.detail = message;
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return null;
    // A server that predates a route may fall through to the UI bundle and
    // answer an API call with HTML. `response.json()` would report a syntax
    // error against `<!doctype`, which reads like a bug in the page.
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) {
      throw new Error(t("error.not_json"));
    }
    return response.json();
  }

  /* ----------------------------- identity ---------------------------- */

  function loadLanguage() {
    const stored = window.localStorage.getItem(LANG_KEY);
    if (stored === "zh" || stored === "en") return stored;
    // default to the browser's language when it is Chinese
    return (navigator.language ?? "").toLowerCase().startsWith("zh")
      ? "zh"
      : "en";
  }

  function setLanguage(lang) {
    if (lang !== "zh" && lang !== "en") return;
    state.lang = lang;
    window.localStorage.setItem(LANG_KEY, lang);
    applyLanguage();
  }

  /**
   * Who this browser acts as. There is no picker for it any more: the board
   * speaks with one voice per machine, the same one the CLI uses, so the
   * server's default actor is the answer and `X-Actor-Name` is just an echo of
   * it. Cards stay attributable, and the "mine" badge still lights up.
   */
  async function loadActor() {
    const fallback = { name: "me", type: "human" };
    try {
      // Asked anonymously: the server answers with its own default actor, which
      // is the name this browser then acts as.
      const info = await api("/api/me", { identity: false });
      state.actor = parseActor(JSON.stringify(info?.actor), fallback);
    } catch {
      state.actor = fallback;
    }
    render();
  }

  /* ------------------------------ board ------------------------------ */

  /**
   * Fetch the board, with at most one request in flight.
   *
   * Live events arrive in bursts (one card saved during a migration fires
   * several). Without this guard each event queued its own 550 KB read, so the
   * page spent its time parsing boards that were already stale. A burst now
   * costs one request, and one more after it settles.
   */
  async function refresh() {
    if (state.route === "card") {
      // A mutation on the card page redraws that card, not the board behind it.
      await renderCardPage();
      return;
    }
    if (boardRequest !== null) {
      boardAgain = true;
      return boardRequest;
    }
    boardRequest = loadBoard();
    try {
      await boardRequest;
    } finally {
      boardRequest = null;
      if (boardAgain) {
        boardAgain = false;
        scheduleRefresh();
      }
    }
  }

  async function loadBoard() {
    if (!state.boardLoaded) {
      state.boardLoading = true;
      state.boardError = null;
      render();
    }
    try {
      const params = new URLSearchParams({ summary: "1" });
      // Narrow on the server only while drawing the board: a 550 KB board
      // becomes the few dozen cards of one repository. Other routes use the
      // cards to name event rows and insights, so they need the whole board.
      if (state.route === "board" && state.filter.project) {
        params.set("project", state.filter.project);
      }
      if (
        state.route === "board" &&
        state.filter.project &&
        state.filter.subproject
      ) {
        params.set("subproject", state.filter.subproject);
      }
      const board = await api(`/api/board?${params}`);
      state.cards = [
        ...board.someday,
        ...board.todo,
        ...board.doing,
        ...board.review,
        ...board.done,
      ];
      state.projects = board.projects ?? [];
      state.boardLoaded = true;
      state.boardError = null;
      render();
      // The audit rows carry card titles, and a live event can land before the
      // board it names has arrived — so the row is redrawn once the cards are
      // here, instead of showing a bare `#31` until the next load.
      if (state.route === "events") renderEventList();
      if (state.route === "insights" && state.insights.data) {
        scheduleInsightsRefresh();
      }
    } catch (error) {
      if (!state.boardLoaded) {
        state.boardError =
          error instanceof Error ? error.message : String(error);
      }
      toast(error.message, "error");
    } finally {
      state.boardLoading = false;
      render();
    }
  }

  let boardRequest = null;
  let boardAgain = false;
  let refreshTimer = null;
  let refreshWhileHidden = false;

  function scheduleRefresh() {
    // The card page has its own request; a live event for some other card
    // should not rebuild the page under the reader's cursor.
    if (state.route === "card") return;
    // A background tab does not need fresh columns every few seconds; catch up
    // when it is looked at again.
    if (document.visibilityState === "hidden") {
      refreshWhileHidden = true;
      return;
    }
    if (refreshTimer) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, 60);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      // A hidden tab does not need to poll; its deadline timer would only
      // redraw a page nobody can see.
      if (state.route === "insights") stopInsightsPolling();
      return;
    }
    if (refreshWhileHidden) {
      refreshWhileHidden = false;
      scheduleRefresh();
    }
    if (state.route === "insights") {
      syncInsightsPolling();
      // Come back with a fresh frame right away, not after the next period.
      // A page without data uses the normal (non-quiet) load so an error is
      // still explained instead of silently leaving a blank page.
      void loadInsights({ quiet: state.insights.data !== null });
    }
  });

  function connectLive() {
    // The cockpit states when the stream is reconnecting instead of leaving a
    // live badge on data that may now be behind.
    const source = new EventSource(apiUrl("/api/events"));
    source.onopen = () => {
      const wasReconnecting = state.liveConnection === "reconnecting";
      state.liveConnection = "online";
      if (!wasReconnecting) return;
      // A reconnected stream has not delivered a fresh answer yet: keep the
      // cockpit in its reconnecting state until the new in-scope fetch lands.
      state.insights.syncing = true;
      state.insights.reconnectGeneration += 1;
      if (state.route !== "insights") return;
      renderInsightsIfIdle();
      // A quiet poll that started before the stream dropped is still in
      // flight, but it is not the reconnected stream's answer: ask again.
      void loadInsights({ quiet: true, reconnectSync: true });
    };
    source.onerror = () => {
      state.liveConnection = "reconnecting";
      // Keep the range form (and its focus) alive while saying Reconnecting.
      if (state.route === "insights") renderInsightsIfIdle();
    };
    source.onmessage = (message) => {
      scheduleRefresh();
      if (state.route === "insights") scheduleInsightsRefresh();
      if (state.route !== "events") return;
      // The server backfills the whole log on connect, so only events past the
      // newest one we hold are genuinely new. They belong at the top only on
      // the newest page, and only if they pass the active project filter.
      try {
        const event = JSON.parse(message.data);
        if (
          typeof event?.id !== "number" ||
          event.id <= state.events.newestId
        ) {
          return;
        }
        state.events.newestId = event.id;
        if (!eventInProject(event)) return;
        // The log grew, so the pager's total grows with it — whatever page the
        // reader is on (and only when there is a total to grow).
        if (state.events.total !== null) state.events.total += 1;
        if (state.events.page !== 0) {
          updateEventPager();
          return;
        }
        // ...but the row itself only belongs at the top of the newest page.
        state.events.items = mergeEvents(
          state.events.items,
          [event],
          // The window the page was fetched with — never `pageSize` itself,
          // which is `"auto"` when the reader asked for a screenful.
          state.events.resolvedSize ?? EVENT_PAGE_SIZES[0],
        );
        renderEventList();
      } catch {
        // A frame we cannot parse is not worth breaking the page over.
      }
    };
  }

  /* ----------------------------- rendering --------------------------- */

  function render() {
    if (state.route !== "board") return;
    renderBoard();
    renderFilterOptions();
  }

  function renderBoard() {
    // A live refresh replaces every node in the board and the bulk bar. Take
    // the focused control's identity before the clear, then put focus back on
    // its replacement once the new DOM exists.
    const focus = captureBoardFocus();
    els.board.textContent = "";

    // Before the first successful read the columns are not "empty" — they are
    // unknown. Saying "nothing here" turns a slow first load into a false
    // report that the board has no cards.
    if (!state.boardLoaded && state.boardLoading) {
      renderBoardStatus("loading");
      return;
    }
    if (!state.boardLoaded && state.boardError !== null) {
      renderBoardStatus("error", state.boardError);
      return;
    }

    const visible = filterCards(state.cards, state.filter);
    const blocked = blockedCardIds(state.cards);

    for (const column of COLUMNS) {
      const section = document.createElement("section");
      section.className = "column";
      section.dataset.column = column.id;
      section.style.setProperty("--col-color", `var(--col-${column.id})`);

      const header = document.createElement("div");
      header.className = "column-header";
      const selectAll = document.createElement("input");
      selectAll.type = "checkbox";
      selectAll.className = "column-select";
      selectAll.dataset.col = column.id;
      selectAll.setAttribute(
        "aria-label",
        t("bulk.selectColumn", { column: t(`column.${column.id}`) }),
      );
      selectAll.addEventListener("change", () => {
        if (state.bulkBusy) return;
        setColumnSelection(column.id, selectAll.checked);
      });
      const dot = document.createElement("span");
      dot.className = "dot";
      const label = document.createElement("span");
      label.className = "column-label";
      label.textContent = t(`column.${column.id}`);
      const count = document.createElement("span");
      count.className = "count";
      count.textContent = String(
        visible.filter((card) => card.state === column.id).length,
      );
      header.append(selectAll, dot, label, count);

      const list = document.createElement("div");
      list.className = "card-list";
      const sorted = sortCards(
        visible.filter((card) => card.state === column.id),
      );
      const preview = previewCards(
        sorted,
        column.id,
        state.expanded.has(column.id),
      );
      const cards = preview.cards;
      if (cards.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = t("column.empty");
        list.append(empty);
      }
      for (const card of cards) {
        list.append(renderCard(card, blocked.has(card.id)));
      }
      if (preview.collapsed) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "column-more";
        more.textContent = t("column.showRest", { n: preview.hidden });
        more.addEventListener("click", () => {
          state.expanded.add(column.id);
          renderBoard();
        });
        list.append(more);
      } else if (
        column.id === "done" &&
        preview.hidden === 0 &&
        sorted.length > DONE_PREVIEW
      ) {
        const fewer = document.createElement("button");
        fewer.type = "button";
        fewer.className = "column-more";
        fewer.textContent = t("column.showLess");
        fewer.addEventListener("click", () => {
          state.expanded.delete(column.id);
          renderBoard();
        });
        list.append(fewer);
      }

      section.append(header, list);
      attachDropTarget(section, column.id);
      els.board.append(section);
    }

    settleGists();
    // Filters, columning and live refreshes can remove a ticked card. Keep the
    // selection to what is actually on screen now, then mirror it in the DOM.
    pruneSelectionToRendered();
    syncSelectionUI();
    restoreBoardFocus(focus);
  }

  /** The first-load state: a spinner, or an error with a retry. */
  function renderBoardStatus(kind, message = "") {
    const status = document.createElement("div");
    status.className = "board-status";
    status.setAttribute("role", kind === "loading" ? "status" : "alert");
    if (kind === "loading") {
      status.setAttribute("aria-live", "polite");
      const spinner = document.createElement("div");
      spinner.className = "spinner";
      spinner.setAttribute("aria-hidden", "true");
      const label = document.createElement("p");
      label.textContent = t("board.loading");
      status.append(spinner, label);
    } else {
      const label = document.createElement("p");
      label.textContent = t("board.loadFailed");
      const detail = document.createElement("p");
      detail.className = "board-status-detail";
      detail.textContent = message;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "retry-button";
      retry.textContent = t("board.retry");
      retry.addEventListener("click", () => {
        state.boardError = null;
        state.boardLoaded = false;
        void refresh();
      });
      status.append(label, detail, retry);
    }
    els.board.append(status);
  }

  /**
   * Take back the gists that do not get a whole line.
   *
   * A fixed-height card divides its middle between title, gist and labels. On
   * a card with a two-line title and three rows of labels the gist is left with
   * a sliver of a line — text sliced through the middle, which reads as a
   * rendering bug rather than as a summary. Such a card has no gist instead:
   * the labels it does show are the reason it had no room.
   *
   * This runs after the board is in the DOM and before the frame is painted, so
   * it costs one layout pass, not one per card.
   */
  function settleGists() {
    for (const gist of els.board.querySelectorAll(".card-excerpt")) {
      const line = parseFloat(getComputedStyle(gist).lineHeight);
      if (!Number.isFinite(line) || line <= 0) continue;
      const lines = Math.floor((gist.clientHeight + 0.5) / line);
      if (lines < 1) {
        gist.remove();
        continue;
      }
      // The flex row can leave the gist a fractional number of lines, and a
      // clamped box whose height ends mid-line slices the last line through
      // the middle. Keep only the lines that fit whole.
      if (lines < 3) {
        gist.style.webkitLineClamp = String(lines);
        gist.style.maxHeight = `${lines * line}px`;
      }
    }
  }

  /** Derived progress of an umbrella: done over all of its direct children. */
  function childProgressOf(card) {
    const ids = card.children ?? [];
    const done = ids.filter((id) => {
      const child = findCard(id);
      return child?.state === "done";
    }).length;
    return { total: ids.length, done };
  }

  function renderCard(card, blocked) {
    const element = document.createElement("article");
    element.className = "card";
    element.draggable = true;
    element.dataset.cardId = String(card.id);
    element.tabIndex = 0;

    // The id leads the title the way it does in the dialog heading and the
    // relation chips, so a card can be named in conversation — "#983 is
    // blocked" — without opening it. It lives outside .card-title so that
    // element still holds nothing but the title.
    //
    // The project / subproject line below the head is deliberately outside the
    // badge row: badges are capped and the scope was the first thing pushed
    // into `+N`, which made a card's repository invisible on exactly the
    // crowded cards that needed it most.
    const head = document.createElement("div");
    head.className = "card-head";

    // Selection sits with the id so it reads as part of the card's heading.
    // It stops clicks and keys from opening the card: ticking is not opening.
    const select = document.createElement("input");
    select.type = "checkbox";
    select.className = "card-select";
    select.checked = state.selection.has(card.id);
    select.disabled = state.bulkBusy;
    select.setAttribute("aria-label", t("bulk.selectCard", { id: card.id }));
    select.title = t("bulk.selectCard", { id: card.id });
    select.addEventListener("click", (event) => event.stopPropagation());
    select.addEventListener("change", () => {
      if (state.bulkBusy) return;
      setCardSelected(card.id, select.checked);
    });

    const id = document.createElement("span");
    id.className = "card-id";
    id.textContent = `#${card.id}`;

    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = card.title;

    head.append(select, id, title);

    // The gist, when the card has a body to gist. A body-less card stays a
    // two-line card: an empty placeholder would be a lie about the card.
    const excerpt = bodyExcerpt(card.body);
    const gist = excerpt ? document.createElement("p") : null;
    if (gist) {
      gist.className = "card-excerpt";
      gist.textContent = excerpt;
    }

    // Both halves of the scope, always: `project: web › auth`. The slug alone
    // (`web/auth`) was easy to mistake for a project name, and the two values
    // were not separable at a glance.
    const scope = cardScope(card);
    let scopeLine = null;
    if (scope) {
      scopeLine = document.createElement("div");
      scopeLine.className = "card-scope";
      // Both halves as chips, each with its label: `project:web` in the accent
      // colour, `sub:runtime` in the quiet one. The old single dim line was
      // accurate and easy to miss; the scope is the first thing a reader needs
      // when a board mixes repositories.
      const projectChip = document.createElement("span");
      projectChip.className = "scope-project";
      projectChip.textContent = `${t("card.project")}${card.project}`;
      projectChip.title = `${t("drawer.project")}: ${card.project}`;
      scopeLine.append(projectChip);
      if (card.subproject) {
        const subChip = document.createElement("span");
        subChip.className = "scope-sub";
        subChip.textContent = `${t("card.subproject")}${card.subproject}`;
        subChip.title = `${t("drawer.subproject")}: ${card.subproject}`;
        scopeLine.append(subChip);
      }
    }

    const meta = document.createElement("div");
    meta.className = "card-meta";
    // Badges are collected first, then spent: a fixed-height card has room for
    // a few rows of them, and `+N` says so honestly instead of letting the last
    // row fall out of the frame. The card dialog still lists every one.
    const badges = [];
    if (card.assignee) {
      badges.push(
        badge(
          `@${card.assignee}`,
          card.assignee === state.actor.name ? "assignee mine" : "assignee",
        ),
      );
    }
    // Only when it is not the default, so the common case stays quiet and the
    // badge means something when it appears.
    if (card.priority && card.priority !== "normal")
      badges.push(
        badge(
          `${t("card.priority")}${t(`priority.${card.priority}`)}`,
          `priority priority-${card.priority}`,
        ),
      );
    if (card.reviewer)
      badges.push(badge(`${t("card.reviewer")}${card.reviewer}`, "reviewer"));
    if (blocked) {
      badges.push(
        badge(`${t("card.blockedBy")}${card.blockedBy.join(",")}`, "blocked"),
      );
    }
    if ((card.blocks ?? []).length > 0) {
      badges.push(
        badge(`${t("card.blocks")}${card.blocks.join(",")}`, "downstream"),
      );
    }
    if (card.parent != null) {
      badges.push(badge(`${t("card.parent")}${card.parent}`, "parent"));
    }
    if (card.mergedInto != null) {
      badges.push(badge(`${t("card.mergedInto")}${card.mergedInto}`, "merged"));
    }
    const mergedFrom = (state.cards ?? []).filter(
      (entry) => entry.mergedInto === card.id,
    );
    if (mergedFrom.length > 0) {
      badges.push(
        badge(
          `${t("card.mergedFrom")}${mergedFrom.map((entry) => entry.id).join(",")}`,
          "merged",
        ),
      );
    }
    if ((card.children ?? []).length > 0) {
      const progress = childProgressOf(card);
      badges.push(
        badge(
          `${t("card.children")}${progress.done}/${progress.total}`,
          "children",
        ),
      );
    }
    if ((card.notes ?? []).length > 0) {
      badges.push(badge(`${t("card.notes")}${card.notes.length}`, "notes"));
    }
    badges.push(badge(formatRelativeTime(card.updatedAt, Date.now(), t), ""));

    meta.append(...spendBadges(badges));

    // The badges sit at the foot of the card, so a column of cards reads as
    // title, scope, gist, labels — the same order the card dialog puts them in.
    element.append(
      head,
      ...(scopeLine ? [scopeLine] : []),
      ...(gist ? [gist] : []),
      meta,
    );

    element.classList.toggle("selected", state.selection.has(card.id));
    element.addEventListener("click", (event) => {
      if (
        event.target instanceof Element &&
        event.target.closest(".card-select")
      )
        return;
      openCard(card.id);
    });
    element.addEventListener("keydown", (event) => {
      if (event.target !== element) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openCard(card.id);
      }
    });
    element.addEventListener("dragstart", (event) => {
      state.dragCardId = card.id;
      // Dragging a ticked card drags the ticked set; an unticked card travels
      // alone without disturbing the selection.
      state.dragIds =
        state.selection.has(card.id) && state.selection.size > 1
          ? [...state.selection.keys()]
          : [card.id];
      for (const dragged of state.dragIds) {
        const target = els.board.querySelector(
          `.card[data-card-id="${dragged}"]`,
        );
        target?.classList.add("dragging");
      }
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", String(card.id));
    });
    element.addEventListener("dragend", () => {
      state.dragCardId = null;
      state.dragIds = [];
      for (const dragged of els.board.querySelectorAll(".card.dragging")) {
        dragged.classList.remove("dragging");
      }
      for (const column of els.board.querySelectorAll(".column")) {
        column.classList.remove("drop-target");
      }
    });

    return element;
  }

  function badge(text, className) {
    const element = document.createElement("span");
    element.className = `badge ${className}`.trim();
    element.textContent = text;
    return element;
  }

  function attachDropTarget(section, column) {
    section.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      section.classList.add("drop-target");
    });
    section.addEventListener("dragleave", () =>
      section.classList.remove("drop-target"),
    );
    section.addEventListener("drop", async (event) => {
      event.preventDefault();
      section.classList.remove("drop-target");
      const id = Number(
        event.dataTransfer.getData("text/plain") || state.dragCardId,
      );
      if (!Number.isInteger(id) || id <= 0) return;
      const dragging = state.dragIds.length > 0 ? state.dragIds : [id];
      // Dropping a selection on the column it already lives in is a no-op, not
      // a reason to throw the tick marks away.
      if (dragging.every((cardId) => findCard(cardId)?.state === column))
        return;
      // Only a real multi-card drag takes the batch path (and its
      // confirmation). A lone card, ticked or not, keeps the ordinary direct
      // drag so single-card dragging is not interrupted by a dialog.
      if (dragging.length > 1) {
        await bulkMove(dragging, column);
        return;
      }
      const card = state.cards.find((entry) => entry.id === id);
      if (!card || card.state === column) return;
      await transition(
        id,
        actionForColumn(column),
        column === "someday" ? { to: "someday" } : {},
      );
    });
  }

  function renderFilterOptions() {
    fillSelect(
      els.filterProject,
      // The server narrows the board to one project when the filter is set, so
      // the card list no longer names every project. The project list always
      // comes back whole; fall back to the cards when talking to an older
      // server that does not send it.
      state.projects.length > 0 ? state.projects : projectOptions(state.cards),
      t("filter.anyProject"),
    );
    const project = state.filter.project;
    // A direction without a project cannot be selected or sent. Clearing it
    // here keeps even a stale caller from leaving an orphan in the control.
    if (project === "") state.filter.subproject = "";
    const subprojects = subprojectOptions(state.cards, project);
    fillSelect(
      els.filterSubproject,
      subprojects,
      project === "" ? t("filter.subprojectFirst") : t("filter.anySubproject"),
    );
    els.filterSubproject.disabled =
      project === "" || (subprojects.length === 0 && !state.filter.subproject);
    fillSelect(
      els.filterAssignee,
      actorOptions(state.cards, "assignee"),
      t("filter.anyAssignee"),
    );
    fillSelect(
      els.filterReviewer,
      actorOptions(state.cards, "reviewer"),
      t("filter.anyReviewer"),
    );
  }

  /** Distinct project slugs in use, sorted — untagged cards are not a project. */
  function projectOptions(cards) {
    const names = new Set();
    for (const card of cards) if (card.project) names.add(card.project);
    return [...names].sort();
  }

  function fillSelect(select, values, anyLabel) {
    const key = filterKeyFor(select);
    // `state.filter` is the only source of truth. Rendering must not erase a
    // deep link or a filter whose last matching card just disappeared.
    const view = filterSelectView(values, state.filter, key);
    select.textContent = "";
    const any = document.createElement("option");
    any.value = "";
    any.textContent = anyLabel;
    any.selected = view.selected === "";
    select.append(any);
    for (const value of view.options) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value;
      option.selected = value === view.selected;
      select.append(option);
    }
    select.value = view.selected;
  }

  /** Which filter field a given <select> owns. */
  function filterKeyFor(select) {
    if (select === els.filterProject) return "project";
    if (select === els.filterSubproject) return "subproject";
    if (select === els.filterAssignee) return "assignee";
    return "reviewer";
  }

  /* ----------------------------- mutations --------------------------- */

  async function transition(id, action, body = {}) {
    const endpoints = {
      claim: "claim",
      review: "review",
      done: "done",
      reopen: "reopen",
      move: "move",
    };
    const endpoint = endpoints[action];
    if (!endpoint) throw new Error(`unknown action ${action}`);
    try {
      await api(`/api/cards/${id}/${endpoint}`, { method: "POST", body });
      await refresh();
    } catch (error) {
      toast(error.message, "error");
      await refresh(); // the server is the source of truth
    }
  }

  /* --------------------------- board selection ----------------------- */

  /**
   * Identify a focused control inside the board or bulk bar in a way that
   * survives their DOM being rebuilt. Returns null for focus elsewhere.
   */
  function captureBoardFocus() {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return null;
    if (els.boardBulk.contains(active)) {
      return active.id ? { kind: "bulk", id: active.id } : null;
    }
    if (!els.board.contains(active)) return null;
    if (active.classList.contains("column-select")) {
      const column = active.dataset.col;
      return column ? { kind: "column-select", id: column } : null;
    }
    const card = active.closest(".card");
    if (!card) return null;
    const id = Number(card.dataset.cardId);
    if (!Number.isInteger(id)) return null;
    if (active.classList.contains("card-select")) {
      return { kind: "card-select", id };
    }
    return active === card ? { kind: "card", id } : null;
  }

  /** Put focus back on the rebuilt control if it is still usable. */
  function restoreBoardFocus(token) {
    if (!token) return;
    let element = null;
    if (token.kind === "bulk") {
      element = document.getElementById(token.id);
    } else if (token.kind === "column-select") {
      element = els.board.querySelector(
        `.column-select[data-col="${token.id}"]`,
      );
    } else if (token.kind === "card-select") {
      element = els.board.querySelector(
        `.card[data-card-id="${token.id}"] .card-select`,
      );
    } else if (token.kind === "card") {
      element = els.board.querySelector(`.card[data-card-id="${token.id}"]`);
    }
    if (!(element instanceof HTMLElement) || element.disabled) return;
    if (element === document.activeElement) return;
    element.focus({ preventScroll: true });
  }

  /** Keep the toggle, the board's selecting class and its label in step. */
  function syncSelectionModeUI() {
    els.board.classList.toggle("selecting", state.selectionMode);
    els.selectCards.textContent = t(
      state.selectionMode ? "bulk.exit" : "bulk.enter",
    );
    els.selectCards.setAttribute(
      "aria-pressed",
      state.selectionMode ? "true" : "false",
    );
    els.selectCards.disabled = state.bulkBusy;
  }

  /** The Select button opens the mode; leaving it throws the tick marks away. */
  function setSelectionMode(open) {
    if (state.bulkBusy) return;
    state.selectionMode = Boolean(open);
    if (!state.selectionMode) {
      state.selection.clear();
      state.bulkTarget = "";
      state.bulkNotice = null;
    }
    syncSelectionUI();
  }

  /** Tick or untick one card and redraw only the selection-dependent UI. */
  function setCardSelected(id, selected) {
    if (state.bulkBusy || !state.selectionMode) return;
    if (selected) {
      const card = state.cards.find((entry) => entry.id === id);
      if (!card) return;
      state.selection.set(id, card.state);
    } else {
      state.selection.delete(id);
    }
    state.bulkNotice = null;
    syncSelectionUI();
  }

  /** A column's select-all covers exactly the cards that column renders. */
  function setColumnSelection(column, selected) {
    if (state.bulkBusy || !state.selectionMode) return;
    const section = els.board.querySelector(`.column[data-column="${column}"]`);
    if (!section) return;
    for (const element of section.querySelectorAll(".card")) {
      const id = Number(element.dataset.cardId);
      if (selected) {
        const card = state.cards.find((entry) => entry.id === id);
        if (card) state.selection.set(id, card.state);
      } else {
        state.selection.delete(id);
      }
    }
    state.bulkNotice = null;
    syncSelectionUI();
  }

  /**
   * Drop ids that left the board, the filter, a collapsed preview, or the
   * column they were ticked in. A live move to another column must expire the
   * tick even though the card is still rendered somewhere on the board.
   */
  function pruneSelectionToRendered() {
    const rendered = new Set();
    for (const element of els.board.querySelectorAll(".card")) {
      rendered.add(Number(element.dataset.cardId));
    }
    for (const [id, column] of [...state.selection]) {
      const card = state.cards.find((entry) => entry.id === id);
      if (!rendered.has(id) || card?.state !== column) {
        state.selection.delete(id);
      }
    }
    if (state.selection.size === 0) {
      state.bulkTarget = "";
      // Keep an existing failure notice: a live refresh can empty the
      // selection (the failed cards moved away), and wiping the notice here
      // would erase the only report of what failed. Explicit user actions —
      // Clear, ticking, Exit selection, starting another batch — clear it.
    }
  }

  /** Mirror the selection on checkboxes, tri-state column boxes and the bar. */
  function syncSelectionUI() {
    syncSelectionModeUI();
    for (const element of els.board.querySelectorAll(".card")) {
      const id = Number(element.dataset.cardId);
      const selected = state.selection.has(id);
      element.classList.toggle("selected", selected);
      const box = element.querySelector(".card-select");
      if (box) {
        box.checked = selected;
        box.disabled = state.bulkBusy;
      }
    }
    for (const section of els.board.querySelectorAll(".column")) {
      const ids = [...section.querySelectorAll(".card")].map((element) =>
        Number(element.dataset.cardId),
      );
      const chosen = ids.filter((id) => state.selection.has(id)).length;
      const box = section.querySelector(".column-select");
      if (!box) continue;
      box.checked = ids.length > 0 && chosen === ids.length;
      box.indeterminate = chosen > 0 && chosen < ids.length;
      box.disabled = state.bulkBusy || ids.length === 0;
    }
    renderBulkBar();
  }

  /** Build the action bar. Rebuilt whenever the selection or language changes. */
  function renderBulkBar() {
    const bar = els.boardBulk;
    const focusedId =
      bar.contains(document.activeElement) && document.activeElement.id
        ? document.activeElement.id
        : "";
    const count = state.selection.size;
    bar.hidden = state.route !== "board" || !state.selectionMode;
    bar.textContent = "";
    if (bar.hidden) return;
    bar.setAttribute("aria-label", t("bulk.region"));

    const label = document.createElement("span");
    label.className = "bulk-count";
    label.setAttribute("role", "status");
    label.setAttribute("aria-live", "polite");
    label.textContent = t("bulk.selected", { n: count });

    const select = document.createElement("select");
    select.id = "bulk-target";
    select.className = "bulk-target";
    select.setAttribute("aria-label", t("bulk.moveTo"));
    select.disabled = state.bulkBusy || count === 0;
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = t("bulk.moveTo");
    select.append(placeholder);
    for (const column of COLUMNS) {
      const option = document.createElement("option");
      option.value = column.id;
      option.textContent = t(`column.${column.id}`);
      select.append(option);
    }
    select.value = COLUMNS.some((column) => column.id === state.bulkTarget)
      ? state.bulkTarget
      : "";

    const move = document.createElement("button");
    move.id = "bulk-move";
    move.type = "button";
    move.className = "secondary bulk-move";
    move.textContent = t("bulk.move");
    move.disabled = state.bulkBusy || count === 0 || select.value === "";
    select.addEventListener("change", () => {
      state.bulkTarget = select.value;
      move.disabled = state.bulkBusy || count === 0 || select.value === "";
    });
    move.addEventListener("click", () => {
      if (!select.value || state.bulkBusy || state.selection.size === 0) return;
      void bulkMove([...state.selection.keys()], select.value);
    });

    const del = document.createElement("button");
    del.id = "bulk-delete";
    del.type = "button";
    del.className = "secondary bulk-delete";
    del.textContent = t("bulk.delete");
    del.disabled = state.bulkBusy || count === 0;
    del.addEventListener(
      "click",
      () => void bulkDelete([...state.selection.keys()]),
    );

    const clear = document.createElement("button");
    clear.id = "bulk-clear";
    clear.type = "button";
    clear.className = "bulk-clear";
    clear.textContent = t("bulk.clear");
    clear.disabled = state.bulkBusy || count === 0;
    clear.addEventListener("click", () => {
      state.selection.clear();
      state.bulkTarget = "";
      state.bulkNotice = null;
      syncSelectionUI();
    });

    bar.append(label, select, move, del, clear);

    if (state.bulkNotice) {
      const noticeState = state.bulkNotice;
      const notice = document.createElement("div");
      notice.id = "bulk-notice";
      notice.tabIndex = -1;
      notice.className = `bulk-notice ${state.bulkNotice.kind}`;
      notice.setAttribute(
        "role",
        state.bulkNotice.kind === "error" ? "alert" : "status",
      );
      const summary = document.createElement("span");
      summary.className = "bulk-notice-summary";
      summary.textContent = bulkFailureText(
        state.bulkNotice.done,
        state.bulkNotice.failures,
        state.bulkNotice.key,
      );
      notice.append(summary);
      // Past three failures the summary stays short, while the full per-card
      // list is one click (or keyboard toggle) away instead of hidden forever.
      if (state.bulkNotice.failures.length > 3) {
        const details = document.createElement("details");
        details.className = "bulk-failures";
        // The state lives on the notice, not the rebuilt <details> node, so an
        // SSE refresh keeps the per-card reasons open while the user is reading
        // them.
        details.open = noticeState.open === true;
        details.addEventListener("toggle", () => {
          noticeState.open = details.open;
        });
        const toggle = document.createElement("summary");
        toggle.id = "bulk-failures-toggle";
        toggle.textContent = t("bulk.allFailures", {
          n: state.bulkNotice.failures.length,
        });
        const list = document.createElement("ul");
        for (const failure of state.bulkNotice.failures) {
          const item = document.createElement("li");
          item.textContent = `#${failure.id}: ${bulkFailureReason(failure)}`;
          list.append(item);
        }
        details.append(toggle, list);
        notice.append(details);
      }
      bar.append(notice);
    }

    if (focusedId) {
      const control = document.getElementById(focusedId);
      if (control instanceof HTMLElement && !control.disabled) {
        control.focus({ preventScroll: true });
      }
    }
  }

  /**
   * Format the failure detail once for bar and toast. The first three keep the
   * message readable; the count makes clear how many sit behind the ellipsis.
   */
  function bulkFailureText(done, failures, key) {
    const listed = failures
      .slice(0, 3)
      .map((failure) => `#${failure.id}: ${bulkFailureReason(failure)}`)
      .join(" · ");
    const more = failures.length > 3 ? " …" : "";
    return `${t(key, { done, failed: failures.length })} — ${listed}${more}`;
  }

  /** Re-render one failure in the current language from its structured code. */
  function bulkFailureReason(failure) {
    if (!failure.code) return failure.message;
    const key = `error.${failure.code}`;
    const label = I18N[state.lang]?.[key] ?? I18N.en[key];
    if (!label) return failure.message;
    return failure.detail ? `${label}: ${failure.detail}` : label;
  }

  /** Keep the code and untranslated server detail beside the fallback text. */
  function bulkFailureRecord(id, error) {
    return {
      id,
      code:
        error && typeof error === "object" && typeof error.code === "string"
          ? error.code
          : null,
      detail:
        error && typeof error === "object" && typeof error.detail === "string"
          ? error.detail
          : null,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  /**
   * Freeze each target's { id, revision, title, fromState } when the user is
   * asked to confirm. Requests then carry that revision, so a concurrent edit
   * turns into a 409 failure instead of silently moving or deleting the newer
   * card. The state at confirmation time is also what decides the move scope:
   * an SSE refresh while requests are in flight must not add or remove cards
   * from the set the user agreed to.
   */
  function bulkTargets(ids) {
    const targets = [];
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const card = findCard(id);
      if (card) {
        targets.push({
          id: card.id,
          revision: card.revision,
          title: card.title,
          fromState: card.state,
        });
      }
    }
    return targets;
  }

  async function bulkMove(ids, column) {
    if (state.bulkBusy) return;
    const targets = bulkTargets(ids);
    if (targets.length === 0) return;
    // Cards already in the destination need no request, so only ask when at
    // least one card would actually move.
    const changing = targets.filter((target) => target.fromState !== column);
    if (changing.length === 0) {
      toast(t("bulk.alreadyThere"));
      return;
    }
    const columnName = t(`column.${column}`);
    const prompt =
      changing.length === 1
        ? t("bulk.confirmMoveOne", { column: columnName })
        : t("bulk.confirmMoveMany", {
            n: changing.length,
            column: columnName,
          });
    if (!window.confirm(prompt)) return;
    const endpoint = actionForColumn(column);
    const body = column === "someday" ? { to: "someday" } : {};
    state.bulkBusy = true;
    state.bulkNotice = null;
    syncSelectionUI();
    const succeeded = [];
    const failures = [];
    let moved = 0;
    // Only the cards the confirmation named. Re-read state here (or skip one
    // that already appears in the target column) and a live move could turn a
    // confirmed move into a silent no-op while moving a card the user never
    // approved.
    for (const target of changing) {
      try {
        await api(`/api/cards/${target.id}/${endpoint}`, {
          method: "POST",
          body: { ...body, expectedRevision: target.revision },
        });
        succeeded.push(target.id);
        moved += 1;
      } catch (error) {
        failures.push(bulkFailureRecord(target.id, error));
      }
    }
    for (const id of succeeded) state.selection.delete(id);
    try {
      await refresh();
    } finally {
      state.bulkBusy = false;
    }

    if (failures.length > 0) {
      state.bulkNotice = {
        kind: "error",
        key: "bulk.partialMoved",
        done: moved,
        failures,
        open: false,
      };
      toast(bulkFailureText(moved, failures, state.bulkNotice.key), "error");
      state.bulkTarget = column;
    } else {
      state.bulkNotice = null;
      state.bulkTarget = "";
      if (moved > 0) {
        toast(
          moved === 1 ? t("bulk.movedOne") : t("bulk.movedMany", { n: moved }),
        );
      } else {
        toast(t("bulk.alreadyThere"));
      }
    }
    syncSelectionUI();
    if (failures.length > 0) focusBulkRecovery("bulk-move");
  }

  async function bulkDelete(ids) {
    if (state.bulkBusy) return;
    const targets = bulkTargets(ids);
    if (targets.length === 0) return;
    const prompt =
      targets.length === 1
        ? t("bulk.confirmDeleteOne")
        : t("bulk.confirmDeleteMany", { n: targets.length });
    if (!window.confirm(prompt)) return;
    state.bulkBusy = true;
    state.bulkNotice = null;
    syncSelectionUI();
    const succeeded = [];
    const failures = [];
    for (const target of targets) {
      try {
        await api(`/api/cards/${target.id}`, {
          method: "DELETE",
          body: { expectedRevision: target.revision },
        });
        succeeded.push(target.id);
      } catch (error) {
        failures.push(bulkFailureRecord(target.id, error));
      }
    }
    for (const id of succeeded) state.selection.delete(id);
    try {
      await refresh();
    } finally {
      state.bulkBusy = false;
    }

    if (failures.length > 0) {
      state.bulkNotice = {
        kind: "error",
        key: "bulk.partialDeleted",
        done: succeeded.length,
        failures,
        open: false,
      };
      toast(
        bulkFailureText(succeeded.length, failures, state.bulkNotice.key),
        "error",
      );
    } else {
      state.bulkNotice = null;
      state.bulkTarget = "";
      if (succeeded.length > 0) {
        toast(
          succeeded.length === 1
            ? t("bulk.deletedOne")
            : t("bulk.deletedMany", { n: succeeded.length }),
        );
      }
    }
    syncSelectionUI();
    if (failures.length > 0) focusBulkRecovery("bulk-delete");
  }

  /**
   * After a partial failure the bar has been rebuilt and the control the user
   * pressed may now be disabled. Put focus on the still-usable retry button,
   * or on the failure notice when no selection remains to retry.
   */
  function focusBulkRecovery(preferredId) {
    const preferred = document.getElementById(preferredId);
    if (preferred instanceof HTMLElement && !preferred.disabled) {
      preferred.focus({ preventScroll: true });
      return;
    }
    const notice = document.getElementById("bulk-notice");
    if (notice instanceof HTMLElement) notice.focus({ preventScroll: true });
  }

  /* ------------------------------ card page --------------------------- */

  /**
   * Go to a card page. The hash is the link: shareable, reloadable, and the
   * back button returns to whatever board filter the reader came from.
   */
  function openCard(id) {
    let origin = state.cardReturnHash;
    if (state.route !== "card") {
      origin = window.location.hash || "#/board";
      state.cardReturnHash = origin;
    }
    window.location.hash = cardPath(id);
    // Setting the hash first creates the navigation's own history entry. The
    // origin belongs to that new entry, not to the page we just left.
    window.history.replaceState(
      cardHistoryState(window.history.state, origin),
      "",
    );
  }

  /** Leave the card page for where the reader came from (or the board). */
  function closeCardPage() {
    const back = state.cardReturnHash || boardFilterHash(state.filter);
    state.cardReturnHash = "";
    window.location.hash = back;
  }

  /** Drop the page's content without navigating (a route change calls this). */
  function clearCardPage() {
    state.openCardId = null;
    state.cardPageFor = null;
    state.cardPageRelated.clear();
    // The return target belongs to the card page that was just left. A browser
    // Back/Forward move must not reuse an old origin for a later open.
    state.cardReturnHash = "";
    els.cardPage.textContent = "";
    document.title = "KanbanPlus";
  }

  /** The card page's loading/error state, with the same spinner as the board. */
  function renderCardPageStatus(kind, message = "") {
    const status = document.createElement("div");
    status.className = "board-status card-page-status";
    status.setAttribute("role", kind === "loading" ? "status" : "alert");
    if (kind === "loading") {
      status.setAttribute("aria-live", "polite");
      const spinner = document.createElement("div");
      spinner.className = "spinner";
      spinner.setAttribute("aria-hidden", "true");
      const label = document.createElement("p");
      label.textContent = t("cardPage.loading");
      status.append(spinner, label);
      return status;
    }

    const label = document.createElement("p");
    label.textContent = t("cardPage.loadFailed");
    status.append(label);
    if (message) {
      const detail = document.createElement("p");
      detail.className = "board-status-detail";
      detail.textContent = message;
      status.append(detail);
    }
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "retry-button";
    retry.textContent = t("cardPage.retry");
    retry.addEventListener("click", () => {
      state.cardPageFor = null;
      void renderCardPage();
    });
    const back = document.createElement("button");
    back.type = "button";
    back.className = "retry-button";
    back.textContent = t("cardPage.back");
    back.addEventListener("click", closeCardPage);
    status.append(retry, back);
    return status;
  }

  /** A card by id from the board in hand, or from the page's `related` set. */
  function findCard(id) {
    return (
      state.cards.find((entry) => entry.id === id) ??
      state.cardPageRelated.get(id) ??
      null
    );
  }

  /**
   * How many badges a card shows before it summarises the rest as `+N`.
   *
   * Three is what a fixed-height card fits beside its gist without the label
   * block growing taller than the frame; the full list lives in the card
   * dialog, and the badge order above puts the reasons a reader cares about
   * first.
   */
  const CARD_BADGES = 3;

  function spendBadges(badges) {
    if (badges.length <= CARD_BADGES) return badges;
    const shown = badges.slice(0, CARD_BADGES);
    const hidden = badges.slice(CARD_BADGES);
    // The `+N` carries the hidden labels in its tooltip, so nothing is gone
    // without a way to read it.
    const rest = badge(`+${hidden.length}`, "more");
    rest.title = hidden.map((entry) => entry.textContent).join(" · ");
    return [...shown, rest];
  }

  /**
   * The direction control in the card dialog.
   *
   * Disabled without a project: the server refuses an orphan direction, and a
   * field that can only produce an error is worse than a field that says why.
   */
  function subprojectField(card) {
    const input = textInput(card.subproject ?? "", async (value) => {
      await saveCard(card.id, { subproject: value.trim() || null });
    });
    input.placeholder = t("drawer.subprojectPlaceholder");
    if (!card.project) {
      input.disabled = true;
      input.placeholder = t("drawer.subprojectFirst");
    }
    return input;
  }

  let cardPageRequest = 0;

  async function renderCardPage() {
    const id = state.openCardId;
    if (id === null) return;
    const request = ++cardPageRequest;
    const firstLoad = state.cardPageFor !== id;
    const previousScroll = window.scrollY;
    if (firstLoad) {
      state.cardPageFor = id;
      els.cardPage.textContent = "";
      els.cardPage.append(renderCardPageStatus("loading"));
      window.scrollTo({ top: 0 });
    }

    let payload;
    try {
      // The page always fetches the full card: the board it came from holds a
      // summary, and a link opened cold holds no board at all. One request
      // returns the body, notes, history and the titles of related cards.
      payload = await api(`/api/cards/${id}`);
    } catch (error) {
      if (request !== cardPageRequest || state.openCardId !== id) return;
      // A mutation redraw can fail while the page is fine: keep the card on
      // screen and report the failure, instead of replacing it with an error.
      if (!firstLoad && els.cardPage.querySelector(".dialog-head") !== null) {
        toast(error.message, "error");
        return;
      }
      els.cardPage.textContent = "";
      els.cardPage.append(renderCardPageStatus("error", error.message));
      return;
    }
    // A slow earlier read must not overwrite a newer card page.
    if (request !== cardPageRequest || state.openCardId !== id) return;
    const card = payload.card;
    if (Array.isArray(payload.projects)) state.projects = payload.projects;
    state.cardPageRelated = new Map(
      (payload.related ?? []).map((entry) => [entry.id, entry]),
    );

    els.cardPage.textContent = "";

    const header = document.createElement("div");
    header.className = "dialog-head";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "mini-button";
    back.textContent = t("cardPage.back");
    back.addEventListener("click", closeCardPage);
    const heading = document.createElement("h2");
    heading.textContent = `#${card.id} ${card.title}`;
    const pill = document.createElement("span");
    pill.className = "state-pill";
    pill.textContent = t(`column.${card.state}`);
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "mini-button";
    copy.textContent = t("cardPage.copyLink");
    copy.addEventListener("click", () => void copyCardLink());
    header.append(back, heading, pill, copy);

    const body = document.createElement("div");
    body.className = "dialog-body";

    // Two columns: what the card *is* on the left, how it connects on the
    // right. A panel this wide with one column would stretch every input to
    // half a metre.
    const columns = document.createElement("div");
    columns.className = "dialog-columns";
    const main = document.createElement("div");
    main.className = "dialog-main";
    const side = document.createElement("div");
    side.className = "dialog-side";
    columns.append(main, side);
    body.append(columns);

    // editable fields
    main.append(
      field(
        t("drawer.title"),
        textInput(card.title, async (value) => {
          await saveCard(id, { title: value });
        }),
      ),
      markdownField(
        t("drawer.body"),
        markdownBlock({
          value: card.body ?? "",
          hint: t("drawer.editHint"),
          doneLabel: t("drawer.saveEdit"),
          placeholder: t("drawer.bodyEmpty"),
          rows: 16,
          onSave: async (value) => {
            await saveCard(id, { body: value });
          },
        }),
        t("drawer.edit"),
      ),
    );

    const fields = document.createElement("div");
    fields.className = "row";
    fields.append(
      field(
        t("drawer.assignee"),
        textInput(card.assignee ?? "", async (value) => {
          await saveCard(id, { assignee: value });
        }),
      ),
      field(
        t("drawer.reviewer"),
        textInput(card.reviewer ?? "", async (value) => {
          await saveCard(id, { reviewer: value });
        }),
      ),
      field(
        t("drawer.project"),
        projectPicker(card.project ?? "", async (value) => {
          // "no project" is not the empty string — the API spells it null.
          await saveCard(id, { project: value || null });
        }).element,
      ),
      field(t("drawer.subproject"), subprojectField(card)),
      field(
        t("drawer.priority"),
        selectInput(
          card.priority ?? "normal",
          PRIORITY_OPTIONS.map((value) => ({
            value,
            label: t(`priority.${value}`),
          })),
          async (value) => {
            await saveCard(id, { priority: value });
          },
        ),
      ),
    );
    main.append(notesField(card));

    // The transitions live in the footer, next to the one destructive action —
    // the same shape the new-card modal's footer uses.
    const actions = document.createElement("div");
    actions.className = "actions";
    for (const [labelKey, action, enabled, actionBody] of [
      [
        "drawer.claim",
        "claim",
        card.state === "todo" || card.state === "someday",
        undefined,
      ],
      [
        "drawer.requestReview",
        "review",
        card.state !== "done" && card.state !== "review",
        undefined,
      ],
      ["drawer.done", "done", card.state !== "done", undefined],
      ["drawer.reopen", "reopen", card.state !== "todo", undefined],
      ["drawer.someday", "move", card.state !== "someday", { to: "someday" }],
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = t(labelKey);
      button.disabled = !enabled;
      button.addEventListener(
        "click",
        () => void transition(id, action, actionBody),
      );
      actions.append(button);
    }

    // The left column is what the card *is* — title, body, notes. Everything
    // about who owns it and how it connects belongs on the right, so the
    // reader does not scroll past five inputs to reach the prose.
    side.append(fields, hierarchyField(card));

    // relations — one edge, shown from both ends
    side.append(
      relationField(
        card,
        "blockedBy",
        t("drawer.blockedBy"),
        t("drawer.addUpstream"),
      ),
      relationField(
        card,
        "blocks",
        t("drawer.blocks"),
        t("drawer.addDownstream"),
      ),
    );

    // history — best-effort, and filled in after the panel is on screen so a
    // slow read never delays opening a card
    const historyField = field(t("drawer.history"));
    const historyList = document.createElement("ul");
    historyList.className = "history";
    historyField.append(historyList);
    side.append(historyField);

    // delete — one word, beside the transitions it shares the footer with
    const del = document.createElement("button");
    del.type = "button";
    del.className = "danger";
    del.textContent = t("drawer.delete");
    del.addEventListener("click", async () => {
      if (!window.confirm(t("drawer.confirmDelete", { id }))) return;
      try {
        await api(`/api/cards/${id}`, { method: "DELETE" });
        toast(`deleted #${id}`);
        const returnHash = cardDeleteReturnHash(
          state.cardReturnHash,
          state.filter,
        );
        state.cardReturnHash = "";
        window.location.hash = returnHash;
      } catch (error) {
        toast(error.message, "error");
      }
    });
    actions.append(del);

    const foot = document.createElement("div");
    foot.className = "dialog-foot";
    foot.append(actions);

    els.cardPage.append(header, body, foot);
    appendHistory(historyList, payload.history ?? []);
    // A save redraws the page; keep the reader where they were. A new card
    // starts at the top.
    window.scrollTo({ top: firstLoad ? 0 : previousScroll });
    document.title = `#${card.id} ${card.title} · KanbanPlus`;
  }

  /** Put the link in the address bar on the clipboard, or show it if it cannot. */
  async function copyCardLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast(t("cardPage.copied"));
    } catch {
      toast(window.location.href);
    }
  }

  /** The card's history, rendered from the response that fetched the card. */
  function appendHistory(list, events) {
    if (events.length === 0) {
      const item = document.createElement("li");
      item.className = "history-empty";
      item.textContent = t("drawer.none");
      list.append(item);
      return;
    }
    for (const event of events) {
      const item = document.createElement("li");
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = `${event.actor.type}/${event.actor.name}`;
      const what = document.createElement("span");
      what.textContent = `${describeEvent(event)} · ${formatRelativeTime(event.ts, Date.now(), t)}`;
      item.append(who, what);
      list.append(item);
    }
  }

  /**
   * One end of the relation graph. `side` is the card field holding the ids:
   * `blockedBy` is upstream (this card waits on them), `blocks` is downstream
   * (they wait on this card). Adding from either side writes the same edge.
   */
  /** The umbrella this card belongs to, and the parts it is composed of. */
  /**
   * `[# card] [action]` on one line, in a column narrow enough to break it.
   *
   * The pair is a grid, not a flex row: flex items refuse to shrink below the
   * intrinsic width of the input inside them, which is how the parent input,
   * its button and the child input ended up stacked on top of each other.
   * `minmax(0, 1fr)` lets the field shrink; the button keeps its word.
   */
  function linkRow({ placeholder, label, onSubmit }) {
    const row = document.createElement("div");
    row.className = "link-row";
    const input = document.createElement("input");
    input.type = "number";
    input.min = "1";
    input.inputMode = "numeric";
    input.placeholder = placeholder;
    const press = document.createElement("button");
    press.type = "button";
    press.className = "mini-button";
    press.textContent = label;
    const submit = () => {
      const id = Number(input.value);
      if (!Number.isInteger(id) || id <= 0) {
        toast(t("modal.enterId"), "error");
        return;
      }
      void onSubmit(id).then(
        () => {
          input.value = "";
        },
        () => undefined,
      );
    };
    press.addEventListener("click", submit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    row.append(input, press);
    return row;
  }

  function hierarchyField(card) {
    const wrapper = field(t("drawer.hierarchy"));
    const chips = document.createElement("div");
    chips.className = "blockers";

    if (card.parent != null) {
      const parent = findCard(card.parent);
      const chip = document.createElement("span");
      chip.className = "badge relation";
      chip.textContent = `⤷ #${card.parent}${parent ? ` ${parent.title} (${parent.state})` : ""}`;
      chip.title = parent?.title ?? `#${card.parent}`;
      chip.addEventListener("click", () => void openCard(card.parent));
      const detach = document.createElement("button");
      detach.className = "icon-button";
      detach.type = "button";
      detach.textContent = "✕";
      detach.setAttribute(
        "aria-label",
        t("drawer.unparent", { id: card.parent }),
      );
      detach.addEventListener("click", async (event) => {
        event.stopPropagation();
        try {
          await api(`/api/cards/${card.id}/unparent`, {
            method: "POST",
            body: {},
          });
          await refresh();
        } catch (error) {
          toast(error.message, "error");
        }
      });
      chip.append(detach);
      chips.append(chip);
    } else if ((card.children ?? []).length === 0) {
      // A card with children is an umbrella and cannot gain a parent; a
      // standalone card may go either way.
      chips.append(
        linkRow({
          placeholder: t("drawer.setParent"),
          label: t("drawer.parent"),
          onSubmit: async (parent) => {
            try {
              await api(`/api/cards/${card.id}/parent`, {
                method: "POST",
                body: { parent },
              });
              await refresh();
            } catch (error) {
              toast(error.message, "error");
            }
          },
        }),
      );
    }

    const children = (card.children ?? [])
      .map((id) => findCard(id))
      .filter(Boolean);
    if (children.length > 0) {
      const done = children.filter((child) => child.state === "done").length;
      const progress = document.createElement("span");
      progress.className = "badge";
      progress.textContent = t("drawer.childProgress", {
        done,
        total: children.length,
      });
      chips.append(progress);
      for (const child of children) {
        const chip = document.createElement("span");
        chip.className = "badge relation";
        chip.textContent = `#${child.id} [${child.state}] ${child.title}`;
        chip.title = child.title;
        chip.addEventListener("click", () => void openCard(child.id));
        chips.append(chip);
      }
    }

    if (card.parent == null) {
      chips.append(
        linkRow({
          placeholder: t("drawer.addChild"),
          label: t("drawer.addChildButton"),
          onSubmit: async (child) => {
            try {
              // Attaching changes the child card, so the call is addressed to it.
              await api(`/api/cards/${child}/parent`, {
                method: "POST",
                body: { parent: card.id },
              });
              await refresh();
            } catch (error) {
              toast(error.message, "error");
            }
          },
        }),
      );
    }

    wrapper.append(chips);
    return wrapper;
  }

  function relationField(card, side, label, placeholder) {
    const wrapper = field(label);
    const chips = document.createElement("div");
    chips.className = "blockers";

    const ids = card[side] ?? [];
    if (ids.length === 0) {
      const none = document.createElement("span");
      none.className = "badge";
      none.textContent = t("drawer.none");
      chips.append(none);
    }

    for (const otherId of ids) {
      const other = findCard(otherId);
      const chip = document.createElement("span");
      chip.className = "badge relation";
      chip.textContent = `#${otherId}${other ? ` ${other.title} (${other.state})` : ""}`;
      chip.title = other?.title ?? `#${otherId}`;
      chip.addEventListener("click", () => void openCard(otherId));
      const remove = document.createElement("button");
      remove.className = "icon-button";
      remove.type = "button";
      remove.textContent = "✕";
      remove.setAttribute("aria-label", t("drawer.unrelate", { id: otherId }));
      remove.addEventListener("click", async (event) => {
        event.stopPropagation();
        try {
          await api(`/api/cards/${card.id}/unrelate`, {
            method: "POST",
            body: { other: otherId },
          });
          await refresh();
        } catch (error) {
          toast(error.message, "error");
        }
      });
      chip.append(remove);
      chips.append(chip);
    }

    chips.append(
      linkRow({
        placeholder,
        label: t("drawer.relate"),
        onSubmit: async (other) => {
          try {
            await api(`/api/cards/${card.id}/relate`, {
              method: "POST",
              body: {
                other,
                direction: side === "blocks" ? "downstream" : "upstream",
              },
            });
            await refresh();
          } catch (error) {
            toast(error.message, "error");
          }
        },
      }),
    );
    wrapper.append(chips);
    return wrapper;
  }

  /** Remarks and the documents they link to. */
  function notesField(card) {
    const wrapper = field(t("drawer.notes"));
    const list = document.createElement("div");
    list.className = "notes";

    const notes = card.notes ?? [];
    if (notes.length === 0) {
      const none = document.createElement("span");
      none.className = "badge";
      none.textContent = t("drawer.noNotes");
      list.append(none);
    }

    for (const note of notes) {
      const item = document.createElement("div");
      item.className = "note";

      const text = markdownBlock({
        value: note.text,
        hint: t("drawer.editHint"),
        doneLabel: t("drawer.saveEdit"),
        rows: 6,
        className: "note-body",
        // A remark is markdown too — a checklist or a shell snippet in a note
        // should read as one, not as its punctuation.
        onSave: async (value) => {
          try {
            await api(`/api/cards/${card.id}/notes/${note.id}`, {
              method: "PATCH",
              body: { text: value },
            });
            await refresh();
          } catch (error) {
            toast(error.message, "error");
            await refresh();
          }
        },
      });
      item.append(text.element);

      if (note.url) {
        const kind = docKindOf(note.url);
        const link = document.createElement("button");
        link.type = "button";
        link.className = "note-link";
        link.textContent = note.url;
        link.title = kind === "link" ? t("doc.newTab") : t("drawer.openDoc");
        link.addEventListener("click", () => {
          if (kind === "link") {
            window.open(note.url, "_blank", "noreferrer");
            return;
          }
          void openDoc(note.url);
        });
        item.append(link);
      }

      const meta = document.createElement("span");
      meta.className = "note-meta";
      meta.textContent = `${note.createdBy} · ${formatRelativeTime(note.createdAt, Date.now(), t)}`;
      item.append(meta);

      const remove = document.createElement("button");
      remove.className = "icon-button";
      remove.type = "button";
      remove.textContent = "✕";
      remove.setAttribute(
        "aria-label",
        t("drawer.removeNote", { id: note.id }),
      );
      remove.addEventListener("click", async () => {
        try {
          await api(`/api/cards/${card.id}/notes/${note.id}`, {
            method: "DELETE",
          });
          await refresh();
        } catch (error) {
          toast(error.message, "error");
        }
      });
      item.append(remove);
      list.append(item);
    }

    const noteText = document.createElement("input");
    noteText.type = "text";
    noteText.placeholder = t("drawer.noteText");
    const noteUrl = document.createElement("input");
    noteUrl.type = "text";
    noteUrl.placeholder = t("drawer.noteUrl");
    const add = document.createElement("button");
    add.type = "button";
    add.className = "secondary";
    add.textContent = t("drawer.addNote");
    add.addEventListener("click", async () => {
      const text = noteText.value.trim();
      if (!text) {
        toast(t("drawer.needsText"), "error");
        return;
      }
      try {
        await api(`/api/cards/${card.id}/notes`, {
          method: "POST",
          body: { text, url: noteUrl.value.trim() || null },
        });
        noteText.value = "";
        noteUrl.value = "";
        await refresh();
      } catch (error) {
        toast(error.message, "error");
      }
    });
    list.append(noteText, noteUrl, add);
    wrapper.append(list);
    return wrapper;
  }

  /* ----------------------------- documents ---------------------------- */

  /** Reads a note's document from the server and shows it in place. */
  async function openDoc(url) {
    els.docBackdrop.hidden = false;
    els.docViewer.hidden = false;
    docShell(url);
    try {
      const payload = await api(`/api/doc?path=${encodeURIComponent(url)}`);
      renderDoc(payload);
    } catch (error) {
      docFailure(error.message);
    }
  }

  function closeDoc() {
    els.docBackdrop.hidden = true;
    els.docViewer.hidden = true;
    els.docViewer.textContent = "";
  }

  function docShell(url) {
    els.docViewer.textContent = "";
    const header = document.createElement("div");
    header.className = "doc-header";
    const title = document.createElement("h2");
    title.textContent = url;
    const close = document.createElement("button");
    close.className = "icon-button";
    close.type = "button";
    close.textContent = "✕";
    close.setAttribute("aria-label", t("doc.close"));
    close.addEventListener("click", closeDoc);
    header.append(title, close);

    const hint = document.createElement("p");
    hint.className = "doc-hint";
    hint.textContent = t("doc.hint");

    const body = document.createElement("div");
    body.className = "doc-body";
    const loading = document.createElement("p");
    loading.textContent = t("doc.loading");
    body.append(loading);

    els.docViewer.append(header, hint, body);
  }

  function docFailure(message) {
    const body = els.docViewer.querySelector(".doc-body");
    if (!body) return;
    body.textContent = "";
    const failed = document.createElement("p");
    failed.className = "doc-failed";
    failed.textContent = `${t("doc.failed")} — ${message}`;
    body.append(failed);
  }

  function renderDoc(doc) {
    const body = els.docViewer.querySelector(".doc-body");
    if (!body) return;
    body.textContent = "";

    if (doc.kind === "html") {
      // Sandboxed: the document is content, never code running in this origin.
      const frame = document.createElement("iframe");
      frame.className = "doc-frame";
      frame.setAttribute("sandbox", "");
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.srcdoc = rewriteDocRefs(doc.content ?? "", doc.path);
      body.append(frame);
      return;
    }

    if (doc.kind === "markdown") {
      const article = document.createElement("article");
      article.className = "markdown";
      article.innerHTML = markdownToHtml(doc.content ?? "", {
        resolveHref: (href) => resolveDocRef(href, doc.path),
        resolveSrc: (src) => resolveDocRef(src, doc.path),
      });
      body.append(article);
      return;
    }

    const pre = document.createElement("pre");
    pre.className = "doc-text";
    pre.textContent = doc.content ?? "";
    body.append(pre);
  }

  async function saveCard(id, patch) {
    try {
      await api(`/api/cards/${id}`, { method: "PATCH", body: patch });
      await refresh();
    } catch (error) {
      toast(error.message, "error");
      await refresh();
    }
  }

  /* -------------------------------- modal ---------------------------- */

  /**
   * The project control: a dropdown of the slugs in use, so nobody has to
   * remember one, with an escape hatch for a slug the board has not seen yet.
   *
   * It hands back the control and a `value()` reader rather than just the node,
   * because a form can be submitted without any change event firing — ⌘↵ on a
   * slug typed a moment ago, say — and the caller still has to know the answer.
   */
  function projectPicker(value, onChange) {
    const NEW = "__new";
    const slugs = state.projects;

    const select = document.createElement("select");
    select.setAttribute("aria-label", t("drawer.project"));
    const none = document.createElement("option");
    none.value = "";
    none.textContent = t("modal.noProject");
    select.append(none);
    for (const slug of slugs) {
      const option = document.createElement("option");
      option.value = slug;
      option.textContent = slug;
      select.append(option);
    }
    const fresh = document.createElement("option");
    fresh.value = NEW;
    fresh.textContent = t("modal.newProject");
    select.append(fresh);
    select.value = slugs.includes(value) ? value : "";

    const typed = textInput(value, (next) => onChange(next.trim()));
    typed.placeholder = t("modal.projectPlaceholder");
    typed.autocomplete = "off";
    typed.spellcheck = false;

    const back = document.createElement("button");
    back.type = "button";
    back.className = "icon-button";
    back.textContent = "←";
    back.setAttribute("aria-label", t("modal.back"));

    const typer = document.createElement("div");
    typer.className = "project-typer";
    typer.hidden = true;
    typer.append(typed, back);

    select.addEventListener("change", () => {
      if (select.value !== NEW) {
        onChange(select.value);
        return;
      }
      // A slug the board has not seen yet: trade the list for a text box.
      select.hidden = true;
      typer.hidden = false;
      typed.value = "";
      typed.focus();
    });

    back.addEventListener("click", () => {
      typer.hidden = true;
      select.hidden = false;
      select.value = slugs.includes(value) ? value : "";
      select.focus();
    });

    const element = document.createElement("div");
    element.className = "project-picker";
    element.append(select, typer);
    return {
      element,
      value: () => (typer.hidden ? select.value : typed.value),
    };
  }

  async function openModal() {
    // The project dropdown lists the slugs in use, and only the board response
    // knows them. The button lives on the board, so they are normally loaded
    // already; this covers a cold open that lands straight on #/board.
    if (state.projects.length === 0) await refresh();

    els.modal.textContent = "";

    const head = document.createElement("div");
    head.className = "modal-head";
    const heading = document.createElement("h2");
    heading.textContent = t("modal.newCard");
    const hint = document.createElement("p");
    hint.className = "modal-hint";
    hint.textContent = t("modal.hint");
    head.append(heading, hint);

    const title = textInput("", () => {});
    const bodyInput = textArea("", () => {});
    const assignee = textInput(state.actor.name, () => {});
    const reviewer = textInput("", () => {});
    const project = projectPicker("", () => {});
    const subproject = textInput("", () => {});
    subproject.placeholder = t("drawer.subprojectPlaceholder");
    const priority = selectInput(
      "normal",
      PRIORITY_OPTIONS.map((value) => ({
        value,
        label: t(`priority.${value}`),
      })),
      () => {},
    );

    const row = document.createElement("div");
    row.className = "row";
    row.append(
      field(t("drawer.assignee"), assignee),
      field(t("drawer.reviewer"), reviewer),
      field(t("drawer.project"), project.element),
      field(t("drawer.subproject"), subproject),
      field(t("drawer.priority"), priority),
    );

    const form = document.createElement("div");
    form.className = "dialog-body";
    form.append(
      field(t("drawer.title"), title),
      field(t("modal.body"), bodyInput),
      row,
    );

    const submit = async () => {
      if (!title.value.trim()) {
        toast(t("modal.needsTitle"), "error");
        title.focus();
        return;
      }
      try {
        await api("/api/cards", {
          method: "POST",
          body: {
            title: title.value.trim(),
            body: bodyInput.value.trim() || undefined,
            assignee: assignee.value.trim() || undefined,
            reviewer: reviewer.value.trim() || undefined,
            // No project is not a project: the field stays unset rather than
            // becoming the empty string, which the schema rejects.
            project: project.value() || undefined,
            subproject: subproject.value.trim() || undefined,
            priority: priority.value,
          },
        });
        closeModal();
        await refresh();
      } catch (error) {
        toast(error.message, "error");
      }
    };

    // The chord saves without reaching for the mouse, and a select swallows
    // Enter to cycle its options — so only the modifier counts as a submit.
    form.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void submit();
      }
    });

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const submitHint = document.createElement("span");
    submitHint.className = "modal-submit-hint";
    submitHint.textContent = t("modal.submitHint", { key: SUBMIT_KEY });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = t("modal.cancel");
    cancel.addEventListener("click", closeModal);
    const create = document.createElement("button");
    create.type = "button";
    create.className = "primary";
    create.textContent = t("modal.create");
    create.addEventListener("click", () => void submit());
    actions.append(submitHint, cancel, create);

    els.modal.append(head, form, actions);
    els.modalBackdrop.hidden = false;
    els.modal.hidden = false;
    title.focus();
  }

  function closeModal() {
    els.modalBackdrop.hidden = true;
    els.modal.hidden = true;
    els.modal.textContent = "";
  }

  /* ----------------------------- insights ---------------------------- */

  /**
   * The Insights page reads the log once per window and redraws from that.
   *
   * Live events recompute the aggregate, but a burst of them is one recompute:
   * a board being worked by several agents can otherwise turn every SSE frame
   * into a full replay.
   */
  let insightsTimer = null;
  /** Period of the quiet Insights poll while the page is visible. */
  const INSIGHTS_POLL_MS = 12_000;
  let insightsPollTimer = null;
  let insightsFreshnessTimer = null;
  let insightsRenderDeferred = false;

  function insightsScopeKey() {
    return JSON.stringify({
      project: state.insights.pulseProject || "",
      days: state.insights.days,
      pulseFrom: state.insights.pulseFrom,
      pulseTo: state.insights.pulseTo,
    });
  }

  function stopInsightsPolling() {
    if (insightsPollTimer !== null) {
      window.clearInterval(insightsPollTimer);
      insightsPollTimer = null;
    }
    if (insightsFreshnessTimer !== null) {
      window.clearTimeout(insightsFreshnessTimer);
      insightsFreshnessTimer = null;
    }
  }

  /**
   * Repaint the page without rebuilding the custom-range form under someone's
   * cursor. The newest numbers are rendered once focus leaves the form.
   */
  function renderInsightsIfIdle() {
    const active = document.activeElement;
    const range = els.insights.querySelector(".cockpit-range");
    if (active && range && range.contains(active)) {
      insightsRenderDeferred = true;
      // Do not rebuild the form under the caret, but never leave a LIVE badge
      // or a stale error note on screen either: update the live cockpit parts
      // in place and wait for blur/submit to redraw the rest.
      syncInsightsStatusDom();
      return;
    }
    insightsRenderDeferred = false;
    renderInsights();
  }

  /**
   * Refresh the live status parts of the cockpit without replacing the range
   * form. A TTL deadline or failed poll must remove LIVE while a date input
   * still has focus; a full redraw can happen once focus leaves.
   */
  function syncInsightsStatusDom() {
    if (state.route !== "insights") return;
    const data = state.insights.data;
    const cockpit = els.insights.querySelector(".cockpit");
    if (!data || !insightsPayloadOk(data) || !cockpit) return;
    const live = insightsLiveModel(data);
    const liveView = insightsLiveView(data);
    const liveCopy = liveCockpitCopy(liveView, state.lang);
    cockpit.dataset.liveState = liveView.state;
    const dot = cockpit.querySelector(".cockpit-live-dot");
    if (dot) dot.className = `cockpit-live-dot tone-${liveView.tone}`;
    const controls = cockpit.querySelector(".cockpit-live-controls");
    if (controls) {
      controls.replaceWith(insightsLiveControls(data, liveView, liveCopy));
    }
    paintInsightsLiveNote(cockpit, liveView, liveCopy);
    const row = cockpit.querySelector(".cockpit-live-row");
    if (row) row.replaceWith(insightsLiveRow(live, liveView, liveCopy));
  }

  /**
   * redraw at the moment the runtime snapshot crosses its TTL. The poll below
   * fetches new snapshots; this deadline only makes the displayed badge honest
   * between polls without waiting for another SSE event.
   */
  function scheduleInsightsFreshness() {
    if (insightsFreshnessTimer !== null) {
      window.clearTimeout(insightsFreshnessTimer);
      insightsFreshnessTimer = null;
    }
    if (state.route !== "insights" || document.visibilityState === "hidden") {
      return;
    }
    const live = state.insights.data?.live;
    if (!live || !isRuntimeLiveSource(live.source)) return;
    const expiresAt = liveFreshnessExpiresAt(live, state.insights.receivedAt);
    if (expiresAt === null) return;
    const delay = Math.max(0, expiresAt - Date.now() + 50);
    insightsFreshnessTimer = window.setTimeout(() => {
      insightsFreshnessTimer = null;
      if (state.route !== "insights" || document.visibilityState === "hidden") {
        return;
      }
      renderInsightsIfIdle();
    }, delay);
  }

  /** Poll only while Insights is on screen; leaving or hiding clears both timers. */
  function syncInsightsPolling() {
    const active =
      state.route === "insights" && document.visibilityState !== "hidden";
    if (!active) {
      stopInsightsPolling();
      return;
    }
    if (insightsPollTimer === null) {
      insightsPollTimer = window.setInterval(() => {
        if (
          state.route !== "insights" ||
          document.visibilityState === "hidden" ||
          state.insights.loading
        ) {
          return;
        }
        void loadInsights({ quiet: true });
      }, INSIGHTS_POLL_MS);
    }
    if (state.insights.data) scheduleInsightsFreshness();
  }

  function scheduleInsightsRefresh() {
    if (!state.insights.data || state.insights.loading) return;
    if (insightsTimer) return;
    insightsTimer = window.setTimeout(() => {
      insightsTimer = null;
      // The timer was armed while an older scope's frame was on screen. If a
      // user switch (or another load) is in flight now, that request owns the
      // answer; a quiet refresh must not supersede it or clear its data.
      if (!state.insights.data || state.insights.loading) return;
      void loadInsights({ quiet: true });
    }, 1200);
  }

  /**
   * The endpoint wants the zone, not an offset: the same offset means different
   * days in summer and winter, and the browser already knows its own zone.
   */
  function insightsUrl() {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const project = state.insights.pulseProject;
    const projectParam = project
      ? `&project=${encodeURIComponent(project)}`
      : "";
    const rangeParam =
      state.insights.pulseFrom && state.insights.pulseTo
        ? `&pulseFrom=${encodeURIComponent(state.insights.pulseFrom)}&pulseTo=${encodeURIComponent(state.insights.pulseTo)}`
        : "";
    return `/api/insights?days=${state.insights.days}&tz=${encodeURIComponent(timeZone)}${projectParam}${rangeParam}`;
  }

  async function loadInsights({
    quiet = false,
    reconnectSync = false,
    timeoutMs = INSIGHTS_REQUEST_TIMEOUT_MS,
  } = {}) {
    const scope = insightsScopeKey();
    // A slow request for this exact scope is already the freshest answer we
    // can get. Let it finish instead of superseding it on every poll period.
    // A reconnect sync is the exception: the pre-disconnect poll is stale and
    // must never coalesce the fresh request the reconnected stream needs.
    if (
      quietInsightsRefreshIsRedundant(
        quiet,
        scope,
        state.insights.inFlightScopeKey,
        { reconnectSync },
      )
    ) {
      return;
    }
    state.insights.requestSeq += 1;
    const seq = state.insights.requestSeq;
    state.insights.scopeKey = scope;
    state.insights.inFlightScopeKey = scope;
    // Remember which reconnect this request belongs to. An answer from an
    // older generation must not end Reconnecting, even if the sequence check
    // below is somehow bypassed.
    const reconnectGeneration = state.insights.reconnectGeneration;
    // Never paint one scope's numbers under another's filter. Only a frame
    // fetched for this exact scope may be retained and shown as stale later.
    const sameScope = state.insights.dataScope === scope;
    if (!sameScope) {
      state.insights.data = null;
      state.insights.receivedAt = null;
      state.insights.refreshError = null;
    }
    if (!quiet) {
      state.insights.loading = true;
      state.insights.error = null;
      state.insights.refreshError = null;
      renderInsights();
    }
    const watchdog = startInsightsRequestTimeout(timeoutMs);
    try {
      const data = await api(insightsUrl(), { signal: watchdog.signal });
      // A slow answer for an older scope or an older request must not win.
      if (seq !== state.insights.requestSeq) return;
      state.insights.data = data;
      state.insights.projects = Array.isArray(data.projects)
        ? data.projects
        : [];
      state.insights.dataScope = scope;
      state.insights.error = null;
      state.insights.refreshError = null;
      state.insights.receivedAt = Date.now();
      if (
        insightsResponseSettlesReconnect(
          reconnectGeneration,
          state.insights.reconnectGeneration,
        )
      ) {
        state.insights.syncing = false;
      }
      scheduleInsightsFreshness();
    } catch (error) {
      if (seq !== state.insights.requestSeq) return;
      // An aborted fetch reports the browser's generic abort message. Say
      // what actually happened so the stale note is actionable.
      const message = watchdog.signal.aborted
        ? `Insights request timed out after ${timeoutMs}ms`
        : error.message;
      // Keep the last good numbers rather than replacing a working page with
      // an error because one background request failed — but say they are now
      // stale instead of leaving a live badge on old data. That applies only
      // to a frame from the same scope; a project switch never borrows it.
      state.insights.refreshError = message;
      if (state.insights.dataScope !== scope) {
        state.insights.data = null;
        state.insights.receivedAt = null;
      }
      if (!quiet) state.insights.error = message;
    } finally {
      watchdog.cancel();
      if (seq === state.insights.requestSeq) {
        state.insights.inFlightScopeKey = null;
        state.insights.loading = false;
        if (state.route === "insights") renderInsightsIfIdle();
      }
    }
  }

  function insightEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function panelEl(title, lead) {
    const panel = insightEl("section", "panel");
    panel.append(insightEl("h2", "panel-title", title));
    if (lead) panel.append(insightEl("p", "panel-lead", lead));
    return panel;
  }

  /**
   * A failed load still keeps its scope controls on screen. Switching project
   * or range is the way back; "Retry" alone would strand the reader on the
   * failed filter with no way to pick another one.
   */
  function insightsErrorPanel(message) {
    const panel = panelEl(t("insights.title"), null);
    panel.append(insightEl("p", "panel-lead", message));
    const known =
      state.insights.projects.length > 0
        ? state.insights.projects
        : state.projects.map((project) => ({ project }));
    const projects = [...known];
    const current = state.insights.pulseProject;
    if (current && !projects.some((item) => (item.project ?? "") === current)) {
      projects.push({ project: current });
    }
    const controls = insightEl("div", "cockpit-controls");
    controls.append(pulseProjectSelect(projects));
    panel.append(controls);
    const now = new Date();
    panel.append(
      pulseRangeControls({
        from: new Date(now.getTime() - 86_400_000).toISOString(),
        to: now.toISOString(),
      }),
    );
    const retry = insightEl("button", "primary", t("insights.retry"));
    retry.type = "button";
    retry.addEventListener("click", () => void loadInsights());
    panel.append(retry);
    return panel;
  }

  function renderInsights() {
    insightsRenderDeferred = false;
    const data = state.insights.data;
    els.insights.textContent = "";
    els.insights.append(insightsHeader());

    // An error only replaces the page when there is no data to keep. With a
    // previous answer in hand, the cockpit marks those numbers stale instead.
    if (state.insights.error && !data) {
      const grid = insightEl("div", "insight-grid");
      grid.append(
        insightsErrorPanel(state.insights.error),
        insightsWindowControls(),
      );
      els.insights.append(grid);
      return;
    }

    if (!data) {
      const grid = insightEl("div", "insight-grid");
      grid.append(
        insightEl("p", "insights-loading", t("insights.loading")),
        insightsWindowControls(),
      );
      els.insights.append(grid);
      return;
    }

    // The UI is read from disk on every request, so a long-running server can
    // outlive the bundle it started with: the browser may be newer than the
    // API it is talking to. That is a restart, not a crash — say so instead of
    // throwing halfway through the render.
    if (!insightsPayloadOk(data)) {
      const panel = panelEl(t("insights.title"), null);
      panel.append(insightEl("p", "panel-lead", t("insights.outdated")));
      const retry = insightEl("button", "primary", t("insights.retry"));
      retry.type = "button";
      retry.addEventListener("click", () => void loadInsights());
      panel.append(retry);
      els.insights.append(panel);
      return;
    }

    const total = CHART_STATES.reduce(
      (sum, stateId) => sum + (data.states[stateId] ?? 0),
      0,
    );
    if (total === 0) {
      // An empty board is not the same thing as no runtime: a fresh harness
      // snapshot is still the best answer for the Tasks Panel.
      if (data.live && isRuntimeLiveSource(data.live.source)) {
        els.insights.dataset.days = String(data.days);
        const grid = insightEl("div", "insight-grid");
        grid.append(insightsPulsePanel(data));
        els.insights.append(grid);
        return;
      }
      const panel = panelEl(t("insights.title"), t("insights.empty"));
      els.insights.append(panel);
      return;
    }

    els.insights.dataset.days = String(data.days);
    const grid = insightEl("div", "insight-grid");
    grid.append(
      insightsPulsePanel(data),
      insightsWindowControls(),
      insightsStatesPanel(data, total),
      insightsThroughputPanel(data),
      insightsHealthPanel(data),
      insightsStuckPanel(data),
      insightsProjectsPanel(data),
      insightsFlowPanel(data),
    );
    els.insights.append(grid);
  }

  /** Whether the payload has the shape this page was built against. */
  function insightsPayloadOk(data) {
    return Boolean(
      data &&
      Array.isArray(data.series) &&
      data.aging &&
      Array.isArray(data.aging.cards) &&
      data.aging.counts &&
      data.aging.stale &&
      data.aging.thresholds,
    );
  }

  function insightsHeader() {
    const header = insightEl("div", "insights-header");
    header.append(insightEl("h1", null, t("insights.title")));

    const wrapper = insightEl("div", "insights-head");
    wrapper.append(header, insightEl("p", "insights-lead", t("insights.lead")));
    return wrapper;
  }

  /**
   * The 7/30/90 window only scopes the historical panels below the cockpit;
   * the cockpit has its own From/To range. Keep the switch directly above the
   * first panel it governs instead of in the page header.
   */
  function insightsWindowControls() {
    const bar = insightEl("div", "insights-window");
    const controls = insightEl("div", "segmented");
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", t("insights.window"));
    for (const days of [7, 30, 90]) {
      const button = insightEl(
        "button",
        "segmented-option",
        t(`insights.range${days}`),
      );
      button.type = "button";
      button.dataset.days = String(days);
      const active = state.insights.days === days;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
      button.addEventListener("click", () => {
        if (state.insights.days === days) return;
        state.insights.days = days;
        // The old window's numbers under the new label would be a lie, even
        // for the few hundred milliseconds the request takes.
        state.insights.data = null;
        void loadInsights();
      });
      controls.append(button);
    }
    bar.append(controls);
    return bar;
  }

  function insightsStatesPanel(data, total) {
    const panel = panelEl(t("insights.states"), t("insights.statesLead"));
    panel.classList.add("panel-states");
    const grid = insightEl("div", "kpi-grid");
    for (const column of COLUMNS) {
      const value = data.states[column.id] ?? 0;
      const tile = insightEl("div", "kpi");
      tile.style.setProperty("--kpi-color", `var(--col-${column.id})`);
      tile.append(
        insightEl("span", "kpi-label", t(`column.${column.id}`)),
        insightEl("span", "kpi-value", String(value)),
        insightEl("span", "kpi-share", `${Math.round((value / total) * 100)}%`),
      );
      grid.append(tile);
    }

    const done = data.series.reduce((sum, day) => sum + day.done, 0);
    const created = data.series.reduce((sum, day) => sum + day.created, 0);
    const delta = done - data.previous.done;
    // A board younger than the window has nothing to compare against; "+168"
    // would read as an improvement rather than as "this is all there is".
    const hasBaseline = data.previous.created + data.previous.done > 0;
    const summary = insightEl("p", "insight-summary");
    summary.append(
      insightEl(
        "span",
        null,
        `${t("insights.open")} ${total - (data.states.done ?? 0)} · ` +
          `${t("insights.inPlay")} ${(data.states.doing ?? 0) + (data.states.review ?? 0)} · ` +
          t("insights.period", { created, done }),
      ),
      insightEl(
        "span",
        !hasBaseline
          ? "delta"
          : delta > 0
            ? "delta up"
            : delta < 0
              ? "delta down"
              : "delta",
        hasBaseline
          ? `${t("insights.vsPrevious", { n: data.days })} ${signed(delta)}`
          : t("insights.noBaseline"),
      ),
    );
    panel.append(grid, summary);
    return panel;
  }

  const SCATTER_ACTIONS = [
    { key: "claim", labelKey: "insights.actionClaim", color: "var(--ck-sky)" },
    {
      key: "review",
      labelKey: "insights.actionReview",
      color: "var(--ck-violet)",
    },
    { key: "done", labelKey: "insights.actionDone", color: "var(--ck-green)" },
    { key: "move", labelKey: "insights.actionMove", color: "var(--ck-amber)" },
  ];

  function insightsLiveModel(data) {
    return (
      data.live ?? {
        doing: data.states?.doing ?? 0,
        review: data.states?.review ?? 0,
        todo: data.states?.todo ?? 0,
        activeAgents: 0,
        mainAgents: 0,
        subagents: 0,
        source: "board",
        models: [],
      }
    );
  }

  function insightsLiveView(data) {
    return liveCockpitStatus({
      live: data.live ?? null,
      freshness: data.liveFreshness,
      updatedAt: data.live?.updatedAt ?? data.generatedAt,
      receivedAt: state.insights.receivedAt,
      loading: state.insights.loading,
      error: state.insights.error ?? state.insights.refreshError ?? null,
      reconnecting:
        state.liveConnection === "reconnecting" || state.insights.syncing,
    });
  }

  function insightsLiveControls(data, liveView, liveCopy) {
    const controls = insightEl("div", "cockpit-controls cockpit-live-controls");
    controls.append(pulseProjectSelect(data.projects ?? []));
    const statusChip = insightEl(
      "span",
      `cockpit-source-chip tone-${liveView.tone}`,
      liveCopy.badge,
    );
    statusChip.dataset.liveState = liveView.state;
    controls.append(statusChip);
    if (liveCopy.sources) {
      controls.append(insightEl("span", "cockpit-harness", liveCopy.sources));
    }
    if (liveCopy.updated) {
      const updated = insightEl("span", "cockpit-updated", liveCopy.updated);
      if (liveView.updatedAt !== null) {
        updated.title = new Date(liveView.updatedAt).toLocaleString();
      }
      controls.append(updated);
    }
    return controls;
  }

  function paintInsightsLiveNote(cockpit, liveView, liveCopy) {
    const existing = cockpit.querySelector(".cockpit-live-note");
    if (liveView.state !== "stale") {
      existing?.remove();
      return;
    }
    if (existing) {
      existing.textContent = liveCopy.note;
      return;
    }
    const stale = insightEl("p", "cockpit-live-note", liveCopy.note);
    stale.setAttribute("role", "status");
    cockpit.insertBefore(stale, cockpit.querySelector(".cockpit-range"));
  }

  function insightsLiveRow(live, liveView, liveCopy) {
    const models = liveModelsOf(live);
    const row1 = insightEl("div", "cockpit-row-block cockpit-live-row");
    const tag1 = insightEl("div", `cockpit-row-tag tone-${liveView.tone}`);
    const dot1 = insightEl("i");
    dot1.style.background =
      LIVE_TONE_COLORS[liveView.tone] ?? "var(--ck-muted)";
    tag1.append(dot1, document.createTextNode(liveCopy.rowTag));
    const liveGrid = insightEl("div", "cockpit-row-live");

    // Card 1: Active Agents grouped by model logos
    const agentCard = insightEl("div", "pulse-stat hero-agents");
    const agentTop = insightEl("div", "pulse-stat-top");
    agentTop.append(
      insightEl("span", "pulse-stat-label", liveCopy.title),
      insightEl("span", `pulse-pill tone-${liveView.tone}`, liveCopy.badge),
    );
    const agentBody = insightEl("div", "agents-layout");
    const agentLeft = insightEl("div", "agents-summary");
    agentLeft.append(
      insightEl("strong", "pulse-stat-value", String(live.activeAgents)),
      insightEl("span", "pulse-stat-note", liveCopy.note),
    );
    const modelArea = insightEl("div", "model-area");
    if (liveCopy.modelsLabel) {
      modelArea.append(insightEl("span", "model-source", liveCopy.modelsLabel));
    }
    if (models.length > 0) {
      const modelGrid = insightEl("div", "model-pills");
      for (const item of models) {
        const chip = insightEl("span", "model-pill");
        const mdot = insightEl("span", "model-dot");
        const icon = insightEl("span", "model-icon");
        icon.innerHTML = MODEL_LOGOS[item.family] ?? MODEL_LOGOS.other;
        const label =
          item.family === "other" ? t("insights.modelOther") : item.label;
        chip.append(
          mdot,
          icon,
          insightEl("span", "model-name", label),
          insightEl("strong", "model-count", String(item.agents)),
        );
        modelGrid.append(chip);
      }
      modelArea.append(modelGrid);
    } else if (liveCopy.modelsLabel) {
      modelArea.append(
        insightEl(
          "span",
          "model-source-empty",
          t("insights.liveBoardModelsEmpty"),
        ),
      );
    }
    agentBody.append(agentLeft);
    if (modelArea.childNodes.length > 0) agentBody.append(modelArea);
    agentCard.append(agentTop, agentBody);
    liveGrid.append(agentCard);

    for (const item of [
      {
        cls: "sky",
        badge: "DOING",
        badgeCls: "sky",
        label: t("insights.liveDoing"),
        value: live.doing,
        note: t("insights.liveDoingNote"),
      },
      {
        cls: "violet",
        badge: "REVIEW",
        badgeCls: "violet",
        label: t("insights.liveReview"),
        value: live.review,
        note: t("insights.liveReviewNote"),
      },
      {
        cls: "",
        badge: null,
        badgeCls: "",
        label: t("insights.liveTodo"),
        value: live.todo,
        note: t("insights.liveTodoNote"),
      },
    ]) {
      const tile = insightEl("div", "pulse-stat");
      const top = insightEl("div", "pulse-stat-top");
      top.append(insightEl("span", "pulse-stat-label", item.label));
      if (item.badge) {
        top.append(
          insightEl("span", `pulse-pill ${item.badgeCls}`, item.badge),
        );
      }
      tile.append(
        top,
        insightEl("strong", `pulse-stat-value ${item.cls}`, String(item.value)),
        insightEl("span", "pulse-stat-note", item.note),
      );
      liveGrid.append(tile);
    }
    row1.append(tag1, liveGrid);
    return row1;
  }

  function insightsPulsePanel(data) {
    const pulse = data.last24h ?? {
      from: new Date(Date.now() - 86_400_000).toISOString(),
      to: new Date().toISOString(),
      done: 0,
      created: 0,
      net: 0,
      activeCards: 0,
      transitions: 0,
      transitionsList: [],
      previous: { done: 0, created: 0 },
      actors: { humans: 0, agents: 0 },
    };
    const live = insightsLiveModel(data);
    const liveView = insightsLiveView(data);
    const liveCopy = liveCockpitCopy(liveView, state.lang);

    const wrapper = insightEl("div", "cockpit-wrap");
    const cockpit = insightEl("section", "panel panel-pulse24h cockpit");
    cockpit.dataset.liveState = liveView.state;

    // Cockpit Header: live pulsing indicator + title + unified project selector
    const head = insightEl("div", "cockpit-head");
    const titleWrap = insightEl("div", "cockpit-title");
    titleWrap.append(
      insightEl("span", `cockpit-live-dot tone-${liveView.tone}`),
      insightEl("h2", "cockpit-heading", t("insights.pulseTitle")),
      insightEl("span", "cockpit-sub", t("insights.pulseLead")),
    );
    head.append(titleWrap, insightsLiveControls(data, liveView, liveCopy));
    cockpit.append(head);
    paintInsightsLiveNote(cockpit, liveView, liveCopy);
    cockpit.append(pulseRangeControls(pulse));
    cockpit.append(insightsLiveRow(live, liveView, liveCopy));

    // Row 2: Rolling 24h Stats
    const row2 = insightEl("div", "cockpit-row-block");
    const tag2 = insightEl("div", "cockpit-row-tag");
    const dot2 = insightEl("i");
    dot2.style.background = "var(--ck-sky)";
    tag2.append(dot2, document.createTextNode(t("insights.row24h")));
    const row24 = insightEl("div", "cockpit-row-24h");
    const delta = pulse.done - pulse.previous.done;
    const row24Cards = [
      {
        key: "done hero-done",
        valCls: "emerald",
        label: t("insights.pulseDone"),
        badge:
          pulse.previous.done === 0 && pulse.done > 0
            ? t("insights.pulseFresh")
            : `${signed(delta)} ${t("insights.pulsePrevious")}`,
        value: pulse.done,
        note: `${t("insights.pulseDone")} ${pulse.done} · ${t("insights.createdSeries")} ${pulse.created}`,
      },
      {
        key: "net",
        valCls: pulse.net > 0 ? "emerald" : "",
        label: t("insights.pulseNet"),
        badge: null,
        value: pulse.net > 0 ? `+${pulse.net}` : pulse.net,
        note:
          pulse.net > 0
            ? `${t("insights.pulseDone")} ${pulse.done} · ${t("insights.createdSeries")} ${pulse.created}`
            : pulse.net === 0
              ? t("insights.pulseBalanced")
              : t("insights.pulseExpanded", { n: Math.abs(pulse.net) }),
      },
      {
        key: "momentum",
        valCls: "",
        label: t("insights.pulseMomentum"),
        badge: null,
        value: pulse.activeCards,
        note: `${t("insights.pulseCards", { n: pulse.activeCards })} · ${t("insights.pulseTransitions", { n: pulse.transitions })}`,
      },
      {
        key: "actors",
        valCls: "",
        label: t("insights.pulseActors"),
        badge: null,
        value: pulse.actors.humans + pulse.actors.agents,
        note: t("insights.pulsePeople", pulse.actors),
      },
    ];
    for (const item of row24Cards) {
      const tile = insightEl("div", `pulse-stat ${item.key}`);
      const top = insightEl("div", "pulse-stat-top");
      top.append(insightEl("span", "pulse-stat-label", item.label));
      if (item.badge) {
        top.append(insightEl("span", "pulse-pill emerald", item.badge));
      }
      tile.append(
        top,
        insightEl(
          "strong",
          `pulse-stat-value ${item.valCls}`,
          String(item.value),
        ),
        insightEl("span", "pulse-stat-note", item.note),
      );
      row24.append(tile);
    }
    row2.append(tag2, row24);
    cockpit.append(row2);

    // Single-Axis State Transition Scatter Starfield
    cockpit.append(pulseScatterBox(pulse, data.runtimeSeries));
    wrapper.append(cockpit);
    return wrapper;
  }

  function pulseProjectSelect(projects) {
    const select = insightEl("select", "cockpit-select");
    select.setAttribute("aria-label", t("insights.filterAllProjects"));
    const options = [["", t("insights.filterAllProjects")]];
    for (const p of projects) {
      options.push([
        p.project === null ? "__none__" : p.project,
        p.project ?? t("insights.noProject"),
      ]);
    }
    const known = new Set(options.map(([value]) => value));
    if (!known.has(state.insights.pulseProject)) {
      state.insights.pulseProject = "";
    }
    for (const [value, label] of options) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.append(option);
    }
    select.value = state.insights.pulseProject;
    select.addEventListener("change", () => {
      state.insights.pulseProject = select.value;
      void loadInsights();
    });
    return select;
  }

  function pulseRangeControls(pulse) {
    const form = insightEl("form", "cockpit-range");
    const draft = state.insights.rangeDraft;
    const from = insightEl("input");
    from.id = "pulse-from";
    from.type = "datetime-local";
    from.step = "60";
    from.required = true;
    from.value =
      draft?.from ?? toLocalInputValue(state.insights.pulseFrom ?? pulse.from);
    from.setAttribute("aria-label", t("insights.rangeFrom"));
    const to = insightEl("input");
    to.id = "pulse-to";
    to.type = "datetime-local";
    to.step = "60";
    to.required = true;
    to.value =
      draft?.to ?? toLocalInputValue(state.insights.pulseTo ?? pulse.to);
    to.max = toLocalInputValue(new Date().toISOString());
    to.setAttribute("aria-label", t("insights.rangeTo"));
    const fromLabel = insightEl("label", null, t("insights.rangeFrom"));
    fromLabel.append(from);
    const toLabel = insightEl("label", null, t("insights.rangeTo"));
    toLabel.append(to);
    const apply = insightEl(
      "button",
      "cockpit-range-apply",
      t("insights.rangeApply"),
    );
    apply.type = "submit";
    const reset = insightEl(
      "button",
      "cockpit-range-reset",
      t("insights.rangeReset"),
    );
    reset.type = "button";
    reset.addEventListener("click", () => {
      state.insights.rangeDraft = null;
      state.insights.pulseFrom = null;
      state.insights.pulseTo = null;
      state.insights.pulseRangeError = null;
      void loadInsights();
    });
    const rememberDraft = () => {
      state.insights.rangeDraft = { from: from.value, to: to.value };
    };
    from.addEventListener("input", rememberDraft);
    to.addEventListener("input", rememberDraft);
    // A background refresh that was held back while typing is safe to paint
    // once focus leaves the range form.
    form.addEventListener("focusout", () => {
      window.setTimeout(() => {
        if (insightsRenderDeferred) renderInsightsIfIdle();
      }, 0);
    });
    form.append(fromLabel, toLabel, apply, reset);
    if (state.insights.pulseRangeError) {
      const error = insightEl(
        "span",
        "cockpit-range-error",
        state.insights.pulseRangeError,
      );
      error.setAttribute("role", "alert");
      form.append(error);
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const fromIso = new Date(from.value).toISOString();
      const toIso = new Date(to.value).toISOString();
      const error = validatePulseRange(fromIso, toIso);
      state.insights.pulseRangeError = error;
      if (error) {
        renderInsights();
        return;
      }
      state.insights.rangeDraft = null;
      state.insights.pulseFrom = fromIso;
      state.insights.pulseTo = toIso;
      void loadInsights();
    });
    return form;
  }

  function toLocalInputValue(iso) {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return "";
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 16);
  }

  function validatePulseRange(from, to) {
    const start = Date.parse(from);
    const end = Date.parse(to);
    if (!Number.isFinite(start) || !Number.isFinite(end))
      return t("insights.rangeInvalid");
    if (start >= end) return t("insights.rangeOrder");
    if (end > Date.now()) return t("insights.rangeFuture");
    if (end - start > 366 * 86_400_000) return t("insights.rangeTooLong");
    return null;
  }

  function pulseScatterBox(pulse, runtimeSeries) {
    const transitions = Array.isArray(pulse.transitionsList)
      ? pulse.transitionsList
      : [];
    const runtimeChart = runtimeSeriesChart(runtimeSeries);
    const runtimeSegs = runtimeChart.segments;
    const hasRuntime = runtimeChart.hasTelemetry;
    const runtimeNotice = runtimeSeriesNotice(runtimeSeries);
    const runtimeKey = "runtime";
    const counts = { claim: 0, review: 0, done: 0, move: 0 };
    for (const item of transitions) {
      const key = Object.prototype.hasOwnProperty.call(counts, item.action)
        ? item.action
        : "move";
      counts[key] += 1;
    }

    const box = insightEl("div", "scatter-box");
    const top = insightEl("div", "scatter-top");
    const legend = insightEl("div", "scatter-legend");
    legend.append(insightEl("span", "scatter-title", t("insights.pulseChart")));

    const svgWrap = insightEl("div", "scatter-svg-wrap");
    const tooltip = insightEl("div", "scatter-tooltip");
    tooltip.hidden = true;

    const syncVisibility = () => {
      for (const dot of svgWrap.querySelectorAll(".scatter-dot")) {
        const hidden = state.insights.hiddenActions.has(dot.dataset.action);
        dot.style.display = hidden ? "none" : "";
      }
      const runtimeVisible = !state.insights.hiddenActions.has(runtimeKey);
      for (const group of svgWrap.querySelectorAll(".scatter-runtime")) {
        group.style.display = runtimeVisible ? "" : "none";
      }
    };

    for (const spec of SCATTER_ACTIONS) {
      const btn = insightEl(
        "button",
        `scatter-pill${state.insights.hiddenActions.has(spec.key) ? " off" : ""}`,
      );
      btn.type = "button";
      btn.dataset.action = spec.key;
      btn.setAttribute(
        "aria-pressed",
        state.insights.hiddenActions.has(spec.key) ? "false" : "true",
      );
      const dot = insightEl("i");
      dot.style.background = spec.color;
      btn.append(
        dot,
        document.createTextNode(t(spec.labelKey)),
        insightEl("span", "scatter-pill-cnt", String(counts[spec.key])),
      );
      btn.addEventListener("click", () => {
        if (state.insights.hiddenActions.has(spec.key)) {
          state.insights.hiddenActions.delete(spec.key);
          btn.classList.remove("off");
          btn.setAttribute("aria-pressed", "true");
        } else {
          state.insights.hiddenActions.add(spec.key);
          btn.classList.add("off");
          btn.setAttribute("aria-pressed", "false");
        }
        tooltip.hidden = true;
        syncVisibility();
      });
      legend.append(btn);
    }
    if (hasRuntime) {
      const hiddenRuntime = state.insights.hiddenActions.has(runtimeKey);
      const btn = insightEl(
        "button",
        `scatter-pill scatter-runtime-pill${hiddenRuntime ? " off" : ""}`,
      );
      btn.type = "button";
      btn.dataset.action = runtimeKey;
      btn.title = t("insights.pulseRuntimeHint");
      btn.setAttribute("aria-pressed", hiddenRuntime ? "false" : "true");
      const swatch = insightEl("i", "scatter-runtime-swatch");
      swatch.style.background = "var(--ck-pink)";
      btn.append(swatch, document.createTextNode(t("insights.pulseRuntime")));
      btn.addEventListener("click", () => {
        if (state.insights.hiddenActions.has(runtimeKey)) {
          state.insights.hiddenActions.delete(runtimeKey);
          btn.classList.remove("off");
          btn.setAttribute("aria-pressed", "true");
        } else {
          state.insights.hiddenActions.add(runtimeKey);
          btn.classList.add("off");
          btn.setAttribute("aria-pressed", "false");
        }
        tooltip.hidden = true;
        syncVisibility();
      });
      legend.append(btn);
    }
    top.append(
      legend,
      insightEl("span", "scatter-hint", t("insights.pulseScatterHint")),
    );
    box.append(top);
    if (runtimeNotice !== null) {
      // No samples is a distinct state from a real sampled zero: say so rather
      // than silently dropping the running-agents key from the legend.
      box.append(insightEl("p", "scatter-runtime-empty", t(runtimeNotice)));
    }

    if (transitions.length === 0 && !hasRuntime) {
      box.append(
        insightEl("p", "scatter-empty", t("insights.pulseScatterEmpty")),
      );
      return box;
    }

    const ns = "http://www.w3.org/2000/svg";
    const W = 1220;
    const H = 236;
    const L = 24;
    const R = 34;
    const T = 20;
    const B = 36;
    const midY = (T + (H - B)) / 2;
    const minY = T + 12;
    const maxY = H - B - 12;
    const startMs = Date.parse(pulse.from);
    const endMs = Math.max(startMs + 1, Date.parse(pulse.to));
    const endShowsNow = pulseAxisEndShowsNow(pulse.to);
    const xOf = (ts) => {
      const ratio = Math.max(
        0,
        Math.min(1, (Date.parse(ts) - startMs) / (endMs - startMs)),
      );
      return L + ratio * (W - L - R);
    };

    // Beeswarm collision-free placement on a single time axis
    const placed = [];
    const MIN_DIST = 11.5;
    for (const item of transitions) {
      const cx = xOf(item.ts);
      const seed = ((item.id * 9301 + 49297) % 233280) / 233280;
      const sign = item.id % 2 === 0 ? 1 : -1;
      let bestY = midY + (seed - 0.5) * 24;
      const candidates = [bestY];
      for (let step = 1; step <= 24; step += 1) {
        const off = step * 5.2;
        candidates.push(midY + sign * off, midY - sign * off);
      }
      for (const cy of candidates) {
        if (cy < minY || cy > maxY) continue;
        let hit = false;
        for (let i = placed.length - 1; i >= 0; i -= 1) {
          const prev = placed[i];
          if (cx - prev.cx > MIN_DIST + 2) break;
          const dx = cx - prev.cx;
          const dy = cy - prev.cy;
          if (dx * dx + dy * dy < MIN_DIST * MIN_DIST) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          bestY = cy;
          break;
        }
      }
      placed.push({
        item,
        cx,
        cy: Math.max(minY, Math.min(maxY, bestY)),
      });
    }

    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("class", "pulse-svg");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", t("insights.pulseChart"));

    // Subtle baseline density wave
    const defs = document.createElementNS(ns, "defs");
    defs.innerHTML =
      '<linearGradient id="kp-dens" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" style="stop-color:var(--ck-sky)" stop-opacity="0.22"/><stop offset="100%" style="stop-color:var(--ck-sky)" stop-opacity="0.01"/></linearGradient>';
    svg.append(defs);

    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const fmtTime = new Intl.DateTimeFormat(
      state.lang === "zh" ? "zh-CN" : "en-GB",
      { timeZone, hour: "2-digit", minute: "2-digit", hour12: false },
    );
    const fmtFull = new Intl.DateTimeFormat(
      state.lang === "zh" ? "zh-CN" : "en-GB",
      {
        timeZone,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      },
    );

    [0, 0.25, 0.5, 0.75, 1].forEach((f, idx) => {
      const gx = L + f * (W - L - R);
      const line = document.createElementNS(ns, "line");
      line.setAttribute("x1", gx.toFixed(1));
      line.setAttribute("x2", gx.toFixed(1));
      line.setAttribute("y1", String(T));
      line.setAttribute("y2", String(H - B));
      line.setAttribute(
        "class",
        idx === 4 ? "scatter-now-line" : "scatter-grid",
      );
      svg.append(line);
      const label = document.createElementNS(ns, "text");
      label.setAttribute("x", gx.toFixed(1));
      label.setAttribute("y", String(H - 10));
      label.setAttribute(
        "text-anchor",
        idx === 0 ? "start" : idx === 4 ? "end" : "middle",
      );
      label.setAttribute("class", "scatter-tick");
      label.textContent =
        idx === 4
          ? endShowsNow
            ? t("insights.pulseNow")
            : fmtTime.format(new Date(endMs))
          : fmtTime.format(new Date(startMs + f * (endMs - startMs)));
      svg.append(label);
    });

    const centerLine = document.createElementNS(ns, "line");
    centerLine.setAttribute("x1", String(L));
    centerLine.setAttribute("x2", String(W - R));
    centerLine.setAttribute("y1", midY.toFixed(1));
    centerLine.setAttribute("y2", midY.toFixed(1));
    centerLine.setAttribute("class", "scatter-axis");
    svg.append(centerLine);

    const bins = 48;
    const binCounts = new Array(bins).fill(0);
    for (const p of placed) {
      const bi = Math.min(
        bins - 1,
        Math.max(0, Math.floor(((p.cx - L) / (W - L - R)) * bins)),
      );
      binCounts[bi] += 1;
    }
    const maxBin = Math.max(1, ...binCounts);
    const areaPts = binCounts.map((c, i) => {
      const bx = L + ((i + 0.5) / bins) * (W - L - R);
      const by = H - B - (c / maxBin) * 32;
      return `${bx.toFixed(1)},${by.toFixed(1)}`;
    });
    const wave = document.createElementNS(ns, "path");
    wave.setAttribute(
      "d",
      `M ${L},${H - B} L ${areaPts.join(" L ")} L ${W - R},${H - B} Z`,
    );
    wave.setAttribute("fill", "url(#kp-dens)");
    svg.append(wave);

    if (hasRuntime) {
      const peakRuntime = runtimeChart.peak ?? 0;
      const runtimeScaleMax = runtimeChart.scaleMax;
      const runtimeTop = T + 10;
      const runtimeBottom = H - B - 10;
      const runtimeY = (value) =>
        runtimeBottom -
        (value / runtimeScaleMax) * (runtimeBottom - runtimeTop);
      const runtimeGroup = document.createElementNS(ns, "g");
      runtimeGroup.setAttribute("class", "scatter-runtime");
      const runtimeTitle = document.createElementNS(ns, "title");
      runtimeTitle.textContent = `${t("insights.pulseRuntime")} · ${t(
        "insights.pulseRuntimePeak",
        { n: peakRuntime },
      )}`;
      runtimeGroup.append(runtimeTitle);
      for (const segment of runtimeSegs) {
        if (segment.length === 1) {
          const dot = document.createElementNS(ns, "circle");
          dot.setAttribute("cx", xOf(segment[0].ts).toFixed(1));
          dot.setAttribute("cy", runtimeY(segment[0].running).toFixed(1));
          dot.setAttribute("r", "2");
          dot.setAttribute("class", "scatter-runtime-dot");
          runtimeGroup.append(dot);
          continue;
        }
        const path = document.createElementNS(ns, "path");
        path.setAttribute(
          "d",
          segment
            .map(
              (point, index) =>
                `${index === 0 ? "M" : "L"} ${xOf(point.ts).toFixed(1)},${runtimeY(
                  point.running,
                ).toFixed(1)}`,
            )
            .join(" "),
        );
        path.setAttribute("class", "scatter-runtime-line");
        runtimeGroup.append(path);
      }
      for (const [value, y] of [
        [runtimeScaleMax, runtimeTop],
        [0, runtimeBottom],
      ]) {
        const tick = document.createElementNS(ns, "text");
        tick.setAttribute("x", String(W - R + 7));
        tick.setAttribute("y", (y + 3.5).toFixed(1));
        tick.setAttribute("text-anchor", "start");
        tick.setAttribute("class", "scatter-runtime-tick");
        tick.textContent = String(value);
        runtimeGroup.append(tick);
      }
      svg.append(runtimeGroup);
    }

    const colorByAction = Object.fromEntries(
      SCATTER_ACTIONS.map((a) => [a.key, a.color]),
    );

    const showTip = (p, targetEl) => {
      const { item } = p;
      tooltip.textContent = "";
      const tipTop = insightEl("div", "tip-top");
      tipTop.append(
        insightEl("span", "tip-id", `#${item.cardId}`),
        insightEl("span", "tip-proj", item.project ?? t("insights.noProject")),
      );
      const tipFlow = insightEl("div", "tip-flow");
      tipFlow.append(
        insightEl("span", "tip-state", item.from),
        insightEl("span", "tip-arrow", "→"),
        insightEl("span", `tip-state to-${item.to}`, item.to),
      );
      const tipFoot = insightEl("div", "tip-foot");
      const actorText = item.model
        ? `@${item.actor} · ${item.model.split("/").pop()}`
        : `@${item.actor}`;
      tipFoot.append(
        insightEl("span", null, actorText),
        insightEl("span", null, fmtFull.format(new Date(item.ts))),
      );
      tooltip.append(
        tipTop,
        insightEl("div", "tip-title", item.title),
        tipFlow,
        tipFoot,
      );
      tooltip.hidden = false;
      const wrapRect = svgWrap.getBoundingClientRect();
      const dotRect = targetEl.getBoundingClientRect();
      const tipW = tooltip.offsetWidth || 290;
      const tipH = tooltip.offsetHeight || 110;
      let leftPx = dotRect.left - wrapRect.left + 16;
      if (leftPx + tipW > wrapRect.width - 8) {
        leftPx = Math.max(8, dotRect.left - wrapRect.left - tipW - 16);
      }
      const topPx = Math.max(
        6,
        Math.min(
          wrapRect.height - tipH - 6,
          dotRect.top - wrapRect.top - tipH / 2,
        ),
      );
      tooltip.style.left = `${Math.round(leftPx)}px`;
      tooltip.style.top = `${Math.round(topPx)}px`;
    };

    for (const p of placed) {
      const color = colorByAction[p.item.action] ?? "var(--ck-amber)";
      const g = document.createElementNS(ns, "g");
      g.setAttribute("class", "scatter-dot");
      g.dataset.action = p.item.action;
      const halo = document.createElementNS(ns, "circle");
      halo.setAttribute("cx", p.cx.toFixed(1));
      halo.setAttribute("cy", p.cy.toFixed(1));
      halo.setAttribute("r", "8.2");
      halo.style.fill = color;
      halo.setAttribute("opacity", "0.14");
      const core = document.createElementNS(ns, "circle");
      core.setAttribute("cx", p.cx.toFixed(1));
      core.setAttribute("cy", p.cy.toFixed(1));
      core.setAttribute("r", "4.4");
      core.style.fill = color;
      core.setAttribute("class", "scatter-core");
      const nativeTitle = document.createElementNS(ns, "title");
      nativeTitle.textContent = `#${p.item.cardId} ${p.item.title} (${p.item.from} → ${p.item.to})`;
      core.append(nativeTitle);
      g.append(halo, core);
      g.addEventListener("mouseenter", () => showTip(p, core));
      g.addEventListener("mouseleave", () => {
        tooltip.hidden = true;
      });
      g.addEventListener("click", () => {
        // Use the same entry as every other card link so the card page knows
        // this open came from Insights and can return there.
        openCard(p.item.cardId);
      });
      svg.append(g);
    }

    svgWrap.append(svg, tooltip);
    syncVisibility();
    box.append(svgWrap);
    return box;
  }
  function signed(value) {
    return value > 0 ? `+${value}` : String(value);
  }

  function legendEl(entries) {
    const legend = insightEl("div", "chart-legend");
    for (const [label, color] of entries) {
      const item = insightEl("span", "legend-item");
      const swatch = insightEl("i", "legend-swatch");
      swatch.style.background = color;
      item.append(swatch, document.createTextNode(label));
      legend.append(item);
    }
    return legend;
  }

  function insightsThroughputPanel(data) {
    const panel = panelEl(
      t("insights.throughput"),
      t("insights.throughputLead"),
    );
    panel.classList.add("panel-throughput");
    panel.append(
      legendEl([
        [t("column.done"), "var(--col-done)"],
        [t("insights.createdSeries"), "var(--text-dim)"],
        [t("insights.average"), "var(--accent)"],
      ]),
      throughputChart(data),
    );
    return panel;
  }

  /* --- chart geometry, shared by both charts --- */

  const CHART_W = 760;
  const CHART_H = 250;
  const CHART_PAD = { left: 46, right: 16, top: 14, bottom: 30 };

  function chartInner() {
    return {
      width: CHART_W - CHART_PAD.left - CHART_PAD.right,
      height: CHART_H - CHART_PAD.top - CHART_PAD.bottom,
    };
  }

  function chartX(index, count, inner) {
    return count <= 1
      ? CHART_PAD.left + inner.width / 2
      : CHART_PAD.left + (index * inner.width) / (count - 1);
  }

  function chartY(value, max, inner) {
    return (
      CHART_PAD.top +
      inner.height -
      (max > 0 ? (value / max) * inner.height : 0)
    );
  }

  function axisLabel(value) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }

  /** Gridlines, y labels and the x ticks, in SVG markup. */
  function chartFrame(max, dates) {
    const inner = chartInner();
    const parts = [];
    for (const value of axisTicks(max)) {
      const y = chartY(value, max, inner);
      parts.push(
        `<line class="chart-grid" x1="${CHART_PAD.left}" y1="${y}" ` +
          `x2="${CHART_W - CHART_PAD.right}" y2="${y}"/>`,
        `<text class="chart-tick" x="${CHART_PAD.left - 8}" y="${y + 3.5}" ` +
          `text-anchor="end">${axisLabel(value)}</text>`,
      );
    }
    const ticks = tickIndices(dates.length);
    for (const index of ticks) {
      const x = chartX(index, dates.length, inner);
      const anchor =
        index === 0 ? "start" : index === dates.length - 1 ? "end" : "middle";
      parts.push(
        `<text class="chart-tick" x="${x}" y="${CHART_H - 8}" ` +
          `text-anchor="${anchor}">${shortDate(dates[index])}</text>`,
      );
    }
    return parts.join("");
  }

  /**
   * One transparent band per day, each with a native `<title>`.
   *
   * Hover feedback without a tooltip layer, a mousemove handler or a DOM node
   * per point: the browser already knows how to show a title.
   */
  function chartHotspots(dates, max, describe) {
    const inner = chartInner();
    const band =
      dates.length <= 1 ? inner.width : inner.width / (dates.length - 1);
    return dates
      .map((date, index) => {
        const x = chartX(index, dates.length, inner) - band / 2;
        return (
          `<rect x="${x}" y="${CHART_PAD.top}" width="${band}" ` +
          `height="${inner.height}" fill="transparent">` +
          `<title>${escapeHtml(describe(index))}</title></rect>`
        );
      })
      .join("");
  }

  function chartSvg(label, body) {
    const wrapper = insightEl("div", "chart");
    wrapper.innerHTML =
      `<svg class="chart-svg" viewBox="0 0 ${CHART_W} ${CHART_H}" ` +
      `role="img" aria-label="${escapeHtml(label)}">${body}</svg>`;
    return wrapper;
  }

  function throughputChart(data) {
    const dates = data.series.map((day) => day.date);
    const done = data.series.map((day) => day.done);
    const created = data.series.map((day) => day.created);
    const average = movingAverage(done, 7);
    const max = niceMax(Math.max(1, ...done, ...created, ...average));
    const inner = chartInner();
    const points = (values) =>
      polylinePath(
        values.map((value, index) => [
          chartX(index, dates.length, inner),
          chartY(value, max, inner),
        ]),
      );

    const dots =
      dates.length <= 31
        ? done
            .map(
              (value, index) =>
                `<circle class="chart-dot" cx="${chartX(index, dates.length, inner).toFixed(1)}" ` +
                `cy="${chartY(value, max, inner).toFixed(1)}" r="2.4"/>`,
            )
            .join("")
        : "";

    const hotspots = chartHotspots(
      dates,
      max,
      (index) =>
        `${dates[index]} · ${t("column.done")} ${done[index]} · ` +
        `${t("insights.createdSeries")} ${created[index]}`,
    );

    return chartSvg(
      t("insights.chartThroughput"),
      chartFrame(max, dates) +
        `<path class="chart-line created" d="${points(created)}"/>` +
        `<path class="chart-line average" d="${points(average)}"/>` +
        `<path class="chart-line done" d="${points(done)}"/>` +
        dots +
        hotspots,
    );
  }

  function insightsFlowPanel(data) {
    const panel = panelEl(t("insights.flow"), t("insights.flowLead"));
    panel.classList.add("panel-flow");
    panel.append(
      legendEl(
        COLUMNS.map((column) => [
          t(`column.${column.id}`),
          `var(--col-${column.id})`,
        ]),
      ),
      flowChart(data),
    );
    return panel;
  }

  function flowChart(data) {
    const dates = data.series.map((day) => day.date);
    const totals = stackedTotals(
      data.series.map((day) => day.states),
      CHART_STATES,
    );
    const inner = chartInner();
    const max = niceMax(Math.max(1, ...(totals[totals.length - 1] ?? [])));

    let bands = "";
    for (let band = 0; band < CHART_STATES.length; band += 1) {
      const upper = totals[band] ?? [];
      const lower = band === 0 ? upper.map(() => 0) : (totals[band - 1] ?? []);
      const top = upper.map((value, index) => [
        chartX(index, dates.length, inner),
        chartY(value, max, inner),
      ]);
      const bottom = [...lower]
        .reverse()
        .map((value, offset) => [
          chartX(dates.length - 1 - offset, dates.length, inner),
          chartY(value, max, inner),
        ]);
      bands +=
        `<path class="chart-band" style="fill: var(--col-${CHART_STATES[band]})" ` +
        `d="${polylinePath([...top, ...bottom])} Z"/>`;
    }

    const hotspots = chartHotspots(dates, max, (index) => {
      const states = data.series[index]?.states ?? {};
      return (
        `${dates[index]} · ` +
        CHART_STATES.map(
          (state) => `${t(`column.${state}`)} ${states[state] ?? 0}`,
        ).join(" · ")
      );
    });

    return chartSvg(
      t("insights.chartFlow"),
      chartFrame(max, dates) + bands + hotspots,
    );
  }

  function insightsProjectsPanel(data) {
    const panel = panelEl(t("insights.projects"), t("insights.projectsLead"));
    panel.classList.add("panel-projects");
    panel.append(
      legendEl(
        COLUMNS.map((column) => [
          t(`column.${column.id}`),
          `var(--col-${column.id})`,
        ]),
      ),
    );

    const list = insightEl("div", "project-list");
    const totals = data.projects.map((project) =>
      CHART_STATES.reduce((sum, state) => sum + (project[state] ?? 0), 0),
    );
    const widest = Math.max(1, ...totals);

    data.projects.forEach((project, index) => {
      const total = totals[index] ?? 0;
      const row = document.createElement(project.project ? "a" : "div");
      row.className = "project-row";
      if (project.project) {
        row.href = `#/board?project=${encodeURIComponent(project.project)}`;
        row.title = t("insights.openProject", { project: project.project });
      }
      const name = insightEl(
        "span",
        "project-name",
        project.project ?? t("insights.noProject"),
      );
      const track = insightEl("span", "project-bar");
      track.style.width = `${Math.max(2, (total / widest) * 100)}%`;
      for (const state of CHART_STATES) {
        const count = project[state] ?? 0;
        if (count === 0) continue;
        const segment = insightEl("i", "project-seg");
        segment.style.background = `var(--col-${state})`;
        segment.style.flexGrow = String(count);
        segment.title = `${t(`column.${state}`)}: ${count}`;
        track.append(segment);
      }
      const count = insightEl("span", "project-total", String(total));
      row.append(name, track, count);
      list.append(row);
    });

    panel.append(list);
    return panel;
  }

  function insightsHealthPanel(data) {
    const panel = panelEl(t("insights.health"), t("insights.healthLead"));
    panel.classList.add("panel-bottlenecks");

    const cycle = data.cycle
      ? t("insights.cycle", {
          n: data.cycle.completed,
          median: data.cycle.medianDays,
          p85: data.cycle.p85Days,
        })
      : t("insights.cycleNone");
    const stale = data.aging.stale.doing + data.aging.stale.review;
    panel.append(
      insightEl("p", "insight-summary", cycle),
      insightEl(
        "p",
        "insight-counts",
        t("insights.stuckCounts", {
          doing: data.aging.counts.doing,
          review: data.aging.counts.review,
          stale,
        }),
      ),
    );
    if (data.aging.blocked > 0) {
      panel.append(
        insightEl(
          "p",
          "insight-blocked",
          t("insights.blocked", { n: data.aging.blocked }),
        ),
      );
    }
    return panel;
  }

  /** The sentinel a project filter uses for cards with no project. */
  const NO_PROJECT = "__none";

  /**
   * The stuck ranking: the cards that have been in `doing` / `review` longest.
   *
   * The order and the thresholds come from the server (`aging.cards` is already
   * sorted and filtered), so the page never re-sorts its own slice — the CLI
   * and any future report see the same ranking. The project control only
   * narrows that list; it does not change what counts as stuck.
   */
  function insightsStuckPanel(data) {
    const panel = insightEl("section", "panel panel-stuck");
    const head = insightEl("div", "panel-head");
    const copy = insightEl("div", "panel-head-copy");
    copy.append(
      insightEl("h2", "panel-title", t("insights.stuck")),
      insightEl(
        "p",
        "panel-lead",
        t("insights.stuckLead", data.aging.thresholds),
      ),
    );
    head.append(copy, stuckProjectFilter(data));
    panel.append(head);

    if (data.aging.counts.doing + data.aging.counts.review === 0) {
      panel.append(
        insightEl("p", "stuck-empty", t("insights.stuckEmptyState")),
      );
      return panel;
    }

    const filter = state.insights.project;
    const rows = filter
      ? data.aging.cards.filter(
          (card) => (card.project ?? NO_PROJECT) === filter,
        )
      : data.aging.cards;
    if (rows.length === 0) {
      const label =
        filter === NO_PROJECT
          ? t("insights.noProject")
          : filter || t("insights.filterAllProjects");
      panel.append(
        insightEl(
          "p",
          "stuck-empty",
          filter
            ? t("insights.stuckEmptyProject", { project: label })
            : t("insights.stuckEmptyThreshold"),
        ),
      );
      return panel;
    }

    panel.append(stuckTable(rows));
    return panel;
  }

  function stuckProjectFilter(data) {
    const select = document.createElement("select");
    select.className = "stuck-filter";
    select.setAttribute("aria-label", t("insights.filterAllProjects"));

    const options = [["", t("insights.filterAllProjects")]];
    for (const project of data.projects) {
      options.push([
        project.project ?? NO_PROJECT,
        project.project ?? t("insights.noProject"),
      ]);
    }
    const known = new Set(options.map(([value]) => value));
    // A filter for a project that no longer exists would show an empty list
    // with no way to tell why.
    if (!known.has(state.insights.project)) state.insights.project = "";

    for (const [value, label] of options) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.append(option);
    }
    select.value = state.insights.project;
    select.addEventListener("change", () => {
      state.insights.project = select.value;
      renderInsights();
    });
    return select;
  }

  function stuckTable(cards) {
    const table = insightEl("div", "stuck-table");
    const head = insightEl("div", "stuck-head");
    head.setAttribute("aria-hidden", "true");
    for (const key of [
      "insights.colCard",
      "insights.colState",
      "insights.colDays",
      "insights.colProject",
      "insights.colOwner",
      "insights.colSince",
    ]) {
      head.append(insightEl("span", null, t(key)));
    }

    const list = insightEl("div", "stuck-list");
    for (const card of cards) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "stuck-row";
      row.setAttribute("aria-label", t("insights.openCard", { id: card.id }));
      row.addEventListener("click", () => void openCard(card.id));

      const title = insightEl("span", "stuck-card");
      title.append(
        insightEl("span", "stuck-id", `#${card.id}`),
        document.createTextNode(card.title),
      );

      const stateCell = insightEl("span", "stuck-state");
      stateCell.style.setProperty("--state-color", `var(--col-${card.state})`);
      stateCell.append(
        insightEl("i", "stuck-dot"),
        document.createTextNode(t(`column.${card.state}`)),
      );

      row.append(
        title,
        stateCell,
        insightEl(
          "span",
          "stuck-days",
          t("insights.ageDays", { n: card.days }),
        ),
        insightEl("span", "stuck-project", cardScope(card) ?? "—"),
        insightEl(
          "span",
          "stuck-owner",
          card.assignee ? `@${card.assignee}` : "—",
        ),
        insightEl("span", "stuck-since", shortDate(card.sinceDate)),
      );
      list.append(row);
    }
    table.append(head, list);
    return table;
  }

  /* -------------------------------- docs ------------------------------ */

  async function renderDocs() {
    const hero = document.createElement("header");
    hero.className = "docs-hero";

    const title = document.createElement("h1");
    title.textContent = "KanbanPlus";

    const tagline = document.createElement("p");
    tagline.className = "docs-tagline";
    tagline.textContent =
      "A kanban for agents and the operator who steers them.";

    const cta = document.createElement("a");
    cta.className = "docs-cta";
    cta.href = "#/board";
    cta.textContent = "Open the board →";

    const status = document.createElement("p");
    status.className = "docs-status";
    status.textContent = "loading board…";

    hero.append(title, tagline, cta, status);

    const layout = document.createElement("div");
    layout.className = "docs-layout";

    const toc = document.createElement("nav");
    toc.className = "docs-toc";
    toc.setAttribute("aria-label", "documentation sections");
    for (const section of DOCS[state.lang] ?? DOCS.en) {
      const link = document.createElement("a");
      link.href = `#/docs/${section.id}`;
      link.textContent = section.title;
      link.dataset.section = section.id;
      toc.append(link);
    }

    const article = document.createElement("article");
    article.className = "docs-body";
    for (const section of DOCS[state.lang] ?? DOCS.en) {
      article.append(renderDocsSection(section));
    }

    layout.append(toc, article);
    els.docs.textContent = "";
    els.docs.append(hero, layout);

    // arriving at a specific section scrolls to it; otherwise start at the top
    const target = currentSection();
    if (target) {
      requestAnimationFrame(() => scrollToSection(target));
    } else {
      els.docs.scrollTop = 0;
    }
    watchDocsScroll();

    // live counts in the hero, straight from the API
    void api("/api/me")
      .then((info) => {
        const counts = info.counts ?? {};
        status.textContent =
          `${counts.todo ?? 0} todo · ${counts.doing ?? 0} doing · ` +
          `${counts.review ?? 0} review · ${counts.done ?? 0} done — ` +
          `acting as ${info.actor?.name ?? state.actor.name}`;
      })
      .catch(() => {
        status.textContent = "board unavailable";
      });
  }

  function renderDocsSection(section) {
    const wrapper = document.createElement("section");
    wrapper.className = "docs-section";
    wrapper.id = `docs-${section.id}`;

    const heading = document.createElement("h2");
    heading.textContent = section.title;

    const lead = document.createElement("p");
    lead.className = "docs-lead";
    lead.textContent = section.lead;

    wrapper.append(heading, lead);
    for (const block of section.blocks) {
      wrapper.append(renderDocsBlock(block));
    }
    return wrapper;
  }

  function renderDocsBlock(block) {
    switch (block.t) {
      case "h": {
        const element = document.createElement("h3");
        element.textContent = block.text;
        return element;
      }
      case "p": {
        const element = document.createElement("p");
        element.append(inlineFragment(block.text));
        return element;
      }
      case "code": {
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = block.text;
        pre.append(code);
        return pre;
      }
      case "ul": {
        const list = document.createElement("ul");
        list.className = "docs-list";
        for (const [term, description] of block.items) {
          const item = document.createElement("li");
          const strong = document.createElement("strong");
          strong.textContent = term;
          const span = document.createElement("span");
          span.append(document.createTextNode(" — "));
          span.append(inlineFragment(description));
          item.append(strong, span);
          list.append(item);
        }
        return list;
      }
      case "table": {
        const table = document.createElement("table");
        table.className = "docs-table";
        const head = document.createElement("thead");
        const headRow = document.createElement("tr");
        for (const cell of block.head) {
          const th = document.createElement("th");
          th.textContent = cell;
          headRow.append(th);
        }
        head.append(headRow);
        const body = document.createElement("tbody");
        for (const row of block.rows) {
          const tr = document.createElement("tr");
          for (const [index, cell] of row.entries()) {
            const td = document.createElement("td");
            td.textContent = cell;
            if (index === 0) td.className = "docs-term";
            tr.append(td);
          }
          body.append(tr);
        }
        table.append(head, body);
        return table;
      }
      default:
        return document.createComment("unknown block");
    }
  }

  /**
   * The docs' one piece of inline markup: backticks become `<code>`.
   *
   * Everything else in a paragraph is literal — these are hand-written blocks,
   * not markdown — and that is deliberate: a docs page that half-parses
   * markdown is worse than one with a single, predictable convention. An
   * unbalanced backtick falls back to the plain text rather than swallowing the
   * rest of the paragraph.
   */
  function inlineFragment(text) {
    const value = String(text ?? "");
    const parts = value.split("`");
    if (parts.length % 2 === 0) return document.createTextNode(value);
    const fragment = document.createDocumentFragment();
    parts.forEach((part, index) => {
      if (part === "") return;
      if (index % 2 === 1) {
        const code = document.createElement("code");
        code.textContent = part;
        fragment.append(code);
        return;
      }
      fragment.append(document.createTextNode(part));
    });
    return fragment;
  }

  /* ------------------------------- toasts ---------------------------- */

  function toast(message, kind = "info") {
    const element = document.createElement("div");
    element.className = `toast ${kind}`;
    element.textContent = message;
    els.toasts.append(element);
    window.setTimeout(() => element.remove(), 5000);
  }

  /* ------------------------------- events ------------------------------ */

  /** Page sizes the audit view offers. Paging is by event-id cursor. */
  const EVENT_PAGE_SIZES = [25, 50, 100, 200];
  /**
   * A row's design height, for `auto`.
   *
   * A constant rather than a measurement on purpose: measuring a rendered row
   * makes `auto` chase its own tail — a page whose rows wrapped measures
   * taller, so the next page is smaller, so those rows may not wrap. A row only
   * wraps on a narrow window, and there the list scrolling a little is the
   * honest outcome. Kept in step with `.event-row` in style.css.
   */
  const EVENT_ROW_HEIGHT = 42;
  /**
   * Room below the last row: the bottom pager with its margins, the page's own
   * bottom padding (see `.events` in style.css), and a little air. Reserving the
   * whole stack is what makes an auto-sized page one screen with nothing to
   * scroll — pager included.
   */
  const EVENT_PAGE_BOTTOM_GAP = 126;
  let eventsListEl = null;
  /** Every per-page select on screen — one per pager — kept in step. */
  let eventsSizeSelects = [];
  /** Every pager on screen (top and bottom), kept in step by `updateEventPager`. */
  let eventsPagers = [];
  /** Debounce for `auto` following a window resize. */
  let eventsFitTimer = null;

  /** Build the Events page shell (once) and load its first page. */
  async function renderEvents() {
    // Titles and the project list come from the board, which the docs route
    // never loads.
    if (state.projects.length === 0) await refresh();
    els.events.textContent = "";

    const header = document.createElement("div");
    header.className = "events-header";
    const title = document.createElement("h1");
    title.textContent = t("events.title");
    const controls = document.createElement("div");
    controls.className = "events-controls";
    header.append(title, controls);

    eventsListEl = document.createElement("ul");
    eventsListEl.className = "event-list";

    // The head is a sibling of the list, not a row inside it: `renderEventList`
    // clears the list wholesale, and the fit measurement wants the chrome above
    // the rows counted where it actually sits.
    const panel = document.createElement("div");
    panel.className = "event-panel";
    panel.append(eventHead(), eventsListEl);

    // A pager above and below the list: landing puts one in reach, and finishing
    // a page puts the next step in reach without scrolling all the way back. The
    // per-page control rides with them — that is the paging it governs.
    eventsPagers = [];
    eventsSizeSelects = [];
    els.events.append(header, buildPager(), panel, buildPager());

    controls.append(projectSelect(), queryInput(), refreshButton());
    // Same task as the markup above, so the `auto` label never paints a guess.
    syncPageSizeSelects();
    await loadEvents();
  }

  /** The column labels — what makes the list read as a table. */
  function eventHead() {
    const head = document.createElement("div");
    head.className = "event-head";
    // The rows speak for themselves; the labels are for the eye, not the reader.
    head.setAttribute("aria-hidden", "true");
    for (const key of [
      "events.colTime",
      "events.colProject",
      "events.colCard",
      "events.colEvent",
      "events.colActor",
      "events.colSource",
    ]) {
      const cell = document.createElement("span");
      cell.textContent = t(key);
      head.append(cell);
    }
    return head;
  }

  /**
   * How many rows fit between the top of the list and the bottom of the window.
   *
   * Measured from the live layout rather than assumed: the chrome above the list
   * (topbar, heading, controls, pager, head row) is what `auto` is about, and it
   * is the browser that knows how tall it came out. Adding the page's scroll
   * offset keeps the answer the same whether or not the reader has scrolled.
   */
  function autoPageSize() {
    if (!eventsListEl) return EVENT_PAGE_SIZES[0];
    const top = eventsListEl.getBoundingClientRect().top + els.events.scrollTop;
    return fitPageSize(
      window.innerHeight - top - EVENT_PAGE_BOTTOM_GAP,
      EVENT_ROW_HEIGHT,
    );
  }

  /** The limit this load asks for: `auto` resolves now, a number is already one. */
  function effectivePageSize() {
    return state.events.pageSize === "auto"
      ? autoPageSize()
      : Number(state.events.pageSize);
  }

  /**
   * `auto` follows the window; a fixed choice does not.
   *
   * Debounced, and it refetches only when the count actually moved: a resize
   * drag fires hundreds of events, and each one would be a page-0 reload.
   */
  function scheduleEventFit() {
    if (state.events.pageSize !== "auto") return;
    clearTimeout(eventsFitTimer);
    eventsFitTimer = setTimeout(() => {
      if (autoPageSize() === state.events.resolvedSize) {
        syncPageSizeSelects();
        return;
      }
      resetEventPaging();
      void loadEvents();
    }, 200);
  }

  /**
   * One pager bar — Newer · position · Older, with the row budget beside them.
   *
   * Built twice (above and below the list), so the size control exists twice
   * too; `syncPageSizeSelects` is what keeps the copies in step.
   */
  function buildPager() {
    const pager = document.createElement("div");
    pager.className = "event-pager";

    const nav = document.createElement("div");
    nav.className = "event-pager-nav";
    const newer = document.createElement("button");
    newer.type = "button";
    newer.className = "secondary";
    newer.textContent = `‹ ${t("events.newer")}`;
    newer.addEventListener("click", newerPage);
    const position = document.createElement("span");
    position.className = "event-position";
    const older = document.createElement("button");
    older.type = "button";
    older.className = "secondary";
    older.textContent = `${t("events.older")} ›`;
    older.addEventListener("click", olderPage);
    nav.append(newer, position, older);

    pager.append(nav, pageSizeSelect());
    eventsPagers.push({ newer, older, position });
    return pager;
  }

  /** The project filter: "all projects", then every slug in use. */
  function projectSelect() {
    const select = document.createElement("select");
    select.className = "events-project";
    select.setAttribute("aria-label", t("events.project"));
    const any = document.createElement("option");
    any.value = "";
    any.textContent = t("events.anyProject");
    select.append(any);
    for (const slug of state.projects) {
      const option = document.createElement("option");
      option.value = slug;
      option.textContent = slug;
      select.append(option);
    }
    select.value = state.events.project;
    select.addEventListener("change", () => {
      state.events.project = select.value;
      resetEventPaging();
      void loadEvents();
    });
    return select;
  }

  function queryInput() {
    const input = document.createElement("input");
    input.type = "search";
    input.placeholder = t("events.filterPlaceholder");
    input.value = state.events.query;
    // Free text is a find *within* the page: the server filters by project, the
    // browser narrows what it already holds. No refetch, so typing stays cheap.
    input.addEventListener("input", () => {
      state.events.query = input.value;
      renderEventList();
    });
    return input;
  }

  function pageSizeSelect() {
    const select = document.createElement("select");
    select.className = "events-size";
    select.setAttribute("aria-label", t("events.perPage"));
    // Fixed sizes first: 25 is the default, and a reader who wants a screenful
    // instead picks `auto`, which names the count it resolved to.
    for (const size of EVENT_PAGE_SIZES) {
      const option = document.createElement("option");
      option.value = String(size);
      option.textContent = t("events.perPageOption", { n: size });
      select.append(option);
    }
    const auto = document.createElement("option");
    auto.value = "auto";
    auto.textContent = t("events.perPageAuto", { n: autoPageSize() });
    select.append(auto);
    select.value = String(state.events.pageSize);
    eventsSizeSelects.push(select);
    select.addEventListener("change", () => {
      state.events.pageSize =
        select.value === "auto" ? "auto" : Number(select.value);
      syncPageSizeSelects();
      resetEventPaging();
      void loadEvents();
    });
    return select;
  }

  /**
   * Keep every per-page select in step — same value, and an `auto` option that
   * names the count it resolved to. Choosing a size on one pager must visibly
   * choose it on the other, or the two bars disagree about the page you are on.
   */
  function syncPageSizeSelects() {
    for (const select of eventsSizeSelects) {
      select.value = String(state.events.pageSize);
      const auto = select.querySelector('option[value="auto"]');
      if (auto)
        auto.textContent = t("events.perPageAuto", { n: autoPageSize() });
    }
  }

  /**
   * Refresh, as an icon: the header already carries a dropdown and a search box,
   * and a re-read is a glyph everyone recognises. The name is not lost — it
   * lives in `aria-label`/`title`, so this is still a button, not a mystery.
   */
  function refreshButton() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary icon-only";
    button.setAttribute("aria-label", t("events.refresh"));
    button.title = t("events.refresh");
    button.innerHTML = REFRESH_ICON;
    button.addEventListener("click", () => void loadEvents());
    return button;
  }

  /** Fetch the page `state.events.page` names and repaint. */
  async function loadEvents() {
    if (state.events.loading) return;
    state.events.loading = true;
    const before = state.events.cursors[state.events.page] ?? null;
    const limit = effectivePageSize();
    state.events.resolvedSize = limit;
    try {
      const params = new URLSearchParams({ limit: String(limit) });
      if (before !== null) params.set("before", String(before));
      if (state.events.project) params.set("project", state.events.project);
      const payload = await api(`/api/log?${params}`);
      state.events.items = payload.events ?? [];
      state.events.hasMore = Boolean(payload.hasMore);
      state.events.total =
        typeof payload.total === "number" ? payload.total : null;
      state.events.newestId = state.events.items[0]?.id ?? 0;
      renderEventList();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      state.events.loading = false;
      updateEventPager();
    }
  }

  function resetEventPaging() {
    state.events.page = 0;
    state.events.cursors = [null];
  }

  /** Step one page older: the cursor is the oldest id on the current page. */
  function olderPage() {
    if (!state.events.hasMore || state.events.loading) return;
    const oldest = state.events.items.at(-1)?.id;
    if (oldest === undefined) return;
    state.events.page += 1;
    state.events.cursors[state.events.page] = oldest;
    void loadEvents();
  }

  function newerPage() {
    if (state.events.page === 0 || state.events.loading) return;
    state.events.page -= 1;
    void loadEvents();
  }

  /** Whether a live event would pass the active project filter. */
  function eventInProject(event) {
    if (!state.events.project) return true;
    return eventProject(event) === state.events.project;
  }

  /**
   * An event's project: the one the server attributed, or the card's own when
   * the row arrived over SSE (where there is no attribution to read).
   */
  function eventProject(event) {
    if (typeof event.project === "string") return event.project;
    return (
      state.cards.find((card) => card.id === event.cardId)?.project ?? null
    );
  }

  function updateEventPager() {
    const n = state.events.page + 1;
    const count = state.events.items.length;
    // "of 25" when the page *is* the whole log reads like a bug, so a server
    // that does not report a total gets the count on its own.
    const label =
      state.events.total === null
        ? t("events.pageNoTotal", { n, count })
        : t("events.page", { n, count, total: state.events.total });
    for (const { newer, older, position } of eventsPagers) {
      newer.disabled = state.events.loading || state.events.page === 0;
      older.disabled = state.events.loading || !state.events.hasMore;
      position.textContent = label;
    }
    syncPageSizeSelects();
  }

  function renderEventList() {
    if (!eventsListEl) return;
    const byId = new Map(state.cards.map((card) => [card.id, card]));
    const query = state.events.query.trim().toLowerCase();
    const shown = state.events.items.filter((event) =>
      matchesEvent(event, query, byId),
    );
    eventsListEl.textContent = "";
    for (const event of shown) eventsListEl.append(eventRow(event, byId));
    if (shown.length === 0) {
      const empty = document.createElement("li");
      empty.className = "event-empty";
      empty.textContent = t("events.empty");
      eventsListEl.append(empty);
    }
    updateEventPager();
  }

  /** One audit row: when, who, through what, what happened, which card. */
  /**
   * One audit row, in the order the head reads: when, which project, which
   * card, what happened, who, through which door. The project is not on the
   * event — it lives on the card, so a card that has since been deleted reads
   * as a dash rather than as belonging to nothing.
   */
  function eventRow(event, byId) {
    const row = document.createElement("li");
    row.className = "event-row";
    row.dataset.type = event.type;

    const card = byId.get(event.cardId);

    const time = document.createElement("time");
    time.className = "event-time";
    time.dateTime = event.ts;
    time.textContent = formatTimestamp(event.ts);

    const project = document.createElement("span");
    project.className = "event-project";
    project.textContent = eventProject(event) ?? "—";
    project.title = project.textContent;

    const ref = document.createElement("button");
    ref.type = "button";
    ref.className = "event-card";
    ref.textContent = `#${event.cardId}${card?.title ? ` ${card.title}` : ""}`;
    ref.addEventListener("click", () => void openCard(event.cardId));

    const desc = document.createElement("span");
    desc.className = "event-desc";
    desc.textContent = describeEvent(event);

    const actor = document.createElement("span");
    actor.className = `event-actor ${event.actor.type}`;
    actor.textContent = `${event.actor.type}/${event.actor.name}`;

    const source = document.createElement("span");
    source.className = "event-source";
    source.textContent = event.source;

    row.append(time, project, ref, desc, actor, source);
    return row;
  }

  /** `YYYY-MM-DD HH:mm:ss` in the reader's timezone. */
  function formatTimestamp(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const pad = (value) => String(value).padStart(2, "0");
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
      ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    );
  }

  /* ------------------------------- wiring ---------------------------- */

  els.selectCards.addEventListener("click", () =>
    setSelectionMode(!state.selectionMode),
  );
  els.newCard.addEventListener("click", () => void openModal());
  for (const button of document.querySelectorAll(".lang-option")) {
    button.addEventListener("click", () => setLanguage(button.dataset.lang));
  }
  els.themeToggle?.addEventListener("click", () =>
    setThemeMode(nextThemeMode(state.themeMode)),
  );
  if (typeof prefersDark.addEventListener === "function") {
    prefersDark.addEventListener("change", () => applyTheme());
  }
  window.addEventListener("storage", (event) => {
    if (event.key !== THEME_KEY) return;
    state.themeMode = normaliseThemeMode(event.newValue);
    applyTheme();
  });
  els.modalBackdrop.addEventListener("click", closeModal);
  els.docBackdrop.addEventListener("click", closeDoc);
  // Auto-sized audit pages follow the window; a fixed choice ignores it.
  window.addEventListener("resize", scheduleEventFit);
  els.filterQ.addEventListener("input", () => {
    state.filter.q = els.filterQ.value;
    syncBoardHash();
    renderBoard();
  });
  els.filterAssignee.addEventListener("change", () => {
    state.filter.assignee = els.filterAssignee.value;
    syncBoardHash();
    renderBoard();
  });
  els.filterProject.addEventListener("change", () => {
    state.filter.project = els.filterProject.value;
    // A direction belongs to one repository; carrying it across a project
    // change would leave a filter that can never match.
    state.filter.subproject = "";
    renderFilterOptions();
    syncBoardHash();
    renderBoard();
    // The project filter narrows the read on the server, not just the DOM.
    scheduleRefresh();
  });
  els.filterSubproject.addEventListener("change", () => {
    state.filter.subproject = els.filterSubproject.value;
    syncBoardHash();
    renderBoard();
    scheduleRefresh();
  });
  els.filterReviewer.addEventListener("change", () => {
    state.filter.reviewer = els.filterReviewer.value;
    syncBoardHash();
    renderBoard();
  });

  // Board links keep the reader's filters. A bare `#/board` would silently
  // reset the slice they are looking at when they jump back from a card.
  for (const link of document.querySelectorAll(
    '.brand, .nav-link[data-route="board"]',
  )) {
    link.addEventListener("click", (event) => {
      const target = boardFilterHash(state.filter);
      if (target === "#/board") return;
      event.preventDefault();
      if (window.location.hash !== target) window.location.hash = target;
    });
  }

  // A card's page is framed by empty space. A click there is a way out only
  // when a primary-button press starts and ends on that background: right
  // clicks, cancelled presses, a lost window focus, a press dragged into the
  // card, and text selected inside the card and released outside never
  // dismiss it. Links, buttons and other overlays keep their own behaviour.
  function isCardBackdrop(target, event) {
    return (
      state.route === "card" &&
      els.docViewer.hidden &&
      target instanceof Element &&
      !els.cardPage.contains(target) &&
      !target.closest(
        "a, button, input, select, textarea, label, [role='button'], #toasts, #modal, #doc-viewer",
      ) &&
      // A press on the viewport's scrollbar is not a click on the page.
      !(
        window.innerWidth > document.documentElement.clientWidth &&
        event.clientX >= document.documentElement.clientWidth
      )
    );
  }
  let backdropPointerId = null;
  let backdropPressReady = false;
  document.addEventListener("pointerdown", (event) => {
    backdropPressReady = false;
    backdropPointerId =
      event.button === 0 &&
      event.isPrimary !== false &&
      isCardBackdrop(event.target, event)
        ? event.pointerId
        : null;
  });
  // Releasing over the card is not a backdrop click, even if the browser
  // dispatches the following click on the press/release common ancestor. The
  // reverse drag never armed the press, because it started inside the card.
  document.addEventListener("pointerup", (event) => {
    if (backdropPointerId === null || event.pointerId !== backdropPointerId) {
      return;
    }
    if (event.button === 0 && isCardBackdrop(event.target, event)) {
      backdropPressReady = true;
      return;
    }
    backdropPointerId = null;
    backdropPressReady = false;
  });
  document.addEventListener("pointercancel", () => {
    backdropPointerId = null;
    backdropPressReady = false;
  });
  window.addEventListener("blur", () => {
    backdropPointerId = null;
    backdropPressReady = false;
  });
  document.addEventListener("click", (event) => {
    if (!backdropPressReady) return;
    const pressedPointerId = backdropPointerId;
    backdropPointerId = null;
    backdropPressReady = false;
    // Only the pointer that pressed and released on the background may close
    // the card. Some engines deliver click as a plain MouseEvent without a
    // pointerId; there the completed press is the evidence.
    if (
      typeof event.pointerId === "number" &&
      event.pointerId !== pressedPointerId
    ) {
      return;
    }
    if (event.button !== 0 || !isCardBackdrop(event.target, event)) return;
    closeCardPage();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    // The document viewer sits on top of the card page, so Escape peels one
    // layer at a time: closing both at once loses the card the reader came from.
    if (!els.docViewer.hidden) {
      closeDoc();
      return;
    }
    if (state.route === "card") {
      closeCardPage();
      return;
    }
    // A modal is a topmost layer; Escape closes it before backing out of the
    // selection mode behind it.
    if (!els.modal.hidden) {
      closeModal();
      return;
    }
    if (state.route === "board" && state.selectionMode) {
      setSelectionMode(false);
      return;
    }
    closeModal();
  });

  // A boot failure must never leave a blank screen — show it.
  window.addEventListener("error", (event) => {
    toast(`ui error: ${event.message}`, "error");
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason =
      event.reason instanceof Error
        ? event.reason.message
        : String(event.reason);
    toast(`ui error: ${reason}`, "error");
  });

  void loadActor();
  applyLanguage();
  applyRoute();
  connectLive();
}

/* ----------------------------- dom helpers ---------------------------- */

function field(label, ...controls) {
  const wrapper = document.createElement("div");
  wrapper.className = "field";
  const labelEl = document.createElement("label");
  labelEl.textContent = label;
  wrapper.append(labelEl, ...controls);
  return wrapper;
}

/** A dropdown. Used where the value is a closed set, like priority. */
function selectInput(value, options, onChange) {
  const select = document.createElement("select");
  for (const option of options) {
    const element = document.createElement("option");
    element.value = option.value;
    element.textContent = option.label;
    element.selected = option.value === value;
    select.append(element);
  }
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

function textInput(value, onChange) {
  const input = document.createElement("input");
  input.type = "text";
  input.value = value;
  input.addEventListener("change", () => onChange(input.value));
  return input;
}

function textArea(value, onChange) {
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.addEventListener("change", () => onChange(textarea.value));
  return textarea;
}

/**
 * A markdown block that reads by default and is edited on demand.
 *
 * A card's body and its remarks are markdown — headings, lists, tables,
 * fences — and a textarea renders all of that as punctuation. So the block
 * shows the rendered document, and the raw source only appears while you are
 * editing: click the block (or focus it and press Enter) for the source, Escape
 * to leave without saving, blur to save. An unedited blur writes nothing: a
 * card's history is a record of changes, and a click that changed nothing is
 * not one.
 *
 * Returns the element plus `startEdit`, so a label can carry an Edit button that
 * opens the same editor rather than a second code path.
 */
function markdownBlock({
  value,
  onSave,
  hint,
  doneLabel,
  placeholder = "",
  rows = 10,
  className = "",
}) {
  const host = document.createElement("div");
  host.className = `markdown-block ${className}`.trim();
  host.tabIndex = 0;
  host.setAttribute("role", "button");
  host.setAttribute("aria-label", hint);
  host.title = hint;

  const original = String(value ?? "");

  const showRendered = () => {
    host.textContent = "";
    if (original.trim() === "") {
      const empty = document.createElement("p");
      empty.className = "markdown-empty";
      empty.textContent = placeholder;
      host.append(empty);
      return;
    }
    const article = document.createElement("article");
    article.className = "markdown";
    article.innerHTML = markdownToHtml(original);
    host.append(article);
  };

  let editing = false;
  const startEdit = () => {
    if (editing) return;
    editing = true;

    const area = document.createElement("textarea");
    area.className = "markdown-source";
    area.rows = rows;
    area.spellcheck = false;
    area.value = original;
    host.textContent = "";
    host.append(area);
    host.removeAttribute("title");
    area.focus();
    area.setSelectionRange(0, 0);

    // An explicit Done button, because leaving the source must not depend on
    // where focus went: a blur that never fires looks exactly like a save that
    // did nothing. The button takes the click on `mousedown` (so the textarea
    // keeps focus and does not blur first) and saves what is in the box.
    const toolbar = document.createElement("div");
    toolbar.className = "markdown-toolbar";
    const shortcut = document.createElement("span");
    shortcut.className = "markdown-shortcut";
    shortcut.textContent = "Markdown · Esc";
    const done = document.createElement("button");
    done.type = "button";
    done.className = "markdown-done";
    done.textContent = doneLabel;
    done.addEventListener("mousedown", (event) => event.preventDefault());
    done.addEventListener("click", () => leave(true));
    toolbar.append(shortcut, done);
    host.append(toolbar);

    let leaving = false;
    const leave = (save) => {
      if (leaving) return;
      leaving = true;
      editing = false;
      const next = area.value;
      host.title = hint;
      showRendered();
      // Saving is the caller's business (and it re-renders from the server
      // afterwards); the block only reports what changed.
      if (save && next !== original) void onSave(next);
    };

    // Every documented way out of the editor: blur, the native change event a
    // textarea fires on blur, and ⌘↵.
    area.addEventListener("blur", () => leave(true));
    area.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        area.value = original; // discard, then blur without saving
        area.blur();
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        leave(true);
      }
    });
  };

  // A drag that selected text is a copy, not an edit: entering the editor would
  // throw the selection away under the reader's cursor.
  host.addEventListener("click", () => {
    const selection = window.getSelection?.();
    if (
      selection &&
      selection.rangeCount > 0 &&
      !selection.isCollapsed &&
      host.contains(selection.anchorNode)
    ) {
      return;
    }
    startEdit();
  });
  host.addEventListener("keydown", (event) => {
    if (host.tabIndex < 0) return;
    if (event.key === "Enter" || event.key === " ") {
      // Only when the block itself has focus: a keystroke inside the editor
      // must reach the textarea, not reopen it.
      if (event.target === host) {
        event.preventDefault();
        startEdit();
      }
    }
  });

  showRendered();
  return { element: host, startEdit };
}

/** A markdown field: the label carries an Edit button, the block does the rest. */
function markdownField(label, block, editLabel) {
  const wrapper = document.createElement("div");
  wrapper.className = "field markdown-field";
  const head = document.createElement("div");
  head.className = "field-head";
  const labelEl = document.createElement("label");
  labelEl.textContent = label;
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "field-action";
  edit.textContent = editLabel;
  edit.addEventListener("click", () => block.startEdit());
  head.append(labelEl, edit);
  wrapper.append(head, block.element);
  return wrapper;
}

/**
 * One line saying what an event did. Pure and exported so the card dialog's
 * and the Events page say the same thing, and so it can be tested without a
 * browser. Covers every `EventType`; the fallback is the raw type, which is
 * still true, just not friendly.
 */
export function describeEvent(event) {
  const payload = event.payload ?? {};
  switch (event.type) {
    case "card.created":
      return "created";
    case "card.updated":
      return "edited";
    case "card.moved":
      return `${payload.action ?? "moved"} ${payload.from ?? "?"}→${payload.to ?? "?"}`;
    case "card.deleted":
      return "deleted";
    case "card.dependency_added":
      return `blocked on #${payload.blockedBy ?? "?"}`;
    case "card.dependency_removed":
      return `unblocked from #${payload.blockedBy ?? "?"}`;
    case "card.parent_set":
      return `child of #${payload.parent ?? "?"}`;
    case "card.parent_cleared":
      return "detached from its parent";
    case "card.merged":
      return `merged into #${payload.into ?? "?"}`;
    case "card.note_added":
      return "added a note";
    case "card.note_updated":
      return `edited note #${payload.note ?? "?"}`;
    case "card.note_removed":
      return `removed note #${payload.note ?? "?"}`;
    default:
      return event.type;
  }
}

/** How few rows an auto-sized audit page will settle for. */
export const EVENT_MIN_PAGE_SIZE = 5;

/**
 * The refresh glyph: an open circle with an arrowhead, drawn in the same 24-box
 * and with the same stroke as the rest of the UI's line work. Inline rather than
 * a file because the UI ships as one self-contained page with no assets.
 */
const REFRESH_ICON =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<polyline points="21 3 21 9 15 9" />' +
  '<path d="M20.49 15a9 9 0 1 1-2.12-9.36L21 9" />' +
  "</svg>";

/** How many rows an auto-sized audit page will ask for at most. */
export const EVENT_MAX_PAGE_SIZE = 200;

/**
 * How many rows fit in `available` pixels, clamped to the page-size range.
 *
 * Pure, and therefore testable without a browser: the measurement is the
 * caller's job, the arithmetic is this one's.
 */
export function fitPageSize(
  available,
  rowHeight,
  min = EVENT_MIN_PAGE_SIZE,
  max = EVENT_MAX_PAGE_SIZE,
) {
  // A hidden or not-yet-laid-out page measures as nonsense; the floor is the
  // honest answer there, and the caller re-measures once it is on screen.
  if (!Number.isFinite(available) || !(rowHeight > 0)) return min;
  return Math.min(max, Math.max(min, Math.floor(available / rowHeight)));
}

/**
 * Merge two event lists — each newest-first — into one, deduped by id, newest
 * first, capped at `limit`. Used when a live event arrives over SSE and has to
 * land above the page the reader is looking at.
 */
export function mergeEvents(existing, incoming, limit = Infinity) {
  const byId = new Map();
  for (const event of [...existing, ...incoming]) {
    if (event && typeof event.id === "number" && !byId.has(event.id)) {
      byId.set(event.id, event);
    }
  }
  return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, limit);
}

/**
 * Whether an event matches the audit page's free-text filter. It looks at the
 * actor, source, action, the project, and the card it touched (id and title),
 * because a reader auditing "what happened to #38" types the id, not the event
 * type — and one auditing a project types its slug.
 */
export function matchesEvent(event, query, byId) {
  if (!query) return true;
  const card = byId?.get?.(event.cardId);
  return [
    event.type,
    event.actor?.type,
    event.actor?.name,
    event.source,
    describeEvent(event),
    `#${event.cardId}`,
    String(event.cardId),
    card?.title ?? "",
    // The column shows the server's attribution when it has one; the card is
    // the fallback for a row that arrived live.
    typeof event.project === "string" ? event.project : (card?.project ?? ""),
  ]
    .join(" ")
    .toLowerCase()
    .includes(query);
}
