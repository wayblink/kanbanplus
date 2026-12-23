import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startServer, type RunningServer } from "../src/server.js";
import { writeRuntimeAgentSnapshot } from "@wayblink/kanbanplus-telemetry";

const running: RunningServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    running.splice(0).map((server) => server.close().catch(() => undefined)),
  );
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GET /api/insights runtime snapshots", () => {
  it("merges two harness writers and reports a neutral runtime source", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kp-insights-runtime-"));
    dirs.push(dir);
    const now = new Date();
    for (const [writerId, source, agentId] of [
      ["codex-session", "codex", "codex-agent"],
      ["claude-session", "claude-code", "claude-agent"],
    ] as const) {
      writeRuntimeAgentSnapshot(dir, {
        schemaVersion: 1,
        source,
        writerId,
        updatedAt: now.toISOString(),
        agents: [
          {
            agentId,
            model: "openai/gpt-5",
            cwd: dir,
            kind: "main",
            status: "running",
            updatedAt: now.toISOString(),
          },
        ],
      });
    }

    const server = await startServer({ dir, token: "test-token" });
    running.push(server);
    const response = await fetch(
      `http://127.0.0.1:${server.port}/api/insights?token=test-token`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      live: { source: string; activeAgents: number; runningAgents: number };
    };
    expect(body.live).toMatchObject({
      source: "runtime",
      activeAgents: 2,
      runningAgents: 2,
    });
  });
});
