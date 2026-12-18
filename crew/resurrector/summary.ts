// The Resurrector's summary of a night, as the Night Clerk reads it:
// `morning/resurrect-<night>.json` in the ResurrectionFacts shape of
// crew/clerk/facts.ts. resurrectionFactsOf maps a drain's DrainSummary to it;
// it is pure, and writeResurrectionFacts writes it (temp file, then rename).
//
// The scheduler's sweep-and-resurrect cycles during the shift each add one
// line to `morning/resurrect-cycles-<night>.jsonl` instead (appendCycleRecord),
// so the night's own summary stays the night's resurrect step's, and the Night
// Clerk adds the two up.

import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cyclesFileName, type CycleRecord, type ResurrectionFacts } from "../clerk/facts.ts";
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

/** The file of `night`'s sweep-and-resurrect cycles inside `dir`. */
export function cycleRecordsPath(dir: string, night: string): string {
  return join(dir, cyclesFileName(requireNight(night)));
}

/**
 * Append one cycle's record to `resurrect-cycles-<night>.jsonl` in `dir`,
 * creating the folder, and return the file's path. Appends only: a cycle run
 * again after a kill adds a line, and finds nothing left to resurrect.
 */
export async function appendCycleRecord(dir: string, night: string, record: CycleRecord): Promise<string> {
  const path = cycleRecordsPath(dir, night);
  await mkdir(dir, { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`);
  return path;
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
