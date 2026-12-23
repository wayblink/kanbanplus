import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type * as NodeFs from "node:fs";
import {
  RUNTIME_SNAPSHOT_SCHEMA_VERSION,
  readRuntimeAgentsSnapshot,
  runtimeSnapshotPath,
} from "../src/index.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    readdirSync: ((
      path: Parameters<typeof actual.readdirSync>[0],
      options?: Parameters<typeof actual.readdirSync>[1],
    ) => {
      if (
        options !== null &&
        typeof options === "object" &&
        "withFileTypes" in options &&
        options.withFileTypes === true
      ) {
        const entries = actual.readdirSync(path, { withFileTypes: true });
        return entries.map((entry) => ({
          name: entry.name,
          isFile: () => false,
        }));
      }
      return actual.readdirSync(
        path,
        options as Parameters<typeof actual.readdirSync>[1],
      );
    }) as typeof actual.readdirSync,
  };
});

const tempDirs: string[] = [];
const now = new Date("2026-12-23T08:00:00.000Z");

afterEach(() => {
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reads JSON snapshots when directory entries cannot report d_type", () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-runtime-nfs-"));
  tempDirs.push(dir);
  const path = runtimeSnapshotPath(dir, "nfs-writer");
  mkdirSync(join(dir, ".ukb", "runtime-agents"), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: RUNTIME_SNAPSHOT_SCHEMA_VERSION,
      source: "codex",
      writerId: "nfs-writer",
      updatedAt: now.toISOString(),
      agents: [
        {
          agentId: "main",
          model: null,
          cwd: "/work/demo",
          kind: "main",
          status: "running",
          updatedAt: now.toISOString(),
        },
      ],
    }),
    "utf8",
  );

  expect(readRuntimeAgentsSnapshot(dir, now)).toEqual({
    state: "ok",
    sources: ["codex"],
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    ttlMs: 60_000,
    agents: [
      expect.objectContaining({
        id: "main",
        source: "codex",
        status: "running",
      }),
    ],
  });
});
