// Small text helpers the Night Clerk's facts and renderers share.

export { escapeHtml, formatDollars as dollars } from "../../chaos/matrix-report.ts";

/** `1 order`, `2 orders`. */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The smallest amount `usd` prints as itself: below it, above zero, is `under $0.01`. */
export const CENT_USD = 0.01;

/** A model cost as the report shows it: `$0.42`, or `under $0.01` for an amount above zero and below a cent. */
export function usd(amount: number): string {
  return amount > 0 && amount < CENT_USD ? `under $${CENT_USD.toFixed(2)}` : `$${amount.toFixed(2)}`;
}

/** A dollar amount rounded to the micro-dollar, as Tirion reports cost, so sums carry no float noise. */
export function roundUsd(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

/** The last folder and the name of a path, with forward slashes: `morning/manifest-2026-12-18.json`. */
export function shortPath(path: string): string {
  return path
    .split(/[\\/]+/)
    .filter((part) => part !== "")
    .slice(-2)
    .join("/");
}

/** Orders text by code unit, the same on every machine. */
export function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}
