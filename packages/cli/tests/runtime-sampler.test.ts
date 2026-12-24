import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { writeRuntimeAgentSnapshot } from "@wayblink/kanbanplus-telemetry";
import { readRuntimeHistory } from "@wayblink/kanbanplus-server";

const bin = join(
  dirname(dirname(fileURLToPath(import.meta.url))),
  "dist",
  "bin.js",
);

describe("runtime-sampler CLI", () => {
  it("samples without a browser and stops writing when terminated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ukb-runtime-sampler-"));
    const init = spawnSync(
      process.execPath,
      [bin, "add", "seed", "--dir", dir, "--project", "kanbanplus"],
      { env: { ...process.env, UKB_DIR: dir, UKB_AGENT: "tester" } },
    );
    expect(init.status, init.stderr.toString()).toBe(0);
    const now = new Date();
    writeRuntimeAgentSnapshot(dir, {
      schemaVersion: 1,
      source: "dsh",
      writerId: "sampler-test",
      updatedAt: now.toISOString(),
      agents: [
        {
          agentId: "main",
          model: null,
          cwd: "/work/kanbanplus",
          kind: "main",
          status: "running",
          updatedAt: now.toISOString(),
        },
      ],
    });
    const child = spawn(
      process.execPath,
      [bin, "runtime-sampler", "--dir", dir],
      {
        env: { ...process.env, UKB_DIR: dir, UKB_AGENT: "tester" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    try {
      const first = await waitForSamples(dir, 1);
      // The snapshot sampler now deliberately excludes DSH; its exact turn
      // history is merged from Session events by readRuntimeSeries instead.
      expect(first[0]?.running).toEqual({});
      const pulse = spawnSync(
        process.execPath,
        [
          bin,
          "board",
          "--json",
          "--brief",
          "--pulse",
          "--project",
          "kanbanplus",
          "--dir",
          dir,
        ],
        { env: { ...process.env, UKB_DIR: dir, UKB_AGENT: "tester" } },
      );
      expect(pulse.status, pulse.stderr.toString()).toBe(0);
      const telemetry = JSON.parse(pulse.stdout.toString()) as {
        runtimeSeries: {
          segments: Array<Array<{ ts: string; running: number }>>;
        };
      };
      // Without a DSH event cache the sampled DSH count remains a valid
      // fallback, so the pulse still carries the live total.
      expect(
        telemetry.runtimeSeries.segments.flat().map((point) => point.running),
      ).toEqual([1, 1]);
      const exited = new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      child.kill("SIGTERM");
      expect(await exited).toEqual({ code: 0, signal: null });
      // The process owns the sampler timer. A clean exit is the lifecycle
      // invariant: no orphan interval can keep appending after plugin unload.
      expect(readRuntimeHistory(dir)).toEqual(first);
      expect(stderr).toBe("");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

async function waitForSamples(dir: string, count: number) {
  const deadline = Date.now() + 10_000;
  return new Promise<ReturnType<typeof readRuntimeHistory>>(
    (resolve, reject) => {
      const check = () => {
        const samples = readRuntimeHistory(dir);
        if (samples.length >= count) return resolve(samples);
        if (Date.now() >= deadline) {
          return reject(
            new Error(`runtime sampler did not write ${count} sample(s)`),
          );
        }
        setTimeout(check, 25);
      };
      check();
    },
  );
}
