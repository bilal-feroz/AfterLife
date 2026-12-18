// The Morning Report never invents a number: every number in its text must
// appear in the night's facts. numbersIn finds the numbers a text states and
// factNumbers collects every number the facts hold, so a test, and the voice
// pass, can check one against the other.
//
// What counts as a number of the facts:
// - every numeric value; for a field whose name ends in `Cents`, the same
//   amount in dollars too (`9998` cents allows `99.98`), as the report prints dollars;
// - for a field whose name ends in `usd`, the amount to the cent (`0.4213`
//   allows `0.42`), and for an amount above zero and below a cent, the cent it
//   is under (`0.01`), as the report prints model costs that way;
// - every number written in a text or a field name (`2026-12-18T00:05:00.000Z`
//   allows `2026`, `12`, `18`, `00` and `05`);
// - every number an ISO time shows in the report's time zone (in Asia/Kolkata,
//   `2026-12-17T21:00:00.000Z` also allows `02` and `30`, and the zone's
//   offset `5` and `30`), as the report shows times in that zone;
// - the length of every list, as a count of listed things is not invented.

import { isObject } from "../surgeon/support.ts";
import { CENT_USD } from "./text.ts";
import { DEFAULT_TIME_ZONE, localTimeNumbers } from "./time.ts";

const DECIMAL = /\d+(?:\.\d+)?/g;
const WHOLE = /\d+/g;
const CENTS_FIELD = /cents$/i;
const USD_FIELD = /usd$/i;

type Collector = { found: Set<number>; timeZone: string };

/** The numbers `text` states, as written: `$99.98 at 00:05` gives `99.98`, `00` and `05`. */
export function numbersIn(text: string): string[] {
  return text.match(DECIMAL) ?? [];
}

function addTokens(tokens: readonly string[], found: Set<number>): void {
  for (const token of tokens) {
    found.add(Number(token));
  }
}

function addText(text: string, into: Collector): void {
  addTokens([...numbersIn(text), ...(text.match(WHOLE) ?? [])], into.found);
  addTokens(localTimeNumbers(text, into.timeZone), into.found);
}

function addNumber(value: number, field: string | undefined, found: Set<number>): void {
  if (!Number.isFinite(value)) {
    return;
  }
  const amount = Math.abs(value);
  found.add(amount);
  if (field !== undefined && CENTS_FIELD.test(field)) {
    found.add(Number((amount / 100).toFixed(2)));
  }
  if (field !== undefined && USD_FIELD.test(field)) {
    found.add(Number(amount.toFixed(2)));
    if (amount > 0 && amount < CENT_USD) {
      found.add(CENT_USD);
    }
  }
}

function collect(value: unknown, field: string | undefined, into: Collector): void {
  if (typeof value === "number") {
    addNumber(value, field, into.found);
  } else if (typeof value === "string") {
    addText(value, into);
  } else if (Array.isArray(value)) {
    into.found.add(value.length);
    for (const item of value) {
      collect(item, field, into);
    }
  } else if (isObject(value)) {
    for (const [name, item] of Object.entries(value)) {
      addText(name, into);
      collect(item, name, into);
    }
  }
}

/** Every number the facts hold, by value, with their times read in `timeZone` (default UTC). */
export function factNumbers(facts: unknown, timeZone: string = DEFAULT_TIME_ZONE): Set<number> {
  const into: Collector = { found: new Set<number>(), timeZone };
  collect(facts, undefined, into);
  return into.found;
}

/**
 * The numbers in `text` that do not appear in `facts`, each once, in order,
 * with the facts' times read in `timeZone` (default UTC). Empty means nothing
 * was invented.
 */
export function unsupportedNumbers(text: string, facts: unknown, timeZone: string = DEFAULT_TIME_ZONE): string[] {
  const known = factNumbers(facts, timeZone);
  return [...new Set(numbersIn(text))].filter((token) => !known.has(Number(token)));
}
