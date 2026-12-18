// The Resurrector's summary of a night, as the Night Clerk reads it:
// `morning/resurrect-<night>.json` in the ResurrectionFacts shape of
// crew/clerk/facts.ts. resurrectionFactsOf maps a drain's DrainSummary to it;
// it is pure, and writeResurrectionFacts writes it (temp file, then rename).

import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ResurrectionFacts } from "../clerk/facts.ts";
import { requireNight } from "../coroner/manifest.ts";
import type { DrainSummary } from "./drain.ts";

/** The summary's file for `night` inside `dir`. */
export function resurrectionFactsPath(dir: string, night: string): string {
  return join(dir, `resurrect-${requireNight(night)}.json`);
}

/** How many resurrected jobs there were of each Coroner class, classes in the order first met. */
export function resurrectedByClass(summary: Pick<DrainSummary, "reports">): Record<string, number> {
  const byClass: Record<string, number> = {};
  for (const report of summary.reports) {
    if (report.outcome === "resurrected" && report.class !== undefined) {
      byClass[report.class] = (byClass[report.class] ?? 0) + 1;
    }
  }
  return byClass;
}

/**
 * The night's ResurrectionFacts from a drain's summary. The money protected
 * is the duplicate charges the Resurrector avoided; a fenced-out job counts as
 * skipped, because it did nothing either.
 */
export function resurrectionFactsOf(summary: DrainSummary): ResurrectionFacts {
  return {
    resurrected: summary.resurrected,
    byClass: resurrectedByClass(summary),
    skipped: summary.skipped + summary.fencedOut,
    failed: summary.failed,
    deadLettered: summary.deadLettered,
    moneyProtectedCents: summary.duplicateChargesAvoidedCents,
  };
}

/** Write `resurrect-<night>.json` into `dir`, creating it, and return its path. */
export async function writeResurrectionFacts(dir: string, night: string, facts: ResurrectionFacts): Promise<string> {
  const path = resurrectionFactsPath(dir, night);
  await mkdir(dir, { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(facts, null, 2)}\n`);
  await rename(temp, path);
  return path;
}
