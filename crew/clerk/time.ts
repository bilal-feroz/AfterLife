// How the Morning Report shows a time: hours and minutes in the report's time
// zone (MORNING_REPORT_TZ, else AFTERLIFE_TZ, an IANA name, default UTC) with the zone's short
// name, such as `02:30 IST`. The facts keep ISO times; renderers format them
// through this module, and the number check reads the same local times, so a
// time shown in the report's zone is not taken for an invented number.

import { nonEmpty, type Env } from "../surgeon/support.ts";

export const TIME_ZONE_ENV = "MORNING_REPORT_TZ";
/** The crew's one zone for the times people read: the night-shift log's clock, and the report's unless MORNING_REPORT_TZ says otherwise. */
export const AFTERLIFE_TZ_ENV = "AFTERLIFE_TZ";
export const DEFAULT_TIME_ZONE = "UTC";

/** Formats the local hour, minute and date, and gives the GMT offset when a zone has no English abbreviation. */
const BASE_LOCALE = "en-US";
/**
 * English locales tried in turn for a zone's abbreviation. CLDR gives most
 * zones a short name only in the locales where they are used: `IST` for
 * Asia/Kolkata comes from en-IN, `BST` from en-GB, `EST` from en-US.
 */
const NAME_LOCALES: readonly string[] = [BASE_LOCALE, "en-GB", "en-IN", "en-AU", "en-CA", "en-NZ", "en-IE", "en-ZA", "en-SG"];
const ABBREVIATION = /^[A-Za-z]{2,6}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DIGITS = /\d+/g;

function isTimeZone(name: string): boolean {
  try {
    return new Intl.DateTimeFormat(BASE_LOCALE, { timeZone: name }).resolvedOptions().timeZone !== "";
  } catch {
    // Intl throws a RangeError for a zone it does not know.
    return false;
  }
}

/** `name` when Intl knows it as a time zone, else a RangeError naming `variable` (default MORNING_REPORT_TZ). */
export function requireTimeZone(name: string, variable: string = TIME_ZONE_ENV): string {
  if (!isTimeZone(name)) {
    throw new RangeError(`${variable} must be an IANA time zone such as Asia/Kolkata, got ${name}`);
  }
  return name;
}

/** The crew's time zone: AFTERLIFE_TZ, else UTC. A zone Intl does not know throws. */
export function afterlifeTimeZone(env: Env): string {
  return requireTimeZone(nonEmpty(env[AFTERLIFE_TZ_ENV]) ?? DEFAULT_TIME_ZONE, AFTERLIFE_TZ_ENV);
}

/** The report's time zone: MORNING_REPORT_TZ, else AFTERLIFE_TZ, else UTC. A zone Intl does not know throws. */
export function timeZoneFrom(env: Env): string {
  const report = nonEmpty(env[TIME_ZONE_ENV]);
  return report === undefined ? afterlifeTimeZone(env) : requireTimeZone(report);
}

/** The instant an ISO time names, or undefined for any other text. */
export function isoInstant(at: string): Date | undefined {
  if (!ISO_TIME.test(at)) {
    return undefined;
  }
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function partOf(parts: readonly Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((part) => part.type === type)?.value ?? "";
}

function nameIn(locale: string, date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" }).formatToParts(date);
  return partOf(parts, "timeZoneName");
}

/** The zone's short name at `date`: the first English abbreviation CLDR has for it (IST, EST, UTC), else its GMT offset. */
export function zoneName(date: Date, timeZone: string): string {
  for (const locale of NAME_LOCALES) {
    const name = nameIn(locale, date, timeZone);
    if (ABBREVIATION.test(name)) {
      return name;
    }
  }
  const offset = nameIn(BASE_LOCALE, date, timeZone);
  return offset === "" ? timeZone : offset;
}

function localParts(date: Date, timeZone: string): Intl.DateTimeFormatPart[] {
  return new Intl.DateTimeFormat(BASE_LOCALE, {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(date);
}

/** `02:30 IST` for an ISO time shown in `timeZone` (default UTC); any other text as it is. */
export function clockTime(at: string, timeZone: string = DEFAULT_TIME_ZONE): string {
  const date = isoInstant(at);
  if (date === undefined) {
    return at;
  }
  const parts = localParts(date, timeZone);
  return `${partOf(parts, "hour")}:${partOf(parts, "minute")} ${zoneName(date, timeZone)}`;
}

/**
 * Every number an ISO time shows in `timeZone`: its local year, month, day,
 * hour and minute, and those of the zone's GMT offset. Empty for any other text.
 */
export function localTimeNumbers(at: string, timeZone: string): string[] {
  const date = isoInstant(at);
  if (date === undefined) {
    return [];
  }
  const text = localParts(date, timeZone)
    .map((part) => part.value)
    .join(" ");
  return text.match(DIGITS) ?? [];
}
