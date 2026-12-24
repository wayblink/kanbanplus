import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDshRuntimeHistory } from "../src/dsh-runtime-history.js";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function fakeCtx(sessionQuery) {
  const listeners = new Map();
  return {
    listeners,
    ...(sessionQuery === undefined ? {} : { sessionQuery }),
    on(name, listener) {
      let group = listeners.get(name);
      if (group === undefined) {
        group = new Set();
        listeners.set(name, group);
      }
      group.add(listener);
      return () => group.delete(listener);
    },
    emit(name, ...args) {
      for (const listener of listeners.get(name) ?? []) listener(...args);
    },
  };
}

function event(seq, type, time = NOW + seq, data = {}) {
  return { seq, type, time, data };
}

function session(id = "s1", cwd = "/work/project", inheritedEventCount = 0) {
  return { header: { id, cwd }, inheritedEventCount };
}

function recordsAt(dir, day = "2026-12-24") {
  const path = join(dir, ".ukb", "runtime-history-dsh", `${day}.jsonl`);
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    })
    .filter((record) => record.schemaVersion === 1);
}

function metaAt(dir) {
  const root = join(dir, ".ukb", "runtime-history-dsh");
  const values = readdirSync(root)
    .filter(
      (name) =>
        name === "meta.json" || /^meta-[A-Za-z0-9-]+\.json$/u.test(name),
    )
    .map((name) => JSON.parse(readFileSync(join(root, name), "utf8")));
  if (values.length === 1) return values[0];
  return {
    schemaVersion: 1,
    complete:
      values.length > 0 && values.every((value) => value.complete === true),
    active: values.some((value) => value.active === true),
  };
}

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "ukb-dsh-runtime-history-"));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("live events are written immediately and activities only inside an open turn", async () => {
  await withTempDir(async (dir) => {
    const ctx = fakeCtx({
      listSessions: async () => [],
      readSession: async () => {
        throw new Error("not expected");
      },
    });
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      logger: { warn: () => assert.fail("unexpected warning") },
    });

    const started = history.start();
    const liveSession = () => session("s1", "/work/project", 1);
    ctx.emit("session/event", liveSession(), event(0, "turn/start"));
    ctx.emit("session/event", liveSession(), event(1, "turn/start"));
    ctx.emit("session/event", liveSession(), event(2, "step/start"));
    ctx.emit("session/event", liveSession(), event(3, "tool/call"));
    ctx.emit("session/event", liveSession(), event(4, "step/end"));
    ctx.emit("session/event", liveSession(), event(5, "assistant/message"));
    ctx.emit("session/event", liveSession(), event(6, "tool/result"));
    ctx.emit("session/event", liveSession(), event(7, "turn/end"));
    await started;
    history.dispose();

    const raw = readFileSync(
      join(dir, ".ukb", "runtime-history-dsh", "2026-12-24.jsonl"),
      "utf8",
    );
    assert.equal(raw.startsWith("\n"), true, "each append is newline-prefixed");
    const records = recordsAt(dir);
    assert.deepEqual(
      records.map(({ seq, type }) => [seq, type]),
      [
        [1, "turn/start"],
        [2, "activity"],
        [4, "activity"],
        [5, "activity"],
        [6, "activity"],
        [7, "turn/end"],
      ],
    );
    for (const record of records) {
      assert.equal(record.schemaVersion, 1);
      assert.equal(record.sessionId, "s1");
      assert.equal(record.cwd, "/work/project");
      assert.equal(record.ts, new Date(NOW + record.seq).toISOString());
    }
  });
});

