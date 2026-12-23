#!/usr/bin/env node
/**
 * typecheck.mjs — put the Pi host's types where `tsconfig.json` looks for them,
 * then run tsc over `extensions/`.
 *
 * The extension cannot carry the host packages as dependencies. They are
 * `peerDependencies: "*"` supplied by Pi at runtime, and installing them would
 * drag the provider SDKs into every clone and every CI run just to read some
 * `.d.ts` files. But without them tsc has nothing to check against, and
 * `index.ts` / `overlay.ts` sat outside every tsconfig until they drifted from
 * the host's real `AgentToolResult` (card #2927).
 *
 * So the types are materialised into `packages/pi/.host-types/` (gitignored) at
 * check time, from whichever source is cheapest and most honest:
 *
 *   1. `PI_HOST_DIR` — an explicit install root, for a CI image or an odd layout.
 *   2. The Pi that is actually installed on this machine (`npm root -g`, then
 *      the `pi` binary's own root). This is the point of the whole exercise:
 *      **compile against the host you run**, so a Pi upgrade shows up as a type
 *      error instead of as a runtime surprise.
 *   3. `npm install` of the pinned `HOST_VERSION` into `.host-types/`, which is
 *      what a CI runner without Pi does. Cached by `actions/cache` in CI, and
 *      by npm's own cache locally.
 *
 * The version in use is printed either way — a green check against an old host
 * should be visible as such rather than assumed. A partial or failed host
 * preparation exits non-zero; it never turns into a green check over nothing.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const here = dirname(scriptPath);
const packageRoot = resolve(here, "..");
const repoRoot = resolve(packageRoot, "../..");
const hostDir = join(packageRoot, ".host-types");
const hostModules = join(hostDir, "node_modules");

/**
 * The version CI compiles against.
 *
 * Bump it together with the Pi you actually run; a machine with Pi installed is
 * checked against *that* version (see `locateInstalledHost`), so this pin is the
 * floor — what a runner with no Pi on it falls back to.
 */
export const HOST_VERSION = "1.7.0";

/** The modules `extensions/` imports, and where each lives inside a Pi install. */
export const HOST_PACKAGES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-ai",
  "typebox",
];

export function packageVersion(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
}

/** A directory that holds an installed `@earendil-works/pi-coding-agent`. */
function looksLikeHost(root) {
  return existsSync(join(root, "@earendil-works/pi-coding-agent/package.json"));
}

