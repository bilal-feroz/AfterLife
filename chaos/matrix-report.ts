// The crash matrix as a report: plain data for JSON, a text table for the
// terminal, and an HTML grid with the jobs as columns, the crash points as
// rows, and a running count of duplicate charges in dollars. Every function
// here is pure.

import type { CrashPointName } from "./crashpoints.ts";
import { brokenInvariants } from "./invariants.ts";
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
};

function sumDuplicates(rows: readonly MatrixRow[]): number {
  return rows.reduce((sum, row) => sum + row.duplicateChargeCents, 0);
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
    duplicateChargeCents: Object.fromEntries(
      jobs.map((job) => [job, sumDuplicates(rows.filter((row) => row.job === job))]),
    ),
    totalDuplicateChargeCents: sumDuplicates(rows),
  };
}

/** `$99.98`. */
export function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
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

/** Duplicate charges of `job` so far, down the crash points, in cents. */
export function runningDuplicates(report: MatrixReport, job: string): number[] {
  let total = 0;
  return report.points.map((point) => {
    total += findRow(report, job, point)?.duplicateChargeCents ?? 0;
    return total;
  });
}

function textCell(row: MatrixRow | undefined): string {
  const text = verdict(row);
  const extra = row === undefined || row.duplicateChargeCents === 0 ? "" : ` (+${formatDollars(row.duplicateChargeCents)})`;
  return `${text}${extra}`;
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
    "duplicate charges",
    ...report.jobs.map((job) => formatDollars(report.duplicateChargeCents[job] ?? 0)),
  ];
  const lines = [header, ...body, totals];
  const widths = header.map((_, column) => Math.max(...lines.map((line) => (line[column] ?? "").length)));
  const rule = widths.map((width) => "-".repeat(width)).join("-+-");
  return [padRow(header, widths), rule, ...body.map((line) => padRow(line, widths)), rule, padRow(totals, widths)]
    .join("\n")
    .concat("\n");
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

function htmlCell(row: MatrixRow | undefined, running: number): string {
  if (row === undefined) {
    return '<td class="none">not run</td>';
  }
  const status = row.ok ? "green" : "red";
  const label = row.error === undefined ? status : "error";
  return [
    `<td class="${status}">`,
    `<strong>${label}</strong>`,
    cellDetails(row),
    `<div class="running">duplicate charges so far: ${formatDollars(running)}</div>`,
    "</td>",
  ].join("");
}

function htmlRow(report: MatrixReport, point: CrashPointName, index: number, running: readonly number[][]): string {
  const cells = report.jobs.map((job, column) =>
    htmlCell(findRow(report, job, point), running[column]?.[index] ?? 0),
  );
  return `<tr><th scope="row">${escapeHtml(point)}</th>${cells.join("")}</tr>`;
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
  const running = report.jobs.map((job) => runningDuplicates(report, job));
  const head = report.jobs.map((job) => `<th scope="col">${escapeHtml(job)}</th>`).join("");
  const body = report.points.map((point, index) => htmlRow(report, point, index, running)).join("\n");
  const totals = report.jobs
    .map((job) => `<td>${formatDollars(report.duplicateChargeCents[job] ?? 0)}</td>`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>AFTERLIFE crash matrix</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Crash matrix</h1>
<p>Generated ${escapeHtml(report.generatedAt)}. Each cell kills the job with SIGKILL at the crash point, runs the job's own restart path, and checks the six invariants.</p>
<table>
<thead><tr><th scope="col">Crash point</th>${head}</tr></thead>
<tbody>
${body}
</tbody>
<tfoot><tr><th scope="row">Duplicate charges</th>${totals}</tr></tfoot>
</table>
<p>Duplicate charges across the matrix: ${formatDollars(report.totalDuplicateChargeCents)}</p>
</body>
</html>
`;
}
