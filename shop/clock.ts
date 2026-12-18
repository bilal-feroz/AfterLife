// The shop's single source of "now". Tests swap the clock with setClock and
// restore it with resetClock, so timestamps are deterministic.

export type Clock = () => Date;

const systemClock: Clock = () => new Date();

let currentClock: Clock = systemClock;

/** The current time as an ISO 8601 string. */
export function now(): string {
  return currentClock().toISOString();
}

/** Replace the clock, for tests. */
export function setClock(clock: Clock): void {
  currentClock = clock;
}

/** Go back to the system clock. */
export function resetClock(): void {
  currentClock = systemClock;
}

/** A clock frozen at the given instant. */
export function fixedClock(iso: string): Clock {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) {
    throw new RangeError(`not a valid time: ${iso}`);
  }
  return () => new Date(instant);
}
