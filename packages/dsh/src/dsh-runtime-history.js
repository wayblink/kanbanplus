/**
 * DSH running-agent history is derived from committed Session events rather
 * than sampled. Other harnesses continue to use the shared runtime sampler.
 *
 * The cache is append-only and split into UTC-day JSONL shards. Live events are
 * recorded synchronously; startup backfill is asynchronous, bounded to four
 * session reads, and never polls. Only the public `sessionQuery` API is used.
 */

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 30 * DAY_MS;
const BACKFILL_CONCURRENCY = 4;
const SHARD_NAME = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u;
const ACTIVITY_TYPES = new Set([
  "step/start",
  "step/end",
  "assistant/message",
  "tool/result",
]);

function isMissing(error) {
  return error?.code === "ENOENT";
}

function validDay(name) {
  const match = SHARD_NAME.exec(name);
  if (match === null) return null;
  const time = Date.parse(`${match[1]}T00:00:00.000Z`);
  if (!Number.isFinite(time)) return null;
  if (new Date(time).toISOString().slice(0, 10) !== match[1]) return null;
  return { day: match[1], time };
}

function validRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value;
  if (record.schemaVersion !== 1) return null;
  if (typeof record.sessionId !== "string" || record.sessionId.length === 0) {
    return null;
  }
  if (!Number.isInteger(record.seq) || record.seq < 0) return null;
  if (
    record.type !== "turn/start" &&
    record.type !== "turn/end" &&
    record.type !== "activity"
  ) {
    return null;
  }
  if (
    typeof record.ts !== "string" ||
    !Number.isFinite(Date.parse(record.ts))
  ) {
    return null;
  }
  if (record.cwd !== null && typeof record.cwd !== "string") return null;
  return record;
}

/**
 * @param {{
 *   dir: string,
 *   ctx?: object | null,
 *   logger?: { warn?: (message: string) => void } | null,
 *   now?: () => number | Date,
 *   write?: (path: string, text: string) => void,
 *   read?: (path: string) => string,
 *   append?: (path: string, text: string) => void,
 *   list?: (path: string) => string[],
 *   unlink?: (path: string) => void,
 * }} options
 */
