#!/usr/bin/env node
/**
 * Point this clone's git hooks at the repository's tracked .githooks/ directory.
 *
 *   pnpm hooks:install
 *
 * Idempotent: running it again keeps core.hooksPath = .githooks. The setting
 * lives in this clone's git config, so every worktree of the clone uses it,
 * while other clones keep their own configuration.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (result.error) {
    console.error(`✗ Could not run git: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    console.error(`✗ git ${args.join(" ")} failed: ${detail}`);
    process.exit(result.status ?? 1);
  }
  return result.stdout.trim();
}

const hook = join(ROOT, ".githooks", "pre-push");
if (!existsSync(hook)) {
  console.error(`✗ Missing hook file: ${hook}`);
  process.exit(1);
}

git(["config", "core.hooksPath", ".githooks"]);
const configured = git(["config", "--get", "core.hooksPath"]);
if (configured !== ".githooks") {
  console.error(
    `✗ core.hooksPath is "${configured}" after installation; expected ".githooks".`,
  );
  process.exit(1);
}

console.log("core.hooksPath = .githooks");
console.log(
  "pre-push now runs `pnpm verify` before every git push from this clone (all its worktrees).",
);
console.log(
  "Emergency bypass: git push --no-verify — only with explicit approval; see docs/local-ci.md.",
);
