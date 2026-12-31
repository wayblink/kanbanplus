/**
 * board-cache.js — short-lived memo + single-flight for `board --pulse` reads.
 *
 * The sidebar board and the cockpit poll on two independent 20-second clocks,
 * and both land on the same host read. Every miss spawns `kb board --pulse`,
 * which replays the whole event log and re-aggregates a day of telemetry. Two
 * small guards keep a busy board from paying for the same replay twice:
 *
 * - an in-flight promise per key: concurrent readers share one CLI run;
 * - a short TTL per key: a reopen right after a load reuses the answer, while
 *   the 20-second poll still refreshes (the TTL stays well below the poll so
 *   the cockpit never serves an old answer where it used to refetch).
 *
 * A write through the host's own tool invalidates the memo so the next read
 * reflects it immediately.
 */

export const BOARD_CACHE_TTL_MS = 8_000;
const MAX_ENTRIES = 16;

/**
 * @template T
 * @param {{ ttlMs?: number, now?: () => number }} [options]
 */
export function createBoardCache(options = {}) {
  const ttlMs = options.ttlMs ?? BOARD_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  /** @type {Map<string, { at: number, value: unknown }>} */
  const entries = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const inflight = new Map();

  return {
    /**
     * Return the memoized answer for `key`, join an in-flight load, or run
     * `load` once. A rejected load is never memoized and never leaves a stuck
     * in-flight entry.
     *
     * @template T
     * @param {string} key
     * @param {() => Promise<T>} load
     * @returns {Promise<T>}
     */
    async read(key, load) {
      const hit = entries.get(key);
      if (hit !== undefined && now() - hit.at < ttlMs) {
        return /** @type {T} */ (hit.value);
      }
      const pending = inflight.get(key);
      if (pending !== undefined) return /** @type {Promise<T>} */ (pending);

      const request = (async () => {
        const value = await load();
        entries.delete(key);
        entries.set(key, { at: now(), value });
        while (entries.size > MAX_ENTRIES) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
        return value;
      })();
      inflight.set(key, request);
      try {
        return await request;
      } finally {
        if (inflight.get(key) === request) inflight.delete(key);
      }
    },

    /** Drop every memoized answer; in-flight loads finish normally. */
    invalidate() {
      entries.clear();
    },
  };
}
