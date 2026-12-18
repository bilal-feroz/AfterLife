import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CrashPointName } from "./crashpoints.ts";
import { INVARIANT_NAMES, type InvariantResult } from "./invariants.ts";
import {
  buildReport,
  countWord,
  duplicatesOf,
  escapeHtml,
  findRow,
  formatDollars,
  formatShipments,
  redReasons,
  renderHtml,
  renderTable,
  runningTotal,
  verdict,
  type MatrixReport,
} from "./matrix-report.ts";
import type { MatrixRow } from "./matrix.ts";

const GREEN: InvariantResult[] = [{ name: "charge-at-most-once", ok: true, detail: "1 live charge: ch_1" }];

const DOUBLE_CHARGE: InvariantResult[] = [
  { name: "charge-at-most-once", ok: false, detail: "2 live charges: ch_1, ch_2" },
  { name: "stock-conserved", ok: true, detail: "fine" },
];

const DOUBLE_SHIPMENT: InvariantResult[] = [
  { name: "ship-at-most-once", ok: false, detail: "2 live shipments: shp_1, shp_2" },
];

function cell(job: string, point: CrashPointName, overrides: Partial<MatrixRow> = {}): MatrixRow {
  return {
    job,
    point,
    invariants: GREEN,
    ok: true,
    killed: true,
    duplicateChargeCents: 0,
    duplicateShipments: 0,
    ...overrides,
  };
}

const ROWS: MatrixRow[] = [
  cell("legacy", "after-reserve", { ok: false, invariants: DOUBLE_CHARGE, duplicateChargeCents: 9998 }),
  cell("naive-omega", "after-reserve"),
  cell("legacy", "after-charge", {
    ok: false,
    invariants: [...DOUBLE_CHARGE, ...DOUBLE_SHIPMENT],
    duplicateChargeCents: 9998,
    duplicateShipments: 1,
  }),
  cell("naive-omega", "after-charge", { ok: false, invariants: DOUBLE_SHIPMENT, duplicateShipments: 1 }),
];

function report(rows: MatrixRow[] = ROWS, jobs = ["legacy", "naive-omega"]): MatrixReport {
  return buildReport(rows, jobs, ["after-reserve", "after-charge"], "2026-12-18T06:00:00.000Z");
}

describe("buildReport", () => {
  it("keeps the rows and totals the duplicate charges and shipments per job and overall", () => {
    const built = report();
    assert.deepEqual(built.jobs, ["legacy", "naive-omega"]);
    assert.deepEqual(built.points, ["after-reserve", "after-charge"]);
    assert.equal(built.rows.length, 4);
    assert.deepEqual(built.duplicateChargeCents, { legacy: 19996, "naive-omega": 0 });
    assert.equal(built.totalDuplicateChargeCents, 19996);
    assert.deepEqual(built.duplicateShipments, { legacy: 1, "naive-omega": 1 });
    assert.equal(built.totalDuplicateShipments, 2);
    assert.equal(findRow(built, "naive-omega", "after-charge"), ROWS[3]);
    assert.equal(findRow(built, "afterlife-omega", "after-charge"), undefined);
  });
});

describe("formatDollars", () => {
  it("writes cents as dollars", () => {
    assert.equal(formatDollars(0), "$0.00");
    assert.equal(formatDollars(9998), "$99.98");
    assert.equal(formatDollars(29994), "$299.94");
  });
});

describe("formatShipments and countWord", () => {
  it("counts shipments in words a reader expects", () => {
    assert.equal(formatShipments(1), "1 shipment");
    assert.equal(formatShipments(2), "2 shipments");
  });

  it("spells small counts, and says how many invariants there are", () => {
    assert.equal(countWord(0), "zero");
    assert.equal(countWord(7), "seven");
    assert.equal(countWord(11), "11");
    assert.equal(countWord(INVARIANT_NAMES.length), "seven");
  });
});

describe("duplicatesOf", () => {
  it("says what a cell duplicated, and nothing when it duplicated nothing", () => {
    assert.equal(duplicatesOf(cell("legacy", "after-reserve")), "");
    assert.equal(duplicatesOf(ROWS[0] ?? cell("x", "after-reserve")), "+$99.98");
    assert.equal(duplicatesOf(ROWS[2] ?? cell("x", "after-reserve")), "+$99.98, +1 shipment");
    assert.equal(duplicatesOf(cell("naive-omega", "after-email", { duplicateShipments: 2 })), "+2 shipments");
  });
});

