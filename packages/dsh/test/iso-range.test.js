import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// index.js imports the Host's tools package for `defineTool`; the pure range
// helpers do not use it, so a tiny stub is enough to load the module here.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@deepseek-ai/dsh-tools") {
      return {
        url: `data:text/javascript,${encodeURIComponent("export function defineTool(value) { return value; }")}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { parseStrictIsoTimestamp, parseCockpitPulseRange } =
  await import("../index.js");

const NOW = Date.parse("2026-10-19T12:00:00.000Z");

test("the DSH host accepts the same strict timestamp spellings as core", () => {
  assert.equal(
    parseStrictIsoTimestamp("2026-10-19T20:00:00+08:00"),
    Date.UTC(2026, 9, 19, 12, 0, 0, 0),
  );
  assert.equal(parseStrictIsoTimestamp("2026-10-19T12:00Z"), NOW);
  assert.equal(parseStrictIsoTimestamp("2026-10-19T12:00:00.5Z"), NOW + 500);
  for (const value of [
    "0",
    "1",
    "2026-02-30T00:00:00.000Z",
    "2026-13-01T00:00:00.000Z",
    "2026-10-19T25:00:00.000Z",
    "2026-10-19T12:00:00",
    "2026-10-19",
    "2026-10-19T12:00:00+24:00",
    "2026-10-19T12:00:00+08:60",
  ]) {
    assert.equal(parseStrictIsoTimestamp(value), null, value);
  }
});

test("the cockpit accepts camel or kebab bounds, but not both", () => {
  const from = "2026-10-18T12:00:00.000Z";
  const to = "2026-10-19T12:00:00.000Z";
  for (const params of [
    new URLSearchParams({ pulseFrom: from, pulseTo: to }),
    new URLSearchParams({ "pulse-from": from, "pulse-to": to }),
  ]) {
    const range = parseCockpitPulseRange(params, NOW);
    assert.equal(range.pulseFrom, from);
    assert.equal(range.pulseTo, to);
  }
  assert.deepEqual(parseCockpitPulseRange(new URLSearchParams(), NOW), {});
  assert.throws(
    () =>
      parseCockpitPulseRange(
        new URLSearchParams({
          pulseFrom: from,
          pulseTo: to,
          "pulse-from": from,
          "pulse-to": to,
        }),
        NOW,
      ),
    RangeError,
  );
  for (const params of [
    new URLSearchParams({ pulseFrom: from }),
    new URLSearchParams({ pulseTo: to }),
    new URLSearchParams({ "pulse-from": from }),
    new URLSearchParams({ "pulse-to": to }),
    new URLSearchParams({ pulseFrom: "" }),
  ]) {
    assert.throws(
      () => parseCockpitPulseRange(params, NOW),
      RangeError,
      params.toString(),
    );
  }
});

test("the cockpit rejects loose, impossible, reversed, future and oversized ranges", () => {
  for (const [from, to] of [
    ["0", "1"],
    ["1", "2"],
    ["2026-02-30T00:00:00.000Z", "2026-03-02T00:00:00.000Z"],
    ["2026-10-19T00:00:00", "2026-10-19T12:00:00"],
    ["2026-10-19T00:00:00+24:00", "2026-10-19T12:00:00.000Z"],
    [new Date(NOW).toISOString(), new Date(NOW).toISOString()],
    [
      new Date(NOW + 60_000).toISOString(),
      new Date(NOW + 120_000).toISOString(),
    ],
  ]) {
    assert.throws(
      () =>
        parseCockpitPulseRange(
          new URLSearchParams({ pulseFrom: from, pulseTo: to }),
          NOW,
        ),
      RangeError,
      `${from}..${to}`,
    );
  }
});

test("the cockpit accepts exactly 366 days and rejects one millisecond more", () => {
  const to = new Date(NOW).toISOString();
  const from = new Date(NOW - 366 * 86_400_000);
  assert.deepEqual(
    parseCockpitPulseRange(
      new URLSearchParams({
        pulseFrom: from.toISOString(),
        pulseTo: to,
      }),
      NOW,
    ),
    { pulseFrom: from.toISOString(), pulseTo: to },
  );
  assert.throws(
    () =>
      parseCockpitPulseRange(
        new URLSearchParams({
          pulseFrom: new Date(from.getTime() - 1).toISOString(),
          pulseTo: to,
        }),
        NOW,
      ),
    RangeError,
  );
});