export function createDshRuntimeHistory(options) {
  const ctx = options.ctx ?? {};
  const cacheDir = join(options.dir, ".ukb", "runtime-history-dsh");
  const instanceId = randomUUID();
  const metaPath = join(cacheDir, `meta-${instanceId}.json`);
  const clock = options.now ?? Date.now;
  const write =
    options.write ??
    ((path, text) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    });
  const read = options.read ?? ((path) => readFileSync(path, "utf8"));
  const append =
    options.append ??
    ((path, text) => {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, text, "utf8");
    });
  const list = options.list ?? ((path) => readdirSync(path));
  const unlink = options.unlink ?? ((path) => unlinkSync(path));

  let started = false;
  let disposed = false;
  let warned = false;
  let unsubscribe = null;
  let controller = null;
  let backfillPromise = null;
  let metaWriteSeq = 0;
  let cacheWriteFailed = false;
  let cacheReadFailed = false;
  let liveCaptureAvailable = false;

  // Map rather than Set so a duplicate live/backfill event can still rebuild the
  // in-memory open-turn state without writing the record a second time.
  const known = new Map();
  const sessions = new Map();

  const nowMs = () => {
    const value = clock();
    return value instanceof Date ? value.getTime() : value;
  };

  const warn = (message) => {
    if (warned) return;
    warned = true;
    try {
      options.logger?.warn?.(`[ukb] DSH runtime history ${message}`);
    } catch {
      // Telemetry must never take down the board plugin.
    }
  };

  const errorText = (error) =>
    error instanceof Error ? error.message : String(error);

  const stateFor = (sessionId) => {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = {
        cwd: null,
        openStart: null,
        openTurn: null,
        lastActivity: null,
      };
      sessions.set(sessionId, state);
    }
    return state;
  };

  const applyState = (event, record) => {
    const state = stateFor(record.sessionId);
    state.cwd = record.cwd;
    if (record.type === "turn/start") {
      if (state.openStart === null || record.seq > state.openStart.seq) {
        state.openStart = record;
        state.openTurn = Number.isInteger(event?.data?.turn)
          ? event.data.turn
          : null;
      }
      return;
    }
    if (record.type === "turn/end") {
      if (state.openStart === null || record.seq <= state.openStart.seq) {
        return;
      }
      const turn = event?.data?.turn;
      if (
        !Number.isInteger(turn) ||
        !Number.isInteger(state.openTurn) ||
        turn === state.openTurn
      ) {
        state.openStart = null;
        state.openTurn = null;
      }
      return;
    }
    if (state.lastActivity === null || record.seq > state.lastActivity.seq) {
      state.lastActivity = record;
    }
  };

  const shardPath = (ts) => {
    const time = Date.parse(ts);
    return join(cacheDir, `${new Date(time).toISOString().slice(0, 10)}.jsonl`);
  };

  const appendRecord = (record) => {
    try {
      append(shardPath(record.ts), `\n${JSON.stringify(record)}\n`);
      known.set(`${record.sessionId}:${record.seq}`, record);
      return true;
    } catch (error) {
      cacheWriteFailed = true;
      warn(`could not append an event: ${errorText(error)}`);
      // Publish our own incomplete marker so the reader cannot trust a
      // different host's complete meta while this host is dropping events.
      atomicWriteMeta({
        schemaVersion: 1,
        complete: false,
        completedAt: new Date(nowMs()).toISOString(),
        retainedFrom: new Date(nowMs() - RETENTION_MS).toISOString(),
        pid: process.pid,
        instanceId,
        active: false,
        stoppedAt: new Date(nowMs()).toISOString(),
        disposed: false,
        gapEndKnown: false,
      });
      return false;
    }
  };

  const processEvent = ({
    sessionId,
    cwd,
    inheritedEventCount,
    event,
    backfill = false,
  }) => {
    if (disposed) return;
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    if (!Number.isInteger(event?.seq) || event.seq < 0) return;
    if (event.seq < inheritedEventCount) return;
    if (
      backfill &&
      event.type === "turn/end" &&
      event?.data?.reason?.kind === "forked"
    ) {
      // Fork seeds append synthetic closers after the inherited cut. They
      // close the parent's open tail, not a turn that ran in this child.
      return;
    }

    let type = null;
    if (event.type === "turn/start" || event.type === "turn/end") {
      type = event.type;
    } else if (ACTIVITY_TYPES.has(event.type)) {
      type = "activity";
    }
    if (type === null) return;

    const key = `${sessionId}:${event.seq}`;
    const existing = known.get(key);
    if (existing !== undefined) {
      applyState(event, existing);
      return;
    }

    const state = stateFor(sessionId);
    const eventTime =
      typeof event.time === "number" ? event.time : Date.parse(event.time);
    if (
      backfill &&
      Number.isFinite(eventTime) &&
      eventTime < nowMs() - RETENTION_MS
    ) {
      return;
    }
    const ts = new Date(
      Number.isFinite(eventTime) ? eventTime : nowMs(),
    ).toISOString();
    const record = {
      schemaVersion: 1,
      sessionId,
      seq: event.seq,
      type,
      ts,
      cwd: typeof cwd === "string" ? cwd : (state.cwd ?? null),
    };

    if (type === "activity") {
      if (state.lastActivity === null || record.seq > state.lastActivity.seq) {
        state.lastActivity = record;
      }
      if (state.openStart === null || record.seq <= state.openStart.seq) return;
    }

    if (appendRecord(record)) applyState(event, record);
  };

  const onSessionEvent = (session, event) => {
    try {
      processEvent({
        sessionId: session?.header?.id ?? session?.id,
        cwd: session?.header?.cwd,
        inheritedEventCount: Number.isInteger(session?.inheritedEventCount)
          ? session.inheritedEventCount
          : 0,
        event,
      });
    } catch (error) {
      warn(`could not handle a live event: ${errorText(error)}`);
    }
  };

  const readText = (path) => {
    try {
      return read(path);
    } catch (error) {
      if (!isMissing(error))
        warn(`could not read ${path}: ${errorText(error)}`);
      return null;
    }
  };

  const loadExisting = () => {
    let names;
    try {
      names = list(cacheDir);
    } catch (error) {
      if (!isMissing(error)) {
        warn(`could not list the cache directory: ${errorText(error)}`);
        cacheReadFailed = true;
      }
      return;
    }
    if (!Array.isArray(names)) {
      warn("the cache directory listing was invalid");
      cacheReadFailed = true;
      return;
    }

    const today = nowMs();
    const todayStart = Date.UTC(
      new Date(today).getUTCFullYear(),
      new Date(today).getUTCMonth(),
      new Date(today).getUTCDate(),
    );
    const oldestWholeDay = todayStart - 29 * DAY_MS;
    const shards = [];
    for (const name of names) {
      const parsed = validDay(name);
      if (parsed === null) continue;
      if (parsed.time < oldestWholeDay) {
        try {
          unlink(join(cacheDir, name));
        } catch (error) {
          if (!isMissing(error)) {
            warn(`could not prune ${name}: ${errorText(error)}`);
          }
        }
      } else {
        shards.push({ name, time: parsed.time });
      }
    }
    shards.sort((left, right) => left.time - right.time);

    for (const { name } of shards) {
      const text = readText(join(cacheDir, name));
      if (text === null) {
        cacheReadFailed = true;
        continue;
      }
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        let record;
        try {
          record = validRecord(JSON.parse(line));
        } catch {
          continue;
        }
        if (record === null) continue;
        const key = `${record.sessionId}:${record.seq}`;
        if (known.has(key)) continue;
        known.set(key, record);
        applyState(null, record);
      }
    }
  };

  const readMeta = () => {
    const text = readText(metaPath);
    if (text === null) return null;
    try {
      const value = JSON.parse(text);
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return null;
      }
      return value;
    } catch {
      warn("DSH runtime metadata was malformed");
      return null;
    }
  };

  const atomicWriteMeta = (value) => {
    const temporary = `${metaPath}.${process.pid}.${++metaWriteSeq}.tmp`;
    try {
      write(temporary, `${JSON.stringify(value, null, 2)}\n`);
      renameSync(temporary, metaPath);
      return true;
    } catch (error) {
      try {
        unlink(temporary);
      } catch {
        // The write may have failed before creating this module's temp file.
      }
      warn(`could not write DSH runtime metadata: ${errorText(error)}`);
      return false;
    }
  };

  const writeCompletedMeta = (completedAt) => {
    const at = new Date(completedAt).toISOString();
    atomicWriteMeta({
      schemaVersion: 1,
      // A host that cannot listen has a permanent coverage gap from the end
      // of its backfill until disposal. Keep it incomplete so a later reader
      // cannot turn that interval into a known zero.
      complete: liveCaptureAvailable,
      completedAt: at,
      retainedFrom: new Date(completedAt - RETENTION_MS).toISOString(),
      pid: process.pid,
      instanceId,
      active: liveCaptureAvailable,
      disposed: false,
      ...(liveCaptureAvailable ? {} : { stoppedAt: at, gapEndKnown: false }),
    });
  };

  const writeInflightMeta = () => {
    const at = nowMs();
    return atomicWriteMeta({
      schemaVersion: 1,
      complete: false,
      completedAt: new Date(at).toISOString(),
      retainedFrom: new Date(at - RETENTION_MS).toISOString(),
      pid: process.pid,
      instanceId,
      active: false,
      stoppedAt: new Date(at).toISOString(),
      disposed: false,
      gapEndKnown: false,
    });
  };

  const runBackfill = async () => {
    if (disposed) return;
    const query = ctx.sessionQuery;
    if (
      query === null ||
      typeof query !== "object" ||
      typeof query.listSessions !== "function" ||
      (typeof query.readSession !== "function" &&
        typeof query.observeSession !== "function")
    ) {
      warn("sessionQuery is unavailable; startup backfill is disabled");
      return;
    }

    controller = new AbortController();
    let records;
    try {
      records = await query.listSessions(controller.signal);
    } catch (error) {
      if (!disposed) warn(`startup backfill failed: ${errorText(error)}`);
      return;
    }
    if (disposed) return;
    if (!Array.isArray(records)) {
      warn("sessionQuery.listSessions returned an invalid result");
      return;
    }

    const ids = [];
    const seenIds = new Set();
    for (const record of records) {
      const id = record?.header?.id;
      if (typeof id !== "string" || id.length === 0 || seenIds.has(id))
        continue;
      seenIds.add(id);
      ids.push(id);
    }

    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!disposed) {
        const index = next++;
        if (index >= ids.length) return;
        const id = ids[index];
        try {
          let snapshot;
          if (typeof query.observeSession === "function") {
            const observation = await query.observeSession(id, {
              projectionMode: "none",
              ...(controller?.signal === undefined
                ? {}
                : { signal: controller.signal }),
            });
            try {
              snapshot = {
                session: observation.header,
                inheritedEventCount: observation.inheritedEventCount,
                // Cold observations append synthetic interrupted-turn closers
                // in memory. They are not durable history and must never turn
                // a crashed open turn into a precisely ended interval.
                events: observation.events.slice(
                  0,
                  observation.persistedEventCount ?? observation.events.length,
                ),
              };
            } finally {
              observation.dispose?.();
            }
          } else {
            snapshot = await query.readSession(id);
          }
          if (disposed) return;
          const inheritedEventCount = Number.isInteger(
            snapshot?.inheritedEventCount,
          )
            ? snapshot.inheritedEventCount
            : 0;
          const events = Array.isArray(snapshot?.events)
            ? [...snapshot.events].sort((left, right) => left.seq - right.seq)
            : [];
          for (const event of events) {
            processEvent({
              sessionId: snapshot?.session?.id ?? id,
              cwd: snapshot?.session?.cwd,
              inheritedEventCount,
              event,
              backfill: true,
            });
          }
        } catch (error) {
          if (disposed) return;
          failed = true;
          warn(`could not backfill session ${id}: ${errorText(error)}`);
        }
      }
    };

    await Promise.all(
      Array.from(
        { length: Math.min(BACKFILL_CONCURRENCY, ids.length) },
        worker,
      ),
    );
    if (!disposed && !failed && !cacheWriteFailed && !cacheReadFailed) {
      writeCompletedMeta(nowMs());
    }
  };

  return {
    instanceId,
    start() {
      if (started || disposed) return backfillPromise ?? Promise.resolve();
      started = true;
      // Publish the untrusted/in-flight state before touching existing shards.
      // If metadata cannot be written, leave the old cache untouched and do not
      // start a partial listener/backfill that the reader could mistake for a
      // complete history.
      if (!writeInflightMeta()) {
        backfillPromise = Promise.resolve();
        return backfillPromise;
      }
      if (typeof ctx.on === "function") {
        try {
          unsubscribe = ctx.on("session/event", onSessionEvent);
          liveCaptureAvailable = typeof unsubscribe === "function";
        } catch (error) {
          warn(
            `could not register the session/event listener: ${errorText(error)}`,
          );
        }
      } else {
        warn(
          "session/event listeners are unavailable; live capture is disabled",
        );
      }
      try {
        loadExisting();
      } catch (error) {
        warn(`could not load existing event cache: ${errorText(error)}`);
      }
      backfillPromise = runBackfill().catch((error) => {
        if (!disposed) warn(`startup backfill failed: ${errorText(error)}`);
      });
      return backfillPromise;
    },
    flushBackfill() {
      return backfillPromise ?? Promise.resolve();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        controller?.abort();
      } catch {
        // Abort support is host-dependent; the disposed checks still stop work.
      }
      try {
        if (typeof unsubscribe === "function") unsubscribe();
        else unsubscribe?.dispose?.();
      } catch (error) {
        warn(
          `could not remove the session/event listener: ${errorText(error)}`,
        );
      }
      unsubscribe = null;

      const meta = readMeta();
      if (meta !== null && meta.instanceId === instanceId) {
        atomicWriteMeta({
          ...meta,
          disposed: true,
          active: false,
          ...(meta.complete === false || meta.active === true
            ? {
                stoppedAt: new Date(nowMs()).toISOString(),
                gapEndKnown: true,
              }
            : {}),
        });
      }
    },
  };
}
