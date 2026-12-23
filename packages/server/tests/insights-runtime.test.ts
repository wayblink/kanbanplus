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
      live: {
        source: string;
        activeAgents: number;
        runningAgents: number;
        sources: string[];
        updatedAt: string;
        expiresAt: string;
        ttlMs: number;
        runtimeState: string;
      };
    };
    expect(body.live).toMatchObject({
      source: "runtime",
      activeAgents: 2,
      runningAgents: 2,
      sources: ["claude-code", "codex"],
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      ttlMs: 60_000,
      runtimeState: "ok",
    });
  });

  it("keeps the newest update time but expires at the earliest writer's deadline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kp-insights-runtime-"));
    dirs.push(dir);
    const now = new Date();
    const piAt = new Date(now.getTime() - 59_000);
    for (const [writerId, source, updatedAt] of [
      ["pi-session", "pi", piAt],
      ["codex-session", "codex", now],
    ] as const) {
      writeRuntimeAgentSnapshot(dir, {
        schemaVersion: 1,
        source,
        writerId,
        updatedAt: updatedAt.toISOString(),
        agents: [
          {
            agentId: "main",
            model: "openai/gpt-5",
            cwd: dir,
            kind: "main",
            status: "running",
            updatedAt: updatedAt.toISOString(),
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
      live: { updatedAt: string; expiresAt: string; ttlMs: number };
    };
    expect(body.live.updatedAt).toBe(now.toISOString());
    expect(body.live.expiresAt).toBe(
      new Date(piAt.getTime() + 60_000).toISOString(),
    );
    expect(Date.parse(body.live.expiresAt)).toBeLessThan(
      Date.parse(body.live.updatedAt) + body.live.ttlMs,
    );
  });

  it("keeps same-id agents from different sources through the API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kp-insights-runtime-"));
    dirs.push(dir);
    const now = new Date();
    for (const [writerId, source, model] of [
      ["codex-session", "codex", "openai/gpt-5"],
      ["claude-session", "claude-code", "anthropic/claude"],
    ] as const) {
      writeRuntimeAgentSnapshot(dir, {
        schemaVersion: 1,
        source,
        writerId,
        updatedAt: now.toISOString(),
        agents: [
          {
            agentId: "main",
            model,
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
    const body = (await response.json()) as {
      live: { source: string; activeAgents: number; runningAgents: number };
    };
    expect(body.live).toMatchObject({
      source: "runtime",
      activeAgents: 2,
      runningAgents: 2,
    });
  });

  it("distinguishes a valid empty runtime snapshot from a missing snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kp-insights-runtime-"));
    dirs.push(dir);
    const server = await startServer({ dir, token: "test-token" });
    running.push(server);
    const created = await fetch(
      `http://127.0.0.1:${server.port}/api/cards?token=test-token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "fallback card" }),
      },
    );
    expect(created.status).toBe(201);
    const insights = async () => {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/insights?token=test-token`,
      );
      return (await response.json()) as {
        live: {
          source: string;
          activeAgents: number;
          runningAgents: number;
          sources?: string[];
          updatedAt?: string | null;
          expiresAt?: string | null;
          ttlMs?: number;
          runtimeState?: string;
        };
      };
    };
    expect((await insights()).live).toMatchObject({
      source: "board",
      activeAgents: 0,
    });
    expect((await insights()).live.updatedAt).toBeUndefined();
    expect((await insights()).live.expiresAt).toBeUndefined();
    const emptyWrittenAt = new Date().toISOString();
    writeRuntimeAgentSnapshot(dir, {
      schemaVersion: 1,
      source: "pi",
      writerId: "empty-pi",
      updatedAt: emptyWrittenAt,
      agents: [],
    });
    expect((await insights()).live).toMatchObject({
      source: "runtime",
      activeAgents: 0,
      runningAgents: 0,
      sources: ["pi"],
      updatedAt: emptyWrittenAt,
      expiresAt: new Date(Date.parse(emptyWrittenAt) + 60_000).toISOString(),
      ttlMs: 60_000,
      runtimeState: "empty",
    });
  });
});
