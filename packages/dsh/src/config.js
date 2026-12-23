/**
 * config.js — the parts of `~/.config/ukb/config.json` the bundle reads itself.
 *
 * The bundle never reimplements the CLI, so the file it reads here is only the
 * context a browser half cannot get on its own: who the board belongs to (the
 * panel's "Mine" filter) and whether the CLI is pointed at a remote board (the
 * Full board button then opens that server instead of starting a local one).
 * Everything that changes the board stays a CLI call.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * Expand a leading `~` / `~/`, mirroring `packages/config/src/index.ts`.
 * A `~user` form is left alone, like the shell.
 *
 * @param {string} value
 * @param {string} home
 * @returns {string}
 */
function expandHome(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

/**
 * `<XDG_CONFIG_HOME or ~/.config>/ukb/config.json` — the same file the CLI,
 * the MCP server, `ukb web` and the Pi panel read.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function ukbConfigPath(env = process.env) {
  const home = env.HOME?.trim() || homedir();
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg !== undefined && xdg !== "") {
    const expanded = expandHome(xdg, home);
    if (isAbsolute(expanded)) {
      return join(expanded, "ukb", "config.json");
    }
  }
  return join(home, ".config", "ukb", "config.json");
}

/**
 * The parsed config, or `{}` when the file is missing or unreadable. A broken
 * config must not break the panel: the CLI reports its own problems with it.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ owner?: string, server?: string } & Record<string, unknown>}
 */
export function readUkbConfig(env = process.env) {
  try {
    const raw = JSON.parse(readFileSync(ukbConfigPath(env), "utf8"));
    return raw !== null && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}
