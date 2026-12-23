#!/usr/bin/env node
/**
 * KanbanPlus local CI — the same checks as .github/workflows/ci.yml, run one
 * after another locally. CI spreads them across three parallel jobs (static,
 * unit, browser); this script keeps a single ordered sequence.
 *
 *   node scripts/verify.mjs           # full run, including browser checks
 *   node scripts/verify.mjs --fast    # skip only the three browser checks
 *
 * Every step prints its title and command. A failed step makes this script
 * exit with that step's own exit code, so a pre-push hook or CI log can tell
 * exactly which gate blocked the run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAST = process.argv.includes("--fast");

/* ------------------------------- preflight ------------------------------ */

function readNodeVersion() {
  const file = join(ROOT, ".nvmrc");
  let wanted;
  try {
    wanted = readFileSync(file, "utf8").trim();
  } catch {
    console.error(`✗ Node preflight failed: cannot read ${file}.`);
    process.exit(1);
  }
  const match = /^v?(\d+)/.exec(wanted);
  if (!match) {
    console.error(
      `✗ Node preflight failed: ${file} does not name a Node version (got "${wanted}").`,
    );
    process.exit(1);
  }
  return { wanted, major: match[1] };
}

const node = readNodeVersion();
const actualNode = process.versions.node;
const actualMajor = actualNode.split(".")[0];
if (actualMajor !== node.major) {
  console.error(
    `✗ Node preflight failed: .nvmrc pins Node ${node.wanted} (major ${node.major}), but this is Node v${actualNode}.`,
  );
  console.error(
    `  Switch to Node ${node.major} first — for example \`nvm use\` / \`fnm use\` (or put a Node ${node.major} binary first on PATH) — then rerun \`pnpm verify\`.`,
  );
  process.exit(1);
}

/* --------------------------------- steps -------------------------------- */

const steps = [
  { title: "Install", command: "pnpm install --frozen-lockfile" },
  { title: "Build", command: "pnpm -r build" },
  { title: "Typecheck", command: "pnpm -r typecheck" },
  { title: "Lint", command: "pnpm lint" },
  { title: "Format check", command: "pnpm format:check" },
  { title: "Unit tests", command: "pnpm test" },
  {
    title: "DSH tests",
    command: "node --test packages/dsh/test/*.test.js",
  },
];

const browserSteps = [
  {
    title: "Browser checks",
    command: "pnpm --filter @wayblink/kanbanplus-web browser-check",
  },
  {
    title: "Drag & drop check",
    command: "pnpm --filter @wayblink/kanbanplus-web drag-check",
  },
  {
    title: "Bulk selection check",
    command: "pnpm --filter @wayblink/kanbanplus-web bulk-check",
  },
];

function playwrightChromium() {
  let executable;
  try {
    const requireFromWeb = createRequire(
      join(ROOT, "packages/web/package.json"),
    );
    executable = requireFromWeb("playwright").chromium.executablePath();
  } catch (error) {
    console.error(
      `\n✗ Browser checks cannot start: could not resolve Playwright's Chromium (${error.message}).`,
    );
    console.error(
      "  Install it once with: pnpm exec playwright install chromium",
    );
    process.exit(1);
  }
  if (!existsSync(executable)) {
    console.error(
      "\n✗ Browser checks cannot start: Playwright's Chromium is not installed at",
    );
    console.error(`  ${executable}`);
    console.error(
      "  Install it once with: pnpm exec playwright install chromium",
    );
    process.exit(1);
  }
  return executable;
}

function runStep(step, index, total, env) {
  console.log(`\n── [${index + 1}/${total}] ${step.title} ──`);
  console.log(`$ ${step.command}`);
  const started = Date.now();
  const result = spawnSync(step.command, {
    cwd: ROOT,
    env,
    stdio: "inherit",
    shell: true,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.error) {
    console.error(
      `\n✗ [${index + 1}/${total}] ${step.title} failed to start: ${result.error.message}`,
    );
    process.exit(1);
  }
  if (result.status !== 0) {
    const reason =
      result.status === null
        ? `signal ${result.signal}`
        : `exit code ${result.status}`;
    console.error(
      `\n✗ [${index + 1}/${total}] ${step.title} failed (${reason}) after ${seconds}s.`,
    );
    console.error(`  Command: ${step.command}`);
    process.exit(result.status ?? 1);
  }
  console.log(`✓ [${index + 1}/${total}] ${step.title} (${seconds}s)`);
}

/* --------------------------------- main --------------------------------- */

const runSteps = FAST ? steps : [...steps, ...browserSteps];
const firstBrowserStep = FAST ? null : browserSteps[0];
const totalStarted = Date.now();

console.log(
  `KanbanPlus verify — ${FAST ? "fast (three browser checks skipped)" : "full (same checks as CI)"}`,
);
console.log(`Node v${actualNode} · .nvmrc ${node.wanted} · ${ROOT}`);

let env = process.env;
for (const [index, step] of runSteps.entries()) {
  if (step === firstBrowserStep) {
    // Always pin CHROME_PATH to Playwright's Chromium — never fall back to a
    // system Chrome the CI runner does not have.
    const chromium = playwrightChromium();
    console.log(`\nUsing Playwright Chromium via CHROME_PATH=${chromium}`);
    env = { ...process.env, CHROME_PATH: chromium };
  }
  runStep(step, index, runSteps.length, env);
}

const totalSeconds = ((Date.now() - totalStarted) / 1000).toFixed(1);
console.log(
  `\n✓ verify${FAST ? " --fast" : ""} passed — ${runSteps.length} steps in ${totalSeconds}s.`,
);
