// A long shift as night-shift leaves it: children that died and were started
// again, outages that killed, missed or caught two workers on one order, and
// sweep-and-resurrect cycles on both sides of midnight UTC. The Morning
// Report must cover all of it, and nothing of the shift before.

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest } from "../coroner/manifest.ts";
import { DEFAULT_NIGHT_AT_MS } from "../night-window.ts";
import {
  addResurrections,
  checkCycleRecord,
  cyclesFileName,
  deathProblems,
  doublePickedProblems,
  factDirs,
  gatherFacts,
  outageOutcomesOf,
  parseCycleLog,
  purgatoryWithCycles,
  resurrectionTotals,
  type CycleRecord,
  type NightEvent,
  type PurgatoryOrder,
  type ResurrectionFacts,
} from "./facts.ts";
import { unsupportedNumbers } from "./numbers.ts";
import { coroner, timeSpan } from "./renderers/coroner.ts";

const NIGHT = "2026-12-18";
const BEFORE = "2026-12-17";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const EACCES = "Error: listen EACCES: permission denied 127.0.0.1:4500";

function event(at: string, role: string, name: string, detail: Record<string, unknown> = {}): NightEvent {
  return { at, role, event: name, detail };
}

/** The shift's lines of runs/night-shift.jsonl, as night-shift and the outage generator write them. */
function shiftLines(): Record<string, unknown>[] {
  const line = (at: string, role: string, name: string, message: string, detail: Record<string, unknown> = {}) => ({
    at,
    night: NIGHT,
    role,
    event: name,
    message,
    ...detail,
  });
  const died = (at: string, child: string, extra: Record<string, unknown>) =>
    line(at, "night-shift", "child_died", `the ${child} died`, { child, ...extra });
  const restarted = (at: string, restarts: number) =>
    line(at, "night-shift", "child_restarted", `restarted the services (pid 40236); restart ${restarts}`, { child: "services", restarts });
  const chaos = (at: string, name: string, hash: string, detail: Record<string, unknown>) =>
    line(at, "chaos", name, `${name} on plan ${hash.slice(0, 12)}`, { plan_hash: hash, ...detail });
  return [
    // The shift before: its night is named, and not this one.
    { ...died("2026-12-17T01:30:00.000Z", "traffic", { exit_code: 1, cause: "Error: before the shift" }), night: BEFORE },
    died("2026-12-17T03:29:58.000Z", "services", { exit_code: 1, cause: EACCES }),
    restarted("2026-12-17T03:29:59.000Z", 1),
    died("2026-12-17T03:30:10.000Z", "services", { exit_code: 1, cause: EACCES }),
    restarted("2026-12-17T03:30:11.000Z", 2),
    died("2026-12-17T03:31:40.000Z", "services", { exit_code: 1, cause: EACCES }),
    died("2026-12-17T04:00:00.000Z", "traffic", { exit_code: -1 }),
    chaos("2026-12-17T05:00:00.000Z", "outage_started", HASH_A, { outage: 0, order_id: "ord_a", point: "after-charge" }),
    chaos("2026-12-17T05:00:01.000Z", "worker_killed", HASH_A, { outage: 0, order_id: "ord_a", point: "after-charge" }),
    chaos("2026-12-17T05:00:02.000Z", "order_stuck", HASH_A, { outage: 0, order_id: "ord_a", status: "PROCESSING" }),
    chaos("2026-12-17T06:00:00.000Z", "outage_started", HASH_B, { outage: 1, order_id: "ord_b", point: "after-charge" }),
    {
      ...chaos("2026-12-17T06:00:01.000Z", "crash_point_not_reached", HASH_B, { outage: 1, order_id: "ord_b", exit_code: 0 }),
      message: "the outage missed: the legacy worker on order ord_b exited (exit code 0) before the kill at after-charge (plan bbbbbbbbbbbb)",
    },
    chaos("2026-12-17T06:00:02.000Z", "order_escaped", HASH_B, { outage: 1, order_id: "ord_b", status: "DONE" }),
    chaos("2026-12-17T23:00:00.000Z", "outage_started", HASH_C, { outage: 2, order_id: "ord_c", point: "after-reserve" }),
    chaos("2026-12-17T23:00:01.000Z", "worker_killed", HASH_C, { outage: 2, order_id: "ord_c", point: "after-reserve" }),
    chaos("2026-12-17T23:00:02.000Z", "double_picked", HASH_C, { outage: 2, order_id: "ord_c", status: "DONE" }),
    // After midnight UTC, a restarted outage generator plans outage 0 again: same plan, a second outage.
    chaos("2026-12-18T01:00:00.000Z", "outage_started", HASH_A, { outage: 0, order_id: "ord_d", point: "after-charge" }),
    chaos("2026-12-18T01:00:01.000Z", "worker_killed", HASH_A, { outage: 0, order_id: "ord_d", point: "after-charge" }),
    chaos("2026-12-18T01:00:02.000Z", "order_stuck", HASH_A, { outage: 0, order_id: "ord_d", status: "PROCESSING" }),
    // The next shift: after 02:00 UTC on Dec 18, its own night names it.
    { ...died("2026-12-18T02:30:00.000Z", "crew", { exit_code: 1, cause: "Error: the next shift" }), night: "2026-12-19" },
  ];
}

