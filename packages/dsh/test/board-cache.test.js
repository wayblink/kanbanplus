import assert from "node:assert/strict";
import test from "node:test";

import { createBoardCache } from "../src/board-cache.js";
import { createBoardReader } from "../src/board-reader.js";

/** A promise the test settles by hand. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emptyBoardPayload(extra = {}) {
  return {
    someday: [],
    todo: [],
    doing: [],
    review: [],
    done: [],
    projects: [],
    ...extra,
  };
}

test("concurrent reads for one key share a single load", async () => {
  let now = 1_000;
  const cache = createBoardCache({ now: () => now });
  const gate = deferred();
  let loads = 0;
  const load = () => {
    loads += 1;
    return gate.promise;
  };

  const first = cache.read("key-a", load);
  const second = cache.read("key-a", load);
  assert.equal(loads, 1, "the second reader joins the in-flight load");

  gate.resolve({ value: 1 });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { value: 1 });
  assert.equal(a, b, "both readers get the one loaded answer");
  assert.equal(loads, 1);

  // A third read while the answer is fresh never reaches the loader again.
  now += 10;
  assert.equal(await cache.read("key-a", load), a);
  assert.equal(loads, 1);
});

test("a read within the TTL is served from memory and expiry reloads", async () => {
  let now = 5_000;
  const cache = createBoardCache({ ttlMs: 100, now: () => now });
  let loads = 0;
  const load = () => {
    loads += 1;
    return Promise.resolve({ n: loads });
  };

  assert.deepEqual(await cache.read("key", load), { n: 1 });
  now += 99;
  assert.deepEqual(await cache.read("key", load), { n: 1 });
  assert.equal(loads, 1, "inside the TTL the memoized answer wins");
  now += 2;
  assert.deepEqual(await cache.read("key", load), { n: 2 });
  assert.equal(loads, 2, "past the TTL the answer is computed again");
});

test("a failed load is not cached and the next call retries", async () => {
  const cache = createBoardCache({ ttlMs: 60_000, now: () => 1_000 });
  let loads = 0;
  const load = () => {
    loads += 1;
    return loads === 1
      ? Promise.reject(new Error("cli failed"))
      : Promise.resolve({ ok: true });
  };

  const first = cache.read("key", load);
  const joined = cache.read("key", load);
  assert.equal(loads, 1);
  await assert.rejects(first, /cli failed/);
  await assert.rejects(joined, /cli failed/);

  assert.deepEqual(await cache.read("key", load), { ok: true });
  assert.equal(
    loads,
    2,
    "a rejected load leaves no memo and no stuck in-flight",
  );
});

test("different keys load independently and invalidate drops the memo", async () => {
  const cache = createBoardCache({ ttlMs: 60_000, now: () => 1_000 });
  const seen = [];
  const load = (value) => {
    seen.push(value);
    return Promise.resolve(value);
  };

  await cache.read("a", () => load("a"));
  await cache.read("b", () => load("b"));
  assert.deepEqual(seen, ["a", "b"]);
  cache.invalidate();
  await cache.read("a", () => load("a2"));
  assert.deepEqual(seen, ["a", "b", "a2"]);
});

test("the board reader coalesces concurrent board and cockpit polls into one CLI call", async () => {
  /** @type {string[][]} */
  const calls = [];
  const reader = createBoardReader({
    invoke: async (argv) => {
      calls.push(argv);
      return { code: 0, output: JSON.stringify(emptyBoardPayload()) };
    },
    identity: () => ({ owner: "owner", agent: "dsh" }),
  });

  const [a, b] = await Promise.all([
    reader.read(null, "Asia/Shanghai"),
    reader.read(null, "Asia/Shanghai"),
  ]);
  assert.equal(calls.length, 1, "the two hooks start one CLI for the same key");
  assert.deepEqual(calls[0], [
    "board",
    "--json",
    "--brief",
    "--pulse",
    "--tz",
    "Asia/Shanghai",
  ]);
  assert.equal(a, b, "both callers receive the same parsed answer");
  assert.deepEqual(a.identity, { owner: "owner", agent: "dsh" });

  await reader.read(null, "Asia/Shanghai");
  assert.equal(
    calls.length,
    1,
    "a quick reopen inside the TTL reuses the memo",
  );

  await reader.read(
    null,
    "Asia/Shanghai",
    "2026-12-30T00:00:00Z",
    "2026-12-31T00:00:00Z",
  );
  assert.equal(calls.length, 2, "a custom range is a distinct key");
  assert.ok(calls[1].includes("--pulse-from"));
  assert.ok(calls[1].includes("--pulse-to"));
});

test("the board reader surfaces a failing CLI and does not cache it", async () => {
  let calls = 0;
  const reader = createBoardReader({
    invoke: async () => {
      calls += 1;
      return calls === 1
        ? { code: 2, output: "card_not_found: boom" }
        : { code: 0, output: JSON.stringify(emptyBoardPayload()) };
    },
    identity: () => ({ owner: "owner", agent: "dsh" }),
  });

  await assert.rejects(reader.read(null, "UTC"), /card_not_found: boom/);
  const value = await reader.read(null, "UTC");
  assert.equal(calls, 2, "a failure is retried on the next read");
  assert.equal(value.projects.length, 0);
});
