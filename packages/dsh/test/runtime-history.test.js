import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  RUNTIME_HISTORY_INTERVAL_MS,
  createDshRuntimeHistorySampler,
} from "../src/runtime-history.js";

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = (signal) => {
    child.killed = true;
    child.signal = signal;
    child.emit("close", 0, signal);
    return true;
  };
  return child;
}

function harness(overrides = {}) {
  const children = [];
  const warnings = [];
  let tick;
  let cleared = false;
  const sampler = createDshRuntimeHistorySampler({
    cli: { command: process.execPath, prefix: ["/fake/ukb.js"], env: {} },
    spawnProcess: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
    setInterval: (fn) => {
      tick = fn;
      return { unref() {} };
    },
    clearInterval: () => {
      cleared = true;
    },
    logger: { warn: (text) => warnings.push(text) },
    ...overrides,
  });
  return {
    sampler,
    children,
    warnings,
    tick: () => tick?.(),
    cleared: () => cleared,
  };
}

test("starts one sampler, never overlaps ticks, and kills it on dispose", () => {
  const h = harness();
  h.sampler.start();
  assert.equal(h.children.length, 1);
  assert.equal(RUNTIME_HISTORY_INTERVAL_MS, 30_000);
  h.tick();
  h.tick();
  assert.equal(
    h.children.length,
    1,
    "an in-flight sampler must not be duplicated",
  );
  h.sampler.dispose();
  assert.equal(h.children[0].killed, true);
  assert.equal(h.children[0].signal, "SIGTERM");
  assert.equal(h.cleared(), true);
  h.tick();
  assert.equal(h.children.length, 1);
});

test("warns once for repeated child failure and resets after recovery", () => {
  const h = harness();
  h.sampler.start();
  h.children[0].emit("close", 1, null);
  h.tick();
  assert.equal(h.children.length, 2);
  h.children[1].emit("close", 1, null);
  h.tick();
  h.children[2].emit("close", 0, null);
  h.tick();
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /runtime history sampler/);
});

test("does nothing for a remote board or missing CLI", () => {
  const remote = harness({ remote: () => "https://board.example" });
  remote.sampler.start();
  remote.tick();
  assert.equal(remote.children.length, 0);
  const missing = harness({ cli: null });
  missing.sampler.start();
  missing.tick();
  assert.equal(missing.children.length, 0);
  assert.doesNotThrow(() => missing.sampler.dispose());
});