const QUARANTINED: PurgatoryOrder = {
  orderId: "ord_q",
  class: "QUARANTINE",
  evidence: "untagged charge ch_q for $49.99 could be this order's",
  check: "look up the order's charges, stock and shipment by hand; the crew will not touch it",
};

const RECONCILED: PurgatoryOrder = {
  orderId: "ord_r",
  class: "RECONCILE",
  evidence: "a sweep saw 2 charges",
  check: "decide which charge to keep and approve refunding the others",
};

function summary(resurrected: number, byClass: Record<string, number>, moneyProtectedCents: number, skipped = 0): ResurrectionFacts {
  return { resurrected, byClass, skipped, failed: 0, deadLettered: 0, moneyProtectedCents };
}

function cycle(at: string, facts: ResurrectionFacts, purgatory: PurgatoryOrder[] = []): CycleRecord {
  return { at, ...facts, purgatory };
}

function shiftManifest(): Manifest {
  return {
    night: NIGHT,
    generatedAt: "2026-12-18T02:01:00.000Z",
    counts: { RESUME: 1, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 1, QUARANTINE: 0 },
    entries: [
      {
        orderId: "ord_r",
        class: "RECONCILE",
        reasons: ["the consistent list API confirms 2 charges for the order: ch_r1, ch_r2"],
        confirmedSteps: { charge: ["ch_r1", "ch_r2"] },
        evidence: [],
        explanation: "Order ord_r was charged twice.",
      },
    ],
  };
}

function jsonLines(values: readonly unknown[]): string {
  return values.map((value) => `${JSON.stringify(value)}\n`).join("");
}

/** Write the shift's files under `root`: the log, the manifest, an empty matrix and gate folder, the night's own summary and the cycles. */
function writeShift(root: string): void {
  const dirs = factDirs(root);
  for (const dir of [dirs.morning, dirs.gate, dirs.runs]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(dirs.runs, "night-shift.jsonl"), jsonLines(shiftLines()));
  writeFileSync(join(dirs.morning, `manifest-${NIGHT}.json`), JSON.stringify(shiftManifest()));
  writeFileSync(join(dirs.morning, `matrix-${NIGHT}.json`), "[]\n");
  writeFileSync(join(dirs.morning, `resurrect-${NIGHT}.json`), JSON.stringify(summary(1, { RESUME: 1 }, 0)));
  const cycles = [
    cycle("2026-12-17T05:30:00.000Z", summary(2, { RESUME: 1, SAFE_EXECUTE: 1 }, 8999, 1), [QUARANTINED, RECONCILED]),
    cycle("2026-12-18T01:30:00.000Z", summary(2, { RESUME: 2 }, 3897)),
  ];
  writeFileSync(join(dirs.morning, cyclesFileName(NIGHT)), `${jsonLines(cycles)}{not json\n`);
  // The shift before's cycles are its own night's.
  writeFileSync(join(dirs.morning, cyclesFileName(BEFORE)), jsonLines([cycle("2026-12-17T01:00:00.000Z", summary(9, { RESUME: 9 }, 99_999))]));
}

