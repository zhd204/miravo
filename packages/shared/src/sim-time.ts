/**
 * Maps deterministic simulation time (seconds) to **sim-anchored** Unix epoch milliseconds.
 *
 * This is **not** “true” global wall time from NTP. It is the wall-clock instant when the
 * engine started, plus elapsed simulation seconds. Paused or time-scaled runs do not track
 * a wall clock. A new run uses a new anchor — raw ms are not comparable across restarts.
 *
 * @param engineStartedAtMs  `Date.now()` (or injectable clock) captured when the engine's scheduler started.
 * @param simTimestampSeconds  UNS `timestamp` — simulation time in seconds.
 */
export function simSecondsToEpochMs(
  engineStartedAtMs: number,
  simTimestampSeconds: number,
): number {
  return engineStartedAtMs + simTimestampSeconds * 1000;
}

/**
 * Resolves a potentially-null engine anchor before mapping sim seconds to epoch ms.
 *
 * Protocol adapters store `engineStartedAtMs` as `number | null` (null before `start()`).
 * This function encapsulates the fallback so each adapter doesn't duplicate it.
 *
 * @param engineStartedAtMs  Engine anchor from `tick:complete`, or null if not yet started.
 * @param simTimestampSeconds  UNS `timestamp` — simulation time in seconds.
 * @param fallbackNowMs  Clock function used when anchor is null (defensive; should not happen in normal flow).
 */
export function resolveSimEpochMs(
  engineStartedAtMs: number | null,
  simTimestampSeconds: number,
  fallbackNowMs: () => number,
): number {
  return simSecondsToEpochMs(engineStartedAtMs ?? fallbackNowMs(), simTimestampSeconds);
}