test("startup backfill filters inherited events and writes complete active metadata", async () => {
  await withTempDir(async (dir) => {
    const readIds = [];
    const ctx = fakeCtx({
      listSessions: async () => [
        { header: { id: "fork" } },
        { header: { id: "open" } },
      ],
      readSession: async (id) => {
        readIds.push(id);
        if (id === "fork") {
          return {
            session: { id, cwd: "/work/fork" },
            inheritedEventCount: 2,
            events: [
              event(0, "turn/start"),
              event(1, "step/start"),
              event(2, "turn/start"),
              event(3, "step/end"),
              event(4, "turn/end"),
            ],
          };
        }
        return {
          session: { id, cwd: "/work/open" },
          inheritedEventCount: 0,
          events: [event(0, "turn/start"), event(1, "tool/result")],
        };
      },
    });
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      logger: { warn: () => assert.fail("unexpected warning") },
    });

    await history.start();

    assert.deepEqual(readIds.sort(), ["fork", "open"]);
    const records = recordsAt(dir);
    assert.deepEqual(
      records.map(({ sessionId, seq, type }) => [sessionId, seq, type]),
      [
        ["fork", 2, "turn/start"],
        ["fork", 3, "activity"],
        ["fork", 4, "turn/end"],
        ["open", 0, "turn/start"],
        ["open", 1, "activity"],
      ],
    );
    assert.deepEqual(metaAt(dir), {
      schemaVersion: 1,
      complete: true,
      completedAt: new Date(NOW).toISOString(),
      retainedFrom: new Date(NOW - 30 * DAY_MS).toISOString(),
      pid: process.pid,
      instanceId: history.instanceId,
      active: true,
      disposed: false,
    });
    history.dispose();
    assert.equal(metaAt(dir).active, false);
    assert.equal(metaAt(dir).stoppedAt, new Date(NOW).toISOString());
    assert.deepEqual(
      readdirSync(join(dir, ".ukb", "runtime-history-dsh"))
        .filter((name) => name !== `meta-${history.instanceId}.json`)
        .sort(),
      ["2026-12-24.jsonl"],
    );
  });
});

test("cold backfill ignores synthetic interrupted-turn closers", async () => {
  await withTempDir(async (dir) => {
    let disposed = false;
    const ctx = fakeCtx({
      listSessions: async () => [{ header: { id: "crashed" } }],
      observeSession: async () => ({
        source: "prepared",
        header: { id: "crashed", cwd: "/work/project" },
        inheritedEventCount: 0,
        persistedEventCount: 1,
        events: [
          event(0, "turn/start"),
          event(1, "turn/end", NOW + 1, {
            turn: 1,
            reason: { kind: "interrupted" },
          }),
        ],
        dispose() {
          disposed = true;
        },
      }),
    });
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      logger: { warn: () => assert.fail("unexpected warning") },
    });
    await history.start();
    history.dispose();
    assert.equal(disposed, true);
    assert.deepEqual(
      recordsAt(dir).map(({ seq, type }) => [seq, type]),
      [[0, "turn/start"]],
    );
  });
});

test("cold backfill ignores synthetic forked-turn closers", async () => {
  await withTempDir(async (dir) => {
    const ctx = fakeCtx({
      listSessions: async () => [{ header: { id: "fork" } }],
      observeSession: async () => ({
        source: "prepared",
        header: { id: "fork", cwd: "/work/fork" },
        inheritedEventCount: 2,
        persistedEventCount: 6,
        events: [
          event(0, "turn/start"),
          event(1, "session/end-seed"),
          event(2, "step/end"),
          event(3, "turn/end", NOW + 3, {
            turn: 1,
            reason: { kind: "forked" },
          }),
          event(4, "turn/start", NOW + 4, { turn: 2 }),
          event(5, "turn/end", NOW + 5, { turn: 2 }),
        ],
        dispose() {},
      }),
    });
    const history = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await history.start();
    history.dispose();
    assert.deepEqual(
      recordsAt(dir).map(({ seq, type }) => [seq, type]),
      [
        [4, "turn/start"],
        [5, "turn/end"],
      ],
    );
  });
});

test("restart reloads keys and does not append backfilled events twice", async () => {
  await withTempDir(async (dir) => {
    const snapshot = {
      session: { id: "s1", cwd: "/work/project" },
      inheritedEventCount: 0,
      events: [
        event(0, "turn/start"),
        event(1, "assistant/message"),
        event(2, "turn/end"),
      ],
    };
    const ctx = fakeCtx({
      listSessions: async () => [{ header: { id: "s1" } }],
      readSession: async () => snapshot,
    });
    const first = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await first.start();
    first.dispose();
    assert.equal(metaAt(dir).active, false);
    assert.equal(metaAt(dir).stoppedAt, new Date(NOW).toISOString());

    const second = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await second.start();
    second.dispose();
    assert.equal(recordsAt(dir).length, 3);
    assert.equal(metaAt(dir).active, false);
  });
});

test("an older host dispose does not deactivate a newer host's metadata", async () => {
  await withTempDir(async (dir) => {
    const ctx = fakeCtx({
      listSessions: async () => [],
      readSession: async () => {
        throw new Error("not expected");
      },
    });
    const first = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await first.start();
    const second = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await second.start();
    first.dispose();
    assert.equal(metaAt(dir).active, true);
    second.dispose();
    assert.equal(metaAt(dir).active, false);
  });
});