function globalNodeModules() {
  try {
    // `--loglevel=error` because pnpm forwards its own settings as `npm_config_*`
    // env vars, and npm warns about each one it does not recognise. Those
    // warnings are about pnpm's environment, not about this check.
    return execFileSync("npm", ["root", "-g", "--loglevel=error"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The Pi this machine actually runs, if it can be found.
 *
 * `npm root -g` first because it is one cheap call; then the `pi` binary's own
 * path, because Homebrew and pnpm layouts do not always land where npm says.
 */
function locateInstalledHost() {
  const fromEnv = process.env.PI_HOST_DIR;
  if (fromEnv) {
    const dir = resolve(fromEnv);
    if (looksLikeHost(dir)) return { dir, source: "PI_HOST_DIR" };
    console.warn(
      `pi typecheck: PI_HOST_DIR=${fromEnv} has no @earendil-works/pi-coding-agent; ignoring it`,
    );
  }

  const candidates = [];
  const npmRoot = globalNodeModules();
  if (npmRoot) candidates.push(npmRoot);

  try {
    const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
    if (piBin) {
      // <prefix>/bin/pi -> <prefix>/lib/node_modules
      const prefix = resolve(dirname(piBin), "..");
      candidates.push(join(prefix, "lib/node_modules"));
    }
  } catch {
    // No `pi` on PATH: this is a runner without Pi, which is the npm path below.
  }

  for (const candidate of candidates) {
    if (looksLikeHost(candidate)) return { dir: candidate, source: candidate };
  }
  return null;
}

/**
 * Where one host package sits inside `hostRoot`. npm hoists siblings to the
 * top-level `node_modules`, while a globally installed Pi nests them; pnpm
 * layouts can nest a dependency under any of the packages we link.
 */
export function hostPackageDir(hostRoot, name) {
  const candidates = [
    join(hostRoot, name),
    join(hostRoot, "@earendil-works/pi-coding-agent/node_modules", name),
    join(hostRoot, "@earendil-works/pi-tui/node_modules", name),
    join(hostRoot, "@earendil-works/pi-ai/node_modules", name),
  ];
  return (
    candidates.find((dir) => existsSync(join(dir, "package.json"))) ?? null
  );
}

/** Host packages that cannot be found under `hostRoot`. */
export function missingHostPackages(hostRoot) {
  return HOST_PACKAGES.filter(
    (name) => hostPackageDir(hostRoot, name) === null,
  );
}

/**
 * Link the host packages into `modulesDir`, or return why the host is unusable.
 * A partial host is worse than none: the check would run against silently
 * missing types and pass, so an incomplete host is rejected before any link is
 * replaced.
 */
export function linkFrom(hostRoot, modulesDir = hostModules) {
  const missing = missingHostPackages(hostRoot);
  if (missing.length > 0) {
    return `incomplete host at ${hostRoot} (missing ${missing.join(", ")})`;
  }

  // Clear what a previous run left behind: links from another Pi, or a pinned
  // npm install of a different version.
  rmSync(join(modulesDir, "@earendil-works"), {
    recursive: true,
    force: true,
  });
  rmSync(join(modulesDir, "typebox"), { recursive: true, force: true });

  for (const name of HOST_PACKAGES) {
    const target = hostPackageDir(hostRoot, name);
    const link = join(modulesDir, name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, "dir");
  }
  return null;
}

function installPinnedHost() {
  // Drop stale links before npm writes the pinned set; otherwise npm can leave
  // symlinks from another host in place.
  rmSync(join(hostModules, "@earendil-works"), {
    recursive: true,
    force: true,
  });
  rmSync(join(hostModules, "typebox"), { recursive: true, force: true });
  mkdirSync(hostDir, { recursive: true });
  writeFileSync(
    join(hostDir, "package.json"),
    `${JSON.stringify(
      {
        name: "pi-host-types",
        private: true,
        description:
          "Throwaway install of the Pi host, only so tsc can read its .d.ts files. Gitignored.",
        version: "0.0.0",
      },
      null,
      2,
    )}\n`,
  );
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      hostDir,
      "--no-save",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      `@earendil-works/pi-coding-agent@${HOST_VERSION}`,
    ],
    { stdio: "inherit" },
  );
}

function ensureHostTypes() {
  const installed = locateInstalledHost();
  if (installed) {
    const problem = linkFrom(installed.dir);
    if (problem === null) {
      return {
        version: packageVersion(
          join(installed.dir, "@earendil-works/pi-coding-agent"),
        ),
        how: `linked from ${installed.dir} (${installed.source})`,
      };
    }
    console.warn(
      `pi typecheck: ${problem}; installing @${HOST_VERSION} instead`,
    );
  }

  // Reuse the pinned install only when it is the pinned version; otherwise the
  // result would describe a host this repo never claimed to support.
  const pinnedDir = join(hostModules, "@earendil-works/pi-coding-agent");
  if (
    packageVersion(pinnedDir) !== HOST_VERSION ||
    missingHostPackages(hostModules).length > 0
  ) {
    installPinnedHost();
  }
  const missing = missingHostPackages(hostModules);
  if (missing.length > 0) {
    throw new Error(
      `installed @${HOST_VERSION} is missing ${missing.join(", ")}`,
    );
  }
  return {
    version: packageVersion(pinnedDir),
    how: `installed @${HOST_VERSION} into packages/pi/.host-types`,
  };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function main() {
  let info;
  try {
    info = ensureHostTypes();
  } catch (error) {
    console.error(
      `pi typecheck: cannot prepare the Pi host types: ${errorMessage(error)}`,
    );
    process.exit(1);
  }

  if (info.version !== HOST_VERSION) {
    console.log(
      `pi typecheck: compiled against Pi ${info.version}, ${info.how} — the CI pin is ${HOST_VERSION}`,
    );
  } else {
    console.log(`pi typecheck: Pi ${info.version}, ${info.how}`);
  }

  const tsc = join(repoRoot, "node_modules/typescript/bin/tsc");
  try {
    execFileSync(
      process.execPath,
      [tsc, "-p", join(packageRoot, "tsconfig.json")],
      { stdio: "inherit" },
    );
  } catch (error) {
    // tsc already printed the errors; only a failure to start it is silent.
    if (typeof error?.status !== "number") {
      console.error(`pi typecheck: cannot run tsc: ${errorMessage(error)}`);
    }
    process.exit(error?.status ? error.status : 1);
  }
}

function isMain() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(scriptPath);
  } catch {
    return false;
  }
}

if (isMain()) main();
