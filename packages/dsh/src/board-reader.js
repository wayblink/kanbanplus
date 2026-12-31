/**
 * board-reader.js — the host's one door to `kb board --json --brief --pulse`.
 *
 * The sidebar board and the cockpit both read through it; the shared cache
 * (see board-cache.js) turns their two 20-second polls into one CLI run per
 * period instead of one run per poll.
 */

import { createBoardCache } from "./board-cache.js";

/**
 * @param {object} options
 * @param {(argv: readonly string[], signal: AbortSignal | undefined) => Promise<{ code: number, output: string }>} options.invoke
 * @param {() => { owner: string | null, agent: string }} options.identity
 * @param {ReturnType<typeof createBoardCache>} [options.cache]
 */
export function createBoardReader({ invoke, identity, cache }) {
  const memo = cache ?? createBoardCache();

  /**
   * @param {string | null} project
   * @param {string} [timeZone]
   * @param {string} [pulseFrom]
   * @param {string} [pulseTo]
   */
  async function read(project, timeZone = "UTC", pulseFrom, pulseTo) {
    const key = `${project ?? ""}\n${timeZone}\n${pulseFrom ?? ""}\n${pulseTo ?? ""}`;
    return memo.read(key, async () => {
      const argv = [
        "board",
        "--json",
        "--brief",
        "--pulse",
        "--tz",
        timeZone,
        ...(project === null ? [] : ["--project", project]),
        ...(pulseFrom ? ["--pulse-from", pulseFrom] : []),
        ...(pulseTo ? ["--pulse-to", pulseTo] : []),
      ];
      const { code, output } = await invoke(argv, undefined);
      if (code !== 0) throw new Error(output);
      return {
        ...JSON.parse(output),
        identity: identity(),
        generatedAt: new Date().toISOString(),
      };
    });
  }

  return { read, cache: memo };
}