describe("verdict and redReasons", () => {
  it("says green, red with the broken invariants, error, or not run", () => {
    assert.equal(verdict(cell("legacy", "after-reserve")), "green");
    assert.equal(verdict(ROWS[0]), "RED: charge-at-most-once");
    assert.equal(verdict(cell("legacy", "after-email", { ok: false, killed: false })), "RED: not killed");
    assert.equal(
      verdict(cell("legacy", "after-email", { ok: false, killed: false, invariants: [], error: "timed out" })),
      "ERROR: timed out",
    );
    assert.equal(verdict(undefined), "not run");
    assert.deepEqual(redReasons(cell("x", "after-email", { killed: false, invariants: DOUBLE_CHARGE })), [
      "not killed",
      "charge-at-most-once",
    ]);
  });
});

describe("runningTotal", () => {
  it("adds up each job's duplicate charges down the crash points", () => {
    assert.deepEqual(runningTotal(report(), "legacy", "duplicateChargeCents"), [9998, 19996]);
    assert.deepEqual(runningTotal(report(), "naive-omega", "duplicateChargeCents"), [0, 0]);
    assert.deepEqual(runningTotal(report(), "afterlife-omega", "duplicateChargeCents"), [0, 0]);
  });

  it("adds up each job's duplicate shipments down the crash points", () => {
    assert.deepEqual(runningTotal(report(), "legacy", "duplicateShipments"), [0, 1]);
    assert.deepEqual(runningTotal(report(), "naive-omega", "duplicateShipments"), [0, 1]);
  });
});

describe("renderTable", () => {
  it("prints one line per crash point, one column per job, and both totals", () => {
    const lines = renderTable(report()).trimEnd().split("\n");
    assert.equal(lines.length, 7);
    assert.match(lines[0] ?? "", /^crash point\s+\| legacy\s+\| naive-omega$/);
    assert.match(lines[1] ?? "", /^-+-\+-/);
    assert.match(lines[2] ?? "", /^after-reserve\s+\| RED: charge-at-most-once \(\+\$99\.98\)\s+\| green$/);
    assert.match(
      lines[3] ?? "",
      /^after-charge\s+\| RED: charge-at-most-once, ship-at-most-once \(\+\$99\.98, \+1 shipment\) \| RED: ship-at-most-once \(\+1 shipment\)$/,
    );
    assert.match(lines[4] ?? "", /^-+-\+-/);
    assert.match(lines[5] ?? "", /^duplicate charges\s+\| \$199\.96\s+\| \$0\.00$/);
    assert.match(lines[6] ?? "", /^duplicate shipments \| 1\s+\| 1$/);
  });
});

describe("renderHtml", () => {
  it("draws a red/green grid with jobs as columns, points as rows and running duplicate counts", () => {
    const html = renderHtml(report());
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /checks the seven invariants\./);
    assert.match(html, /<thead><tr><th scope="col">Crash point<\/th><th scope="col">legacy<\/th><th scope="col">naive-omega<\/th><\/tr><\/thead>/);
    assert.match(html, /<tr><th scope="row">after-reserve<\/th><td class="red">/);
    assert.match(
      html,
      /<td class="green"><strong>green<\/strong><div class="running">duplicate charges so far: \$0\.00; duplicate shipments so far: 0<\/div><\/td>/,
    );
    assert.match(html, /<b>charge-at-most-once<\/b>: 2 live charges: ch_1, ch_2/);
    assert.match(html, /<b>ship-at-most-once<\/b>: 2 live shipments: shp_1, shp_2/);
    assert.match(html, /duplicate charges so far: \$199\.96; duplicate shipments so far: 1/);
    assert.match(html, /duplicate charges so far: \$0\.00; duplicate shipments so far: 1/);
    assert.match(
      html,
      /<tfoot>\n<tr><th scope="row">Duplicate charges<\/th><td>\$199\.96<\/td><td>\$0\.00<\/td><\/tr>\n<tr><th scope="row">Duplicate shipments<\/th><td>1<\/td><td>1<\/td><\/tr>\n<\/tfoot>/,
    );
    assert.match(html, /Duplicate charges across the matrix: \$199\.96\. Duplicate shipments across the matrix: 2\./);
  });

  it("shows errors, cells that were not run, and jobs that were never killed", () => {
    const rows = [
      cell("legacy", "after-reserve", { ok: false, killed: false, invariants: [], error: "<boom>" }),
      cell("legacy", "after-charge", { ok: false, killed: false }),
    ];
    const html = renderHtml(report(rows, ["legacy", "naive-omega"]));
    assert.match(html, /<td class="red"><strong>error<\/strong><p>&lt;boom&gt;<\/p>/);
    assert.match(html, /<li>the job never reached its crash point<\/li>/);
    assert.match(html, /<td class="none">not run<\/td>/);
  });

  it("escapes every name it prints", () => {
    assert.equal(escapeHtml(`<a href="x">Tom & Jerry's</a>`), "&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;");
    assert.match(renderHtml(report([], ["<job>"])), /<th scope="col">&lt;job&gt;<\/th>/);
  });
});