test("a newer host dispose does not truncate an older live host", async () => {
  await withTempDir(async (dir) => {
    const ctx = fakeCtx({
      listSessions: async () => [],
      readSession: async () => {
        throw new Error("not expected");
      },
    });
    const first = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await first.start();
    const second = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await second.start();
    second.dispose();
    assert.equal(metaAt(dir).active, true);
    first.dispose();
    assert.equal(metaAt(dir).active, false);
  });
});

test("listener registration failure never claims live coverage", async () => {
  await withTempDir(async (dir) => {
    let clock = NOW;
    const ctx = {
      sessionQuery: {
        listSessions: async () => [{ header: { id: "s1" } }],
        readSession: async () => ({
          session: { id: "s1", cwd: "/work/project" },
          inheritedEventCount: 0,
          events: [event(0, "turn/start"), event(1, "turn/end")],
        }),
      },
    };
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => clock,
      logger: { warn: () => {} },
    });
    await history.start();
    assert.equal(metaAt(dir).complete, false);
    assert.equal(metaAt(dir).active, false);
    assert.equal(metaAt(dir).stoppedAt, new Date(NOW).toISOString());
    clock = NOW + 5_000;
    history.dispose();
    assert.equal(metaAt(dir).stoppedAt, new Date(clock).toISOString());
    assert.equal(metaAt(dir).gapEndKnown, true);
  });
});

test("metadata write failure leaves old shards untouched and starts no listener", async () => {
  await withTempDir(async (dir) => {
    const cacheDir = join(dir, ".ukb", "runtime-history-dsh");
    mkdirSync(cacheDir, { recursive: true });
    const expired = join(cacheDir, "2026-11-23.jsonl");
    writeFileSync(expired, "keep", "utf8");
    let reads = 0;
    const ctx = fakeCtx({
      listSessions: async () => {
        reads += 1;
        return [];
      },
    });
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      write: () => {
        throw new Error("metadata write failed");
      },
      logger: { warn: () => {} },
    });
    await history.start();
    history.dispose();
    assert.equal(reads, 0);
    assert.equal(ctx.listeners.get("session/event")?.size ?? 0, 0);
    assert.equal(readFileSync(expired, "utf8"), "keep");
  });
});

test("dispose removes the live listener and stops scheduling backfill reads", async () => {
  await withTempDir(async (dir) => {
    const reads = [];
    const fourStarted = deferred();
    const pending = [];
    const ctx = fakeCtx({
      listSessions: async () =>
        Array.from({ length: 8 }, (_, index) => ({
          header: { id: `s${index}` },
        })),
      readSession: (id) => {
        reads.push(id);
        const item = deferred();
        pending.push(item);
        if (reads.length === 4) fourStarted.resolve();
        return item.promise;
      },
    });
    const history = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    const started = history.start();
    await fourStarted.promise;
    history.dispose();
    for (const item of pending) {
      item.resolve({
        session: { id: "late", cwd: "/late" },
        inheritedEventCount: 0,
        events: [event(0, "turn/start")],
      });
    }
    await started;

    assert.equal(reads.length, 4, "backfill is bounded to four workers");
    assert.equal(ctx.listeners.get("session/event")?.size ?? 0, 0);
    assert.doesNotThrow(() =>
      ctx.emit("session/event", session(), event(0, "turn/start")),
    );
    assert.equal(
      metaAt(dir).complete,
      false,
      "dispose must not invent completion metadata",
    );
  });
});

test("malformed and wrong-version lines are isolated while valid keys still dedupe", async () => {
  await withTempDir(async (dir) => {
    const cacheDir = join(dir, ".ukb", "runtime-history-dsh");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "2026-12-24.jsonl"),
      [
        "",
        JSON.stringify({
          schemaVersion: 1,
          sessionId: "s1",
          seq: 1,
          type: "turn/start",
          ts: new Date(NOW + 1).toISOString(),
          cwd: "/old",
        }),
        "{not-json",
        JSON.stringify({
          schemaVersion: 99,
          sessionId: "s1",
          seq: 2,
          type: "turn/start",
          ts: new Date(NOW + 2).toISOString(),
          cwd: "/old",
        }),
        JSON.stringify({
          schemaVersion: 1,
          sessionId: "s1",
          seq: 3,
          type: "turn/start",
          ts: new Date(NOW + 3).toISOString(),
          cwd: "/old",
        }),
        "",
      ].join("\n"),
      "utf8",
    );
    const ctx = fakeCtx({
      listSessions: async () => [{ header: { id: "s1" } }],
      readSession: async () => ({
        session: { id: "s1", cwd: "/new" },
        inheritedEventCount: 0,
        events: [
          event(1, "turn/start"),
          event(2, "turn/end"),
          event(3, "step/start"),
          event(4, "turn/start"),
        ],
      }),
    });
    const history = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await history.start();
    history.dispose();

    const records = recordsAt(dir);
    assert.deepEqual(
      records.map(({ seq, type }) => [seq, type]),
      [
        [1, "turn/start"],
        [3, "turn/start"],
        [2, "turn/end"],
        [4, "turn/start"],
      ],
    );
    assert.equal(records.filter(({ seq }) => seq === 1).length, 1);
    assert.equal(records.filter(({ seq }) => seq === 3).length, 1);
  });
});

