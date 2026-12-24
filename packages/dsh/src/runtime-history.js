/**
 * Keep the shared CLI runtime-history sampler alive for this plugin instance.
 * Sampling itself lives in the CLI/server, not in the browser bundle: this
 * module only owns the child process and makes unload deterministic.
 */

import { spawn } from "node:child_process";

export const RUNTIME_HISTORY_INTERVAL_MS = 30_000;

/**
 * @param {{
 *   cli: import("./resolve.js").UkbCommand | null,
 *   env?: NodeJS.ProcessEnv,
 *   remote?: () => string | null,
 *   logger?: { warn?: (message: string) => void } | null,
 *   spawnProcess?: typeof spawn,
 *   setInterval?: typeof setInterval,
 *   clearInterval?: typeof clearInterval,
 * }} options
 */
export function createDshRuntimeHistorySampler(options) {
  const spawnProcess = options.spawnProcess ?? spawn;
  const schedule = options.setInterval ?? setInterval;
  const unschedule = options.clearInterval ?? clearInterval;
  const env = options.env ?? process.env;
  let child = null;
  let timer = null;
  let started = false;
  let disposed = false;
  let warned = false;

  const warn = (message) => {
    if (warned) return;
    warned = true;
    try {
      options.logger?.warn?.(`[ukb] runtime history sampler ${message}`);
    } catch {
      // Telemetry must never take down the board plugin.
    }
  };

  const launch = () => {
    if (disposed || child !== null || options.cli === null) return;
    try {
      if ((options.remote?.() ?? null) !== null) return;
    } catch (error) {
      warn(
        `could not resolve the board: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    const cli = options.cli;
    try {
      const processHandle = spawnProcess(
        cli.command,
        [...cli.prefix, "runtime-sampler"],
        {
          env: { ...env, ...cli.env, UKB_AGENT_TYPE: "agent" },
          stdio: "ignore",
        },
      );
      child = processHandle;
      processHandle.once("error", () => {
        if (child === processHandle) child = null;
        warn("failed to start; running-agent history will remain unavailable");
      });
      processHandle.once("close", (code, signal) => {
        if (child === processHandle) child = null;
        if (!disposed && (code !== 0 || signal !== null)) {
          warn(
            `stopped unexpectedly (code=${code}, signal=${signal}); retrying next interval`,
          );
        }
      });
    } catch (error) {
      child = null;
      warn(
        `failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return {
    start() {
      if (started || disposed) return;
      started = true;
      launch();
      timer = schedule(launch, RUNTIME_HISTORY_INTERVAL_MS);
      timer.unref?.();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer !== null) unschedule(timer);
      timer = null;
      const current = child;
      child = null;
      if (current !== null) {
        try {
          current.kill("SIGTERM");
        } catch {
          // It may already have exited between the close event and unload.
        }
      }
    },
  };
}