/** One section of the Markdown, from its heading to the next. */
function section(markdown: string, title: string): string {
  const start = markdown.indexOf(`## ${title}\n`);
  assert.ok(start !== -1, `no section ${title}`);
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

describe("a long shift's report", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-clerk-shift-"));
    writeShift(root);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("matches the snapshot: outages by outcome, both kinds of resurrection, the cycles' purgatory, and deaths by child and cause", async () => {
    const facts = await gatherFacts(NIGHT, factDirs(root), DEFAULT_NIGHT_AT_MS);
    const markdown = coroner.render(facts, { timeZone: "UTC" }).markdown;
    const sections = ["Time of death", "Resurrected", "Purgatory: needs you", "What went wrong"].map((title) => section(markdown, title));
    const expected = readFileSync(join(import.meta.dirname, "fixtures", "coroner.shift.snapshot.md"), "utf8").replaceAll("\r\n", "\n");
    assert.equal(sections.join("\n"), expected);
    assert.deepEqual(unsupportedNumbers(markdown, facts, "UTC"), []);
    assert.doesNotMatch(markdown, /restart 1|restarted the services/, "the restarts are not listed one by one");
    assert.doesNotMatch(markdown, /before the shift|the next shift/, "nothing of the shifts on either side");
  });

  it("counts the shift's resurrections, its own and the cycles', and none of the shift before", async () => {
    const facts = await gatherFacts(NIGHT, factDirs(root), DEFAULT_NIGHT_AT_MS);
    assert.deepEqual(facts.resurrection, {
      resurrected: 5,
      byClass: { RESUME: 4, SAFE_EXECUTE: 1 },
      skipped: 1,
      failed: 0,
      deadLettered: 0,
      moneyProtectedCents: 12_896,
      parts: {
        ownSweep: summary(1, { RESUME: 1 }, 0),
        cycles: summary(4, { RESUME: 3, SAFE_EXECUTE: 1 }, 12_896, 1),
        cycleCount: 2,
      },
    });
    assert.deepEqual(
      facts.sources.map((source) => [source.source, source.path.endsWith(cyclesFileName(NIGHT)), source.status]),
      [
        ["manifest", false, "read"],
        ["matrix", false, "read"],
        ["resurrection", false, "read"],
        ["resurrection", true, "read"],
        ["events", false, "read"],
      ],
    );
    assert.deepEqual(facts.timeOfDeath.outcomes, { killed: 3, missed: 1, failed: 0, unknown: 0 });
    assert.equal(facts.timeOfDeath.outages, 4);
  });
});