test("backfill uses at most four concurrent session reads", async () => {
  await withTempDir(async (dir) => {
    let active = 0;
    let maxActive = 0;
    const ctx = fakeCtx({
      listSessions: async () =>
        Array.from({ length: 10 }, (_, index) => ({
          header: { id: `s${index}` },
        })),
      readSession: async (id) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return {
          session: { id, cwd: "/work" },
          inheritedEventCount: 0,
          events: [event(0, "turn/start")],
        };
      },
    });
    const history = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await history.start();
    history.dispose();

    assert.equal(maxActive, 4);
    assert.equal(recordsAt(dir).length, 10);
  });
});

test("older backfill cannot regress a newer live open turn", async () => {
  await withTempDir(async (dir) => {
    const reading = deferred();
    const snapshot = deferred();
    const ctx = fakeCtx({
      listSessions: async () => [{ header: { id: "s1" } }],
      readSession: () => {
        reading.resolve();
        return snapshot.promise;
      },
    });
    const history = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    const started = history.start();
    await reading.promise;
    ctx.emit(
      "session/event",
      session(),
      event(10, "turn/start", NOW + 10, { turn: 2 }),
    );
    snapshot.resolve({
      session: { id: "s1", cwd: "/work/project" },
      inheritedEventCount: 0,
      events: [
        event(1, "turn/start", NOW + 1, { turn: 1 }),
        event(2, "turn/end", NOW + 2, { turn: 1 }),
      ],
    });
    await started;
    ctx.emit(
      "session/event",
      session(),
      event(11, "assistant/message", NOW + 11, { turn: 2 }),
    );
    ctx.emit(
      "session/event",
      session(),
      event(12, "turn/end", NOW + 12, { turn: 2 }),
    );
    ctx.emit(
      "session/event",
      session(),
      event(13, "assistant/message", NOW + 13, { turn: 2 }),
    );
    history.dispose();

    assert.deepEqual(
      recordsAt(dir).map(({ seq, type }) => [seq, type]),
      [
        [10, "turn/start"],
        [1, "turn/start"],
        [2, "turn/end"],
        [11, "activity"],
        [12, "turn/end"],
      ],
    );
  });
});

test("missing host APIs degrade safely and keep live capture when possible", async () => {
  await withTempDir(async (dir) => {
    const warnings = [];
    const ctx = fakeCtx();
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      logger: { warn: (message) => warnings.push(message) },
    });
    await history.start();
    assert.doesNotThrow(() =>
      ctx.emit("session/event", session(), event(0, "turn/start")),
    );
    history.dispose();
    assert.equal(recordsAt(dir).length, 1);
    assert.equal(warnings.length, 1);
    assert.equal(metaAt(dir).complete, false);

    const withoutEvents = createDshRuntimeHistory({
      dir,
      ctx: {},
      now: () => NOW,
    });
    assert.doesNotThrow(() => withoutEvents.start());
    assert.doesNotThrow(() => withoutEvents.dispose());
  });
});

test("startup prunes only expired shards with the module's exact date format", async () => {
  await withTempDir(async (dir) => {
    const cacheDir = join(dir, ".ukb", "runtime-history-dsh");
    mkdirSync(cacheDir, { recursive: true });
    for (const name of [
      "2026-11-24.jsonl",
      "2026-11-25.jsonl",
      "2026-99-99.jsonl",
      "notes.jsonl",
    ]) {
      writeFileSync(join(cacheDir, name), "", "utf8");
    }
    const ctx = fakeCtx({
      listSessions: async () => [],
      readSession: async () => {
        throw new Error("not expected");
      },
    });
    const history = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await history.start();
    history.dispose();

    const names = readdirSync(cacheDir).sort();
    assert.equal(names.includes("2026-11-24.jsonl"), false);
    assert.equal(names.includes("2026-11-25.jsonl"), true);
    assert.equal(names.includes("2026-99-99.jsonl"), true);
    assert.equal(names.includes("notes.jsonl"), true);
  });
});

