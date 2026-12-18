// The crash matrix as a report: plain data for JSON, a text table for the
// terminal, and an HTML grid with the jobs as columns, the crash points as
// rows, and a running count of duplicate charges in dollars and of duplicate
// shipments. Every function here is pure.

import type { CrashPointName } from "./crashpoints.ts";
import { brokenInvariants, INVARIANT_NAMES } from "./invariants.ts";
import type { MatrixRow } from "./matrix.ts";

export type MatrixReport = {
  generatedAt: string;
  jobs: string[];
  points: CrashPointName[];
  rows: MatrixRow[];
  /** Duplicate charges per job across its cells, in cents. */
  duplicateChargeCents: Record<string, number>;
  /** Duplicate charges across the whole matrix, in cents. */
  totalDuplicateChargeCents: number;
  /** Duplicate shipments per job across its cells. */
  duplicateShipments: Record<string, number>;
  /** Duplicate shipments across the whole matrix. */
  totalDuplicateShipments: number;
};

/** What the report adds up from each cell. */
export type DuplicateMeasure = "duplicateChargeCents" | "duplicateShipments";

function sumOf(rows: readonly MatrixRow[], measure: DuplicateMeasure): number {
  return rows.reduce((sum, row) => sum + row[measure], 0);
}

function perJob(rows: readonly MatrixRow[], jobs: readonly string[], measure: DuplicateMeasure): Record<string, number> {
  return Object.fromEntries(jobs.map((job) => [job, sumOf(rows.filter((row) => row.job === job), measure)]));
}

export function buildReport(
  rows: readonly MatrixRow[],
  jobs: readonly string[],
  points: readonly CrashPointName[],
  generatedAt: string,
): MatrixReport {
  return {
    generatedAt,
    jobs: [...jobs],
    points: [...points],
    rows: [...rows],
    duplicateChargeCents: perJob(rows, jobs, "duplicateChargeCents"),
    totalDuplicateChargeCents: sumOf(rows, "duplicateChargeCents"),
    duplicateShipments: perJob(rows, jobs, "duplicateShipments"),
    totalDuplicateShipments: sumOf(rows, "duplicateShipments"),
  };
}