describe("the shift's facts, piece by piece", () => {
  it("counts each outage once, by its best outcome, and a replanned outage as a new one", () => {
    const outcomes = outageOutcomesOf([
      event("t1", "chaos", "outage_started", { plan_hash: HASH_A }),
      event("t2", "chaos", "outage_failed", { plan_hash: HASH_A, error: "the harness timed out" }),
      event("t3", "chaos", "order_stuck", { plan_hash: HASH_A }),
      event("t4", "chaos", "outage_started", { plan_hash: HASH_B }),
      event("t5", "chaos", "outage_failed", { plan_hash: HASH_B }),
      event("t6", "chaos", "outage_started", { outage: 3 }),
      event("t7", "chaos", "order_escaped", { outage: 3, status: "DONE" }),
      event("t8", "chaos", "outage_started", { plan_hash: HASH_A }),
      event("t9", "chaos", "worker_killed", { plan_hash: HASH_C }),
    ]);
    assert.deepEqual(outcomes, { killed: 1, missed: 1, failed: 1, unknown: 1 });
    assert.deepEqual(outageOutcomesOf([]), { killed: 0, missed: 0, failed: 0, unknown: 0 });
  });

  it("groups deaths by child and cause, with the first and last time, and names a death with no cause by how it ended", () => {
    const deaths = deathProblems([
      event("2026-12-17T03:00:00.000Z", "night-shift", "child_died", { child: "services", cause: EACCES }),
      event("2026-12-17T03:01:00.000Z", "night-shift", "child_restarted", { child: "services" }),
      event("2026-12-17T03:02:00.000Z", "night-shift", "child_died", { child: "crew", exit_signal: "SIGKILL" }),
      event("2026-12-17T03:05:00.000Z", "night-shift", "child_died", { child: "services", cause: EACCES }),
      event("2026-12-17T03:06:00.000Z", "night-shift", "child_died", { child: "services", cause: "Error: out of memory" }),
      event("2026-12-17T03:07:00.000Z", "night-shift", "child_died", {}),
    ]);
    assert.deepEqual(deaths, [
      { source: "events", at: "2026-12-17T03:00:00.000Z", who: "services", what: EACCES, repeated: { verb: "died", count: 2, lastAt: "2026-12-17T03:05:00.000Z" } },
      {
        source: "events",
        at: "2026-12-17T03:02:00.000Z",
        who: "crew",
        what: "signal SIGKILL, with no error on its stderr",
        repeated: { verb: "died", count: 1, lastAt: "2026-12-17T03:02:00.000Z" },
      },
      {
        source: "events",
        at: "2026-12-17T03:06:00.000Z",
        who: "services",
        what: "Error: out of memory",
        repeated: { verb: "died", count: 1, lastAt: "2026-12-17T03:06:00.000Z" },
      },
      {
        source: "events",
        at: "2026-12-17T03:07:00.000Z",
        who: "a child",
        what: "no cause recorded",
        repeated: { verb: "died", count: 1, lastAt: "2026-12-17T03:07:00.000Z" },
      },
    ]);
  });

  it("lists every order two legacy workers ran, by its id", () => {
    assert.deepEqual(
      doublePickedProblems([
        event("2026-12-17T23:00:02.000Z", "chaos", "double_picked", { order_id: "ord_c", status: "DONE" }),
        event("2026-12-17T23:30:00.000Z", "chaos", "order_stuck", { order_id: "ord_x" }),
        event("2026-12-17T23:40:00.000Z", "chaos", "double_picked", {}),
      ]).map((problem) => problem.what),
      ["two legacy workers on one order: ord_c (it ended DONE)", "two legacy workers on one order: an order whose id the log does not give"],
    );
  });

  it("reads the cycles' file, keeping what it can read", () => {
    const good = cycle("2026-12-17T05:30:00.000Z", summary(1, { RESUME: 1 }, 100), [QUARANTINED]);
    const log = parseCycleLog("morning/x.jsonl", [JSON.stringify(good), "", "{half a line", JSON.stringify({ ...good, at: 5 }), JSON.stringify({ ...good, purgatory: [{ orderId: "o" }] })].join("\r\n"));
    assert.deepEqual(log.records, [good]);
    assert.equal(log.unreadableLines, 3);
    const { purgatory: _purgatory, ...withoutPurgatory } = good;
    assert.deepEqual(checkCycleRecord(withoutPurgatory), { ok: true, value: { ...good, purgatory: [] } });
    assert.equal(checkCycleRecord("cycle").ok, false);
  });

  it("adds the cycles to the night's own summary, and leaves a night without cycles as it is", () => {
    const own = summary(1, { RESUME: 1 }, 0);
    assert.equal(resurrectionTotals(own, null), own);
    assert.equal(resurrectionTotals(null, { path: "p", records: [], unreadableLines: 0 }), null);
    const cycles = { path: "p", records: [cycle("t", summary(2, { SAFE_EXECUTE: 2 }, 500))], unreadableLines: 0 };
    assert.deepEqual(resurrectionTotals(null, cycles), {
      ...summary(2, { SAFE_EXECUTE: 2 }, 500),
      parts: { ownSweep: null, cycles: summary(2, { SAFE_EXECUTE: 2 }, 500), cycleCount: 1 },
    });
    assert.deepEqual(addResurrections(own, summary(2, { RESUME: 1, SAFE_EXECUTE: 1 }, 7, 3)), summary(3, { RESUME: 2, SAFE_EXECUTE: 1 }, 7, 3));
  });

  it("keeps an order a cycle quarantined in Purgatory, once, even when the night's own manifest is gone", () => {
    const cycles = {
      path: "p",
      records: [cycle("t1", summary(0, {}, 0), [QUARANTINED, RECONCILED]), cycle("t2", summary(0, {}, 0), [{ ...QUARANTINED, evidence: "seen again" }])],
      unreadableLines: 0,
    };
    assert.deepEqual(
      purgatoryWithCycles(shiftManifest(), cycles)?.map((order) => [order.orderId, order.evidence]),
      [
        ["ord_r", "the consistent list API confirms 2 charges for the order: ch_r1, ch_r2"],
        ["ord_q", "seen again"],
      ],
    );
    assert.deepEqual(purgatoryWithCycles(null, cycles)?.map((order) => order.orderId), ["ord_r", "ord_q"]);
    assert.equal(purgatoryWithCycles(null, null), null);
    assert.deepEqual(purgatoryWithCycles(shiftManifest(), null)?.map((order) => order.orderId), ["ord_r"]);
  });

  it("shows a span of times without repeating a shared zone", () => {
    assert.equal(timeSpan("2026-12-17T03:29:58.000Z", "2026-12-17T03:31:40.000Z", "UTC"), "03:29 to 03:31 UTC");
    assert.equal(timeSpan("2026-12-17T22:00:00.000Z", "2026-12-17T23:00:00.000Z", "Asia/Kolkata"), "03:30 to 04:30 IST");
  });
});
