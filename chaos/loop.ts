// What every long-running chaos loop shares: a clock that tests can replace,
// so a loop that waits 45 minutes between rounds runs in milliseconds under
// test, and waits that end early when the loop's stop signal aborts.

import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";

/** A loop's source of time. */
export type LoopClock = {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Wait `ms`. Resolves true when the time is up, false when `signal` aborts first or already has. */
  sleep(ms: number, signal?: AbortSignal): Promise<boolean>;
};

/** A virtual clock, and every wait a loop asked it for, in order. */
export type VirtualClock = LoopClock & { readonly waits: readonly number[] };

/** The real clock. */
export const systemLoopClock: LoopClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    delay(ms, undefined, { signal }).then(
      () => true,
      () => false,
    ),
};

/**
 * A clock for tests: time moves only when a loop sleeps, by exactly what it
 * asked for, and every sleep ends on the next turn of the event loop, so other
 * work (HTTP replies, worker loops) still gets to run in between.
 */
export function virtualClock(startMs = 0): VirtualClock {
  let nowMs = startMs;
  const waits: number[] = [];
  return {
    waits,
    now: () => nowMs,
    sleep: async (ms, signal) => {
      waits.push(ms);
      await nextTurn();
      if (signal?.aborted === true) {
        return false;
      }
      nowMs += ms;
      return true;
    },
  };
}

/** `value` when it is a positive integer; otherwise a RangeError naming the setting. */
export function requirePositiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}
