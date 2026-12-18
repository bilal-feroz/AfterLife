import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CrashPointName } from "./crashpoints.ts";
import type { InvariantResult } from "./invariants.ts";
import {
  buildReport,
  escapeHtml,
  findRow,
  formatDollars,
  redReasons,
  renderHtml,
  renderTable,
  runningDuplicates,
  verdict,
  type MatrixReport,
} from "./matrix-report.ts";
import type { MatrixRow } from "./matrix.ts";

const GREEN: InvariantResult[] = [{ name: "charge-at-most-once", ok: true, detail: "1 live charge: ch_1" }];

const DOUBLE_CHARGE: InvariantResult[] = [
  { name: "charge-at-most-once", ok: false, detail: "2 live charges: ch_1, ch_2" },
  { name: "stock-conserved", ok: true, detail: "fine" },
];

function cell(job: string, point: CrashPointName, overrides: Partial<MatrixRow> = {}): MatrixRow {
  return { job, point, invariants: GREEN, ok: true, killed: true, duplicateChargeCents: 0, ...overrides };
}

const ROWS: MatrixRow[] = [
  cell("legacy", "after-reserve", { ok: false, invariants: DOUBLE_CHARGE, duplicateChargeCents: 9998 }),
  cell("naive-omega", "after-reserve"),
  cell("legacy", "after-charge", { ok: false, invariants: DOUBLE_CHARGE, duplicateChargeCents: 9998 }),
  cell("naive-omega", "after-charge", { ok: false, invariants: DOUBLE_CHARGE, duplicateChargeCents: 9998 }),
];

function report(rows: MatrixRow[] = ROWS, jobs = ["legacy", "naive-omega"]): MatrixReport {
  return buildReport(rows, jobs, ["after-reserve", "after-charge"], "2026-12-18T06:00:00.000Z");
}

describe("buildReport", () => {
  it("keeps the rows and totals the duplicate charges per job and overall", () => {
    const built = report();
    assert.deepEqual(built.jobs, ["legacy", "naive-omega"]);
    assert.deepEqual(built.points, ["after-reserve", "after-charge"]);
    assert.equal(built.rows.length, 4);
    assert.deepEqual(built.duplicateChargeCents, { legacy: 19996, "naive-omega": 9998 });
    assert.equal(built.totalDuplicateChargeCents, 29994);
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

describe("runningDuplicates", () => {
  it("adds up each job's duplicate charges down the crash points", () => {
    assert.deepEqual(runningDuplicates(report(), "legacy"), [9998, 19996]);
    assert.deepEqual(runningDuplicates(report(), "naive-omega"), [0, 9998]);
    assert.deepEqual(runningDuplicates(report(), "afterlife-omega"), [0, 0]);
  });
});

describe("renderTable", () => {
  it("prints one line per crash point, one column per job, and the totals", () => {
    const lines = renderTable(report()).trimEnd().split("\n");
    assert.equal(lines.length, 6);
    assert.match(lines[0] ?? "", /^crash point\s+\| legacy\s+\| naive-omega$/);
    assert.match(lines[1] ?? "", /^-+-\+-/);
    assert.match(lines[2] ?? "", /^after-reserve\s+\| RED: charge-at-most-once \(\+\$99\.98\) \| green$/);
    assert.match(lines[3] ?? "", /^after-charge\s+\| RED: .* \| RED: charge-at-most-once \(\+\$99\.98\)$/);
    assert.match(lines[5] ?? "", /^duplicate charges\s+\| \$199\.96\s+\| \$99\.98$/);
  });
});

describe("renderHtml", () => {
  it("draws a red/green grid with jobs as columns, points as rows and a running dollar count", () => {
    const html = renderHtml(report());
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<thead><tr><th scope="col">Crash point<\/th><th scope="col">legacy<\/th><th scope="col">naive-omega<\/th><\/tr><\/thead>/);
    assert.match(html, /<tr><th scope="row">after-reserve<\/th><td class="red">/);
    assert.match(html, /<td class="green"><strong>green<\/strong><div class="running">duplicate charges so far: \$0\.00<\/div><\/td>/);
    assert.match(html, /<b>charge-at-most-once<\/b>: 2 live charges: ch_1, ch_2/);
    assert.match(html, /duplicate charges so far: \$199\.96/);
    assert.match(html, /<tfoot><tr><th scope="row">Duplicate charges<\/th><td>\$199\.96<\/td><td>\$99\.98<\/td><\/tr><\/tfoot>/);
    assert.match(html, /Duplicate charges across the matrix: \$299\.94/);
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
