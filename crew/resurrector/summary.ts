// The Resurrector's summary of a night, as the Night Clerk reads it:
// `morning/resurrect-<night>.json` in the ResurrectionFacts shape of
// crew/clerk/facts.ts. resurrectionFactsOf maps a drain's DrainSummary to it;
// it is pure, and writeResurrectionFacts writes it (temp file, then rename).
//
// The scheduler's sweep-and-resurrect cycles during the shift each add one
// line to `morning/resurrect-cycles-<night>.jsonl` instead (appendCycleRecord),
// so the night's own summary stays the night's resurrect step's, and the Night
// Clerk adds the two up.
//
// Every summary names its orders by id (`orders`), and counts each order once:
// a job retried within one drain is one order, and the Night Clerk counts an
// order that several cycles left alone once across the night.

import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  cyclesFileName,
  distinctOrders,
  type CycleRecord,
  type ResurrectionFacts,
  type ResurrectionOrders,
} from "../clerk/facts.ts";
import { requireNight } from "../coroner/manifest.ts";
import type { DrainSummary, JobOutcome } from "./drain.ts";

/** A summary as the Resurrector writes it: always with the ids of its orders. */
export type RecordedResurrection = ResurrectionFacts & { orders: ResurrectionOrders };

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

function idsWith(summary: Pick<DrainSummary, "reports">, outcomes: readonly JobOutcome[]): string[] {
  return summary.reports.filter((report) => outcomes.includes(report.outcome)).map((report) => report.orderId);
}

/**
 * The orders of a drain, by what became of them, each listed once
 * (distinctOrders). A fenced-out job counts as left alone, because it did
 * nothing either; a dead-lettered one, as quarantined.
 */
export function resurrectionOrdersOf(summary: Pick<DrainSummary, "reports">): ResurrectionOrders {
  return distinctOrders([
    {
      resurrected: idsWith(summary, ["resurrected"]),
      skipped: idsWith(summary, ["skipped", "fenced_out"]),
      failed: idsWith(summary, ["failed"]),
      deadLettered: idsWith(summary, ["quarantined"]),
    },
  ]);
}

/**
 * The night's ResurrectionFacts from a drain's summary, with the ids of its
 * orders. The money protected is the duplicate charges the Resurrector
 * avoided. Orders left alone, failed and dead-lettered are counted by id, so a
 * job that failed twice in one drain is one failed order.
 */
export function resurrectionFactsOf(summary: DrainSummary): RecordedResurrection {
  const orders = resurrectionOrdersOf(summary);
  return {
    resurrected: summary.resurrected,
    byClass: resurrectedByClass(summary),
    skipped: orders.skipped.length,
    failed: orders.failed.length,
    deadLettered: orders.deadLettered.length,
    moneyProtectedCents: summary.duplicateChargesAvoidedCents,
    orders,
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