test("backfill does not recreate events older than the retention window", async () => {
  await withTempDir(async (dir) => {
    const cacheDir = join(dir, ".ukb", "runtime-history-dsh");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, "2026-11-23.jsonl"), "", "utf8");
    const old = NOW - 31 * DAY_MS;
    const ctx = fakeCtx({
      listSessions: async () => [{ header: { id: "s1" } }],
      readSession: async () => ({
        session: { id: "s1", cwd: "/work/project" },
        inheritedEventCount: 0,
        events: [
          event(0, "turn/start", old),
          event(1, "turn/end", old + 1),
          event(2, "turn/start", NOW - 1_000),
          event(3, "turn/end", NOW - 500),
        ],
      }),
    });
    const history = createDshRuntimeHistory({ dir, ctx, now: () => NOW });
    await history.start();
    history.dispose();
    assert.equal(existsSync(join(cacheDir, "2026-11-23.jsonl")), false);
    assert.deepEqual(
      recordsAt(dir).map(({ seq, type }) => [seq, type]),
      [
        [2, "turn/start"],
        [3, "turn/end"],
      ],
    );
  });
});

test("a failed session read invalidates older complete metadata", async () => {
  await withTempDir(async (dir) => {
    const cacheDir = join(dir, ".ukb", "runtime-history-dsh");
    mkdirSync(cacheDir, { recursive: true });
    const oldMeta = {
      schemaVersion: 1,
      complete: true,
      pid: 123,
      active: false,
      completedAt: new Date(NOW - DAY_MS).toISOString(),
      retainedFrom: new Date(NOW - 31 * DAY_MS).toISOString(),
      stoppedAt: new Date(NOW - DAY_MS).toISOString(),
    };
    writeFileSync(
      join(cacheDir, "meta.json"),
      `${JSON.stringify(oldMeta)}\n`,
      "utf8",
    );
    const warnings = [];
    const ctx = fakeCtx({
      listSessions: async () => [
        { header: { id: "ok" } },
        { header: { id: "bad" } },
      ],
      readSession: async (id) => {
        if (id === "bad") throw new Error("read failed");
        return {
          session: { id, cwd: "/work" },
          inheritedEventCount: 0,
          events: [event(0, "turn/start")],
        };
      },
    });
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      logger: { warn: (message) => warnings.push(message) },
    });
    await history.start();
    assert.equal(metaAt(dir).complete, false);
    assert.equal(warnings.length, 1);
    history.dispose();
    assert.equal(metaAt(dir).complete, false);
  });
});

test("write and host-read failures warn once without escaping the plugin", async () => {
  await withTempDir(async (dir) => {
    const warnings = [];
    const ctx = fakeCtx({
      listSessions: async () => {
        throw new Error("list failed");
      },
      readSession: async () => {
        throw new Error("not expected");
      },
    });
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      append: () => {
        throw new Error("disk full");
      },
      logger: { warn: (message) => warnings.push(message) },
    });
    await history.start();
    assert.doesNotThrow(() =>
      ctx.emit("session/event", session(), event(0, "turn/start")),
    );
    assert.doesNotThrow(() =>
      ctx.emit("session/event", session(), event(1, "turn/end")),
    );
    history.dispose();
    assert.equal(warnings.length, 1);
  });
});

test("a failed event append never publishes complete metadata", async () => {
  await withTempDir(async (dir) => {
    const ctx = fakeCtx({
      listSessions: async () => [{ header: { id: "s1" } }],
      readSession: async () => ({
        session: { id: "s1", cwd: "/work/project" },
        inheritedEventCount: 0,
        events: [event(0, "turn/start"), event(1, "turn/end")],
      }),
    });
    const history = createDshRuntimeHistory({
      dir,
      ctx,
      now: () => NOW,
      append: () => {
        throw new Error("disk full");
      },
      logger: { warn: () => {} },
    });
    await history.start();
    history.dispose();
    assert.equal(
      JSON.parse(
        readFileSync(
          join(
            dir,
            ".ukb",
            "runtime-history-dsh",
            `meta-${history.instanceId}.json`,
          ),
          "utf8",
        ),
      ).complete,
      false,
    );
  });
});
