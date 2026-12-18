// The night shift's log. Every event becomes one line of `runs/night-shift.log`
// in the style of the hackathon's sample,
//
//   03:12:45  coroner  swept the shop: 2 orders in the manifest (RESUME 1, QUARANTINE 1)
//
// that is `HH:MM:SS  <role>  <what happened>`, the clock read in the crew's
// time zone (AFTERLIFE_TZ, an IANA name, default UTC; the Morning Report uses
// it too), and one JSON object on one line of its twin
// `runs/night-shift.jsonl`, with `at` (ISO, UTC), `night`, `role`, `event`,
// `message` and the event's details. The Night Clerk reads the twin
// (crew/clerk/facts.ts reads `at`, `role` and `event`, and the night from
// `night`), so those names stay. Both files are only ever appended to: no
// earlier line is rewritten.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { now as shopNow } from "../shop/clock.ts";
import { EVENTS_FILE } from "./clerk/facts.ts";
import { AFTERLIFE_TZ_ENV, DEFAULT_TIME_ZONE, requireTimeZone } from "./clerk/time.ts";
import { requireNight } from "./coroner/manifest.ts";

/** The human log, in `runs/`. */
export const LOG_FILE = "night-shift.log";
/** Where both logs live under the crew's root. */
export const RUNS_DIR = "runs";

/** Fields every JSON line has; an event's details never replace them. */
export const RESERVED_FIELDS: ReadonlySet<string> = new Set(["at", "night", "role", "event", "message"]);

/** One text line: `HH:MM:SS  <role>  <what happened>`. */
export const TEXT_LINE = /^(\d{2}:\d{2}:\d{2}) {2}(\S+) {2}(\S.*)$/;

export type NightLogPaths = { text: string; json: string };

/** One line of the JSON twin. */
export type NightLogRecord = {
  at: string;
  night: string;
  role: string;
  event: string;
  message: string;
  [detail: string]: unknown;
};

/** Append one event to both logs and return its JSON record. */
export type NightLog = (role: string, event: string, message: string, details?: Record<string, unknown>) => NightLogRecord;

export type NightLogOptions = {
  night: string;
  /** Where the logs live. Default `runs`. */
  dir?: string;
  /** ISO time of each event. Default: the shop's clock. */
  now?: () => string;
  /** The IANA zone the text log's clock is read in (AFTERLIFE_TZ). Default UTC. The JSON keeps ISO UTC. */
  timeZone?: string;
};

/** The two log files inside `dir`. */
export function nightLogPaths(dir: string): NightLogPaths {
  return { text: join(dir, LOG_FILE), json: join(dir, EVENTS_FILE) };
}

function clockPart(parts: readonly Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((part) => part.type === type)?.value ?? "00";
}

/** `HH:MM:SS` of an ISO time, read in `timeZone` (default UTC). Throws for a time that does not parse. */
export function clockTime(at: string, timeZone: string = DEFAULT_TIME_ZONE): string {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) {
    throw new RangeError(`not an ISO time: ${at}`);
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(time));
  return `${clockPart(parts, "hour")}:${clockPart(parts, "minute")}:${clockPart(parts, "second")}`;
}

/** Text on one line: every run of whitespace, newlines included, becomes one space. */
export function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/** A role as one word: whitespace becomes `-`, and an empty role is `crew`. */
export function roleWord(role: string): string {
  const word = oneLine(role).replaceAll(" ", "-");
  return word === "" ? "crew" : word;
}

/**
 * The text line of one event, newline-terminated, its clock read in
 * `timeZone` (default UTC). An empty message falls back to the event's name.
 */
export function textLine(at: string, role: string, message: string, event = "event", timeZone: string = DEFAULT_TIME_ZONE): string {
  const said = oneLine(message);
  return `${clockTime(at, timeZone)}  ${roleWord(role)}  ${said === "" ? oneLine(event) : said}\n`;
}

/** The JSON record of one event: the fixed fields, then every detail that is set and does not clash with them. */
export function jsonRecord(
  at: string,
  night: string,
  role: string,
  event: string,
  message: string,
  details: Record<string, unknown> = {},
): NightLogRecord {
  const extra = Object.entries(details).filter(([key, value]) => !RESERVED_FIELDS.has(key) && value !== undefined);
  return { at, night, role: roleWord(role), event, message: oneLine(message), ...Object.fromEntries(extra) };
}

/** A text line read back, or undefined when the line is not one. */
export function parseTextLine(line: string): { time: string; role: string; message: string } | undefined {
  const match = TEXT_LINE.exec(line);
  return match === null ? undefined : { time: match[1], role: match[2], message: match[3] };
}

/**
 * The night's log: each call appends one line to `night-shift.log` and one to
 * `night-shift.jsonl` in `dir`, creating the folder. Appends only.
 */
export function nightLog(options: NightLogOptions): NightLog {
  const night = requireNight(options.night);
  const dir = options.dir ?? RUNS_DIR;
  const paths = nightLogPaths(dir);
  const now = options.now ?? shopNow;
  const timeZone = requireTimeZone(options.timeZone ?? DEFAULT_TIME_ZONE, AFTERLIFE_TZ_ENV);
  return (role, event, message, details) => {
    const at = now();
    const record = jsonRecord(at, night, role, event, message, details);
    mkdirSync(dir, { recursive: true });
    appendFileSync(paths.text, textLine(at, role, message, event, timeZone));
    appendFileSync(paths.json, `${JSON.stringify(record)}\n`);
    return record;
  };
}
