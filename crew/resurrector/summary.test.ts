import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkResurrection } from "../clerk/facts.ts";
import { summarize, type JobReport } from "./drain.ts";
import { resurrectedByClass, resurrectionFactsOf, resurrectionFactsPath, writeResurrectionFacts } from "./summary.ts";

const NIGHT = "2026-12-19";

function report(extra: Partial<JobReport> & Pick<JobReport, "orderId" | "outcome">): JobReport {
  return { attempts: 0, duplicateChargesAvoided: 0, duplicateChargesAvoidedCents: 0, ...extra };
}

const REPORTS: JobReport[] = [
  report({ orderId: "a", class: "RESUME", outcome: "resurrected", duplicateChargesAvoided: 1, duplicateChargesAvoidedCents: 4999 }),
  report({ orderId: "b", class: "SAFE_EXECUTE", outcome: "resurrected" }),
  report({ orderId: "c", class: "RESUME", outcome: "resurrected", duplicateChargesAvoided: 1, duplicateChargesAvoidedCents: 9998 }),
  report({ orderId: "d", class: "WAIT_RECHECK", outcome: "skipped", reason: "recheck on the next sweep" }),
  report({ orderId: "e", class: "RESUME", outcome: "fenced_out" }),
  report({ orderId: "f", class: "SAFE_EXECUTE", outcome: "failed", attempts: 1, error: "payments is down" }),
  report({ orderId: "g", outcome: "quarantined", attempts: 3, error: "its lease expired" }),
  report({ orderId: "h", class: "SAFE_EXECUTE", outcome: "compensated" }),
];

describe("the Resurrector's summary for the Night Clerk", () => {
  it("maps a drain's summary to the facts: money protected is the duplicate charges avoided", () => {
    assert.deepEqual(resurrectionFactsOf(summarize(REPORTS)), {
      resurrected: 3,
      byClass: { RESUME: 2, SAFE_EXECUTE: 1 },
      skipped: 2,
      failed: 1,
      deadLettered: 1,
      moneyProtectedCents: 14_997,
    });
  });

  it("counts only the classes of resurrected jobs", () => {
    assert.deepEqual(resurrectedByClass({ reports: REPORTS.slice(3) }), {});
    assert.deepEqual(resurrectionFactsOf(summarize([])), {
      resurrected: 0,
      byClass: {},
      skipped: 0,
      failed: 0,
      deadLettered: 0,
      moneyProtectedCents: 0,
    });
  });

  describe("on disk", () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "afterlife-resurrect-facts-"));
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("writes `resurrect-<night>.json` in the shape the Night Clerk reads", async () => {
      const facts = resurrectionFactsOf(summarize(REPORTS));
      const path = await writeResurrectionFacts(join(dir, "morning"), NIGHT, facts);
      assert.equal(path, resurrectionFactsPath(join(dir, "morning"), NIGHT));
      assert.equal(path, join(dir, "morning", `resurrect-${NIGHT}.json`));
      assert.deepEqual(checkResurrection(JSON.parse(readFileSync(path, "utf8"))), { ok: true, value: facts });
    });

    it("refuses a night that is not a date", async () => {
      await assert.rejects(writeResurrectionFacts(dir, "yesterday", resurrectionFactsOf(summarize([]))), RangeError);
    });
  });
});
