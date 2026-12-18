// Which night a moment belongs to. One rule, used by everything that tags or
// reads the night's lines: the scheduler's sweep cycles, night-shift's own
// lines and the Night Clerk.
//
// The night named N runs at NIGHT_AT (`HH:MM` UTC, default 02:00) on the UTC
// date N, and reports the shift that just ended. A moment belongs to the night
// whose run comes next after it, so the night named N covers
//
//   [NIGHT_AT on N-1, NIGHT_AT on N)
//
// With the default, 03:00 UTC on Dec 19 and 01:00 UTC on Dec 20 both belong to
// the night of Dec 20, whose report is written at 02:00 UTC on Dec 20.

import { readText, type Env } from "../services/kit/service.ts";

/** When the night window opens each day, `HH:MM` in UTC. */
export const NIGHT_AT_ENV = "NIGHT_AT";
export const DEFAULT_NIGHT_AT = "02:00";
export const DAY_MS = 24 * 60 * 60_000;

const NIGHT_AT_TEXT = /^(\d{2}):(\d{2})$/;

/** `HH:MM` (UTC) as milliseconds after midnight. Anything else throws. */
export function parseNightAt(text: string): number {
  const match = NIGHT_AT_TEXT.exec(text.trim());
  const hours = Number(match?.[1]);
  const minutes = Number(match?.[2]);
  if (match === null || hours > 23 || minutes > 59) {
    throw new RangeError(`${NIGHT_AT_ENV} must be HH:MM in UTC, such as 02:00, got ${text}`);
  }
  return (hours * 60 + minutes) * 60_000;
}

/** DEFAULT_NIGHT_AT in milliseconds after midnight. */
export const DEFAULT_NIGHT_AT_MS = parseNightAt(DEFAULT_NIGHT_AT);

/** NIGHT_AT from the environment, else 02:00, in milliseconds after midnight UTC. */
export function nightAtMsFromEnv(env: Env): number {
  return parseNightAt(readText(env, NIGHT_AT_ENV, DEFAULT_NIGHT_AT));
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The night `at` belongs to, `YYYY-MM-DD`: the one whose run comes next after
 * it. At or after NIGHT_AT that is tomorrow's UTC date, before it today's.
 * `at` is epoch milliseconds or an ISO time; undefined when it is not a time.
 */
export function nightOfTime(at: number | string, nightAtMs: number = DEFAULT_NIGHT_AT_MS): string | undefined {
  const ms = typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(ms)) {
    return undefined;
  }
  const sinceMidnight = ms - Math.floor(ms / DAY_MS) * DAY_MS;
  return utcDate(sinceMidnight < nightAtMs ? ms : ms + DAY_MS);
}

/** The night `at` belongs to, like nightOfTime, for a time known to be valid; anything else throws. */
export function requireNightOfTime(at: number | string, nightAtMs: number = DEFAULT_NIGHT_AT_MS): string {
  const night = nightOfTime(at, nightAtMs);
  if (night === undefined) {
    throw new RangeError(`not a time: ${String(at)}`);
  }
  return night;
}

/** The moment the night named `night` starts covering: NIGHT_AT on the day before it, as epoch milliseconds. */
export function nightWindowStart(night: string, nightAtMs: number = DEFAULT_NIGHT_AT_MS): number {
  return Date.parse(`${night}T00:00:00.000Z`) - DAY_MS + nightAtMs;
}