/** `$99.98`. */
export function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** `1 shipment`, `2 shipments`. */
export function formatShipments(count: number): string {
  return `${count} shipment${count === 1 ? "" : "s"}`;
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** `seven` for 7; digits past ten. */
export function countWord(count: number): string {
  return NUMBER_WORDS[count] ?? String(count);
}

export function findRow(report: MatrixReport, job: string, point: CrashPointName): MatrixRow | undefined {
  return report.rows.find((row) => row.job === job && row.point === point);
}

/** Why a red cell is red: `not killed`, then the broken invariants. */
export function redReasons(row: MatrixRow): string[] {
  const reasons: string[] = row.killed ? [] : ["not killed"];
  return [...reasons, ...brokenInvariants(row.invariants)];
}

/** `green`, `RED: charge-at-most-once`, `ERROR: ...` or `not run`. */
export function verdict(row: MatrixRow | undefined): string {
  if (row === undefined) {
    return "not run";
  }
  if (row.error !== undefined) {
    return `ERROR: ${row.error}`;
  }
  return row.ok ? "green" : `RED: ${redReasons(row).join(", ")}`;
}

/** `measure` of `job` so far, down the crash points: duplicate charges in cents, or duplicate shipments. */
export function runningTotal(report: MatrixReport, job: string, measure: DuplicateMeasure): number[] {
  let total = 0;
  return report.points.map((point) => {
    total += findRow(report, job, point)?.[measure] ?? 0;
    return total;
  });
}

/** What a cell duplicated, e.g. `+$99.98, +1 shipment`; empty when nothing was. */
export function duplicatesOf(row: MatrixRow): string {
  const parts = [
    ...(row.duplicateChargeCents === 0 ? [] : [`+${formatDollars(row.duplicateChargeCents)}`]),
    ...(row.duplicateShipments === 0 ? [] : [`+${formatShipments(row.duplicateShipments)}`]),
  ];
  return parts.join(", ");
}

function textCell(row: MatrixRow | undefined): string {
  const text = verdict(row);
  const extra = row === undefined ? "" : duplicatesOf(row);
  return extra === "" ? text : `${text} (${extra})`;
}

function padRow(cells: readonly string[], widths: readonly number[]): string {
  return cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join(" | ").trimEnd();
}

/** The matrix as a plain-text table: one line per crash point, one column per job, totals last. */
export function renderTable(report: MatrixReport): string {
  const header = ["crash point", ...report.jobs];
  const body = report.points.map((point) => [
    point,
    ...report.jobs.map((job) => textCell(findRow(report, job, point))),
  ]);
  const totals = [
    ["duplicate charges", ...report.jobs.map((job) => formatDollars(report.duplicateChargeCents[job] ?? 0))],
    ["duplicate shipments", ...report.jobs.map((job) => String(report.duplicateShipments[job] ?? 0))],
  ];
  const lines = [header, ...body, ...totals];
  const widths = header.map((_, column) => Math.max(...lines.map((line) => (line[column] ?? "").length)));
  const rule = widths.map((width) => "-".repeat(width)).join("-+-");
  const pad = (line: readonly string[]): string => padRow(line, widths);
  return [pad(header), rule, ...body.map(pad), rule, ...totals.map(pad)].join("\n").concat("\n");
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replaceAll(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

function cellDetails(row: MatrixRow): string {
  if (row.error !== undefined) {
    return `<p>${escapeHtml(row.error)}</p>`;
  }
  const lines = row.invariants
    .filter((result) => !result.ok)
    .map((result) => `<li><b>${escapeHtml(result.name)}</b>: ${escapeHtml(result.detail)}</li>`);
  if (!row.killed) {
    lines.unshift("<li>the job never reached its crash point</li>");
  }
  return lines.length === 0 ? "" : `<ul>${lines.join("")}</ul>`;
}

/** A job's running totals down the crash points. */
type Running = { chargeCents: readonly number[]; shipments: readonly number[] };

function runningOf(report: MatrixReport, job: string): Running {
  return {
    chargeCents: runningTotal(report, job, "duplicateChargeCents"),
    shipments: runningTotal(report, job, "duplicateShipments"),
  };
}

function runningLine(running: Running | undefined, index: number): string {
  const cents = formatDollars(running?.chargeCents[index] ?? 0);
  const shipments = running?.shipments[index] ?? 0;
  return `<div class="running">duplicate charges so far: ${cents}; duplicate shipments so far: ${shipments}</div>`;
}

function htmlCell(row: MatrixRow | undefined, running: string): string {
  if (row === undefined) {
    return '<td class="none">not run</td>';
  }
  const status = row.ok ? "green" : "red";
  const label = row.error === undefined ? status : "error";
  return [`<td class="${status}">`, `<strong>${label}</strong>`, cellDetails(row), running, "</td>"].join("");
}

function htmlRow(report: MatrixReport, point: CrashPointName, index: number, running: readonly Running[]): string {
  const cells = report.jobs.map((job, column) =>
    htmlCell(findRow(report, job, point), runningLine(running[column], index)),
  );
  return `<tr><th scope="row">${escapeHtml(point)}</th>${cells.join("")}</tr>`;
}

function totalsRow(label: string, cells: readonly string[]): string {
  return `<tr><th scope="row">${label}</th>${cells.map((text) => `<td>${text}</td>`).join("")}</tr>`;
}

const STYLE = `
body { font-family: system-ui, sans-serif; margin: 2rem; color: #1b1b1b; }
table { border-collapse: collapse; }
th, td { border: 1px solid #c8c8c8; padding: 0.5rem 0.75rem; vertical-align: top; text-align: left; }
td.green { background: #dff5e1; }
td.red { background: #fbe0e0; }
td.none { background: #eeeeee; }
td ul { margin: 0.25rem 0 0; padding-left: 1.1rem; font-size: 0.85rem; }
.running { margin-top: 0.35rem; font-size: 0.8rem; color: #555555; }
tfoot th, tfoot td { font-weight: bold; }
`;

/** The matrix as a standalone HTML page: a red/green grid, jobs as columns, crash points as rows. */
export function renderHtml(report: MatrixReport): string {
  const running = report.jobs.map((job) => runningOf(report, job));
  const head = report.jobs.map((job) => `<th scope="col">${escapeHtml(job)}</th>`).join("");
  const body = report.points.map((point, index) => htmlRow(report, point, index, running)).join("\n");
  const chargeTotals = totalsRow(
    "Duplicate charges",
    report.jobs.map((job) => formatDollars(report.duplicateChargeCents[job] ?? 0)),
  );
  const shipmentTotals = totalsRow(
    "Duplicate shipments",
    report.jobs.map((job) => String(report.duplicateShipments[job] ?? 0)),
  );
  const invariantCount = countWord(INVARIANT_NAMES.length);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>AFTERLIFE crash matrix</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Crash matrix</h1>
<p>Generated ${escapeHtml(report.generatedAt)}. Each cell kills the job with SIGKILL at the crash point, runs the job's own restart path, and checks the ${invariantCount} invariants.</p>
<table>
<thead><tr><th scope="col">Crash point</th>${head}</tr></thead>
<tbody>
${body}
</tbody>
<tfoot>
${chargeTotals}
${shipmentTotals}
</tfoot>
</table>
<p>Duplicate charges across the matrix: ${formatDollars(report.totalDuplicateChargeCents)}. Duplicate shipments across the matrix: ${report.totalDuplicateShipments}.</p>
</body>
</html>
`;
}
