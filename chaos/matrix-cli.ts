// `node chaos/matrix-cli.ts`: start the four services on free ports with fresh
// databases, kill every job at every crash point, print the grid, and write
// morning/matrix-latest.json and morning/matrix-latest.html.
//
// Settings: MATRIX_JOBS and MATRIX_POINTS (comma-separated names, default all),
// MATRIX_OUT_DIR (default `morning`). The table goes to stdout; log lines go to
// stderr, one JSON object per line. Red cells are a result, not an error: the
// exit code is 0 unless the matrix could not run.

import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage, type LogEntry, type Logger } from "../services/kit/http.ts";
import { isMainModule, readText, type Env } from "../services/kit/service.ts";
import { startAllServices } from "../services/start-all.ts";
import { CRASH_POINTS, isCrashPoint, type CrashPointName } from "./crashpoints.ts";
import type { CrashJob } from "./harness.ts";
import { jobNamed, MATRIX_JOBS } from "./jobs.ts";
import { runMatrix, redPoints } from "./matrix.ts";
import { buildReport, renderHtml, renderTable, type MatrixReport } from "./matrix-report.ts";

/** Names the CLI in its log lines. */
export const MATRIX_CLI_NAME = "chaos-matrix";

export const DEFAULT_OUT_DIR = "morning";

/** The report's file name, without its extension. */
export const REPORT_BASENAME = "matrix-latest";

export type MatrixCliConfig = { jobs: CrashJob[]; points: CrashPointName[]; outDir: string };

export type ReportPaths = { json: string; html: string };

/** The names in a comma-separated list, trimmed; undefined when the list is unset or blank. */
export function parseList(raw: string | undefined): string[] | undefined {
  const names = (raw ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names.length === 0 ? undefined : names;
}

function crashPointNamed(name: string): CrashPointName {
  if (!isCrashPoint(name)) {
    throw new RangeError(`unknown crash point ${name}; known points: ${CRASH_POINTS.join(", ")}`);
  }
  return name;
}

/** Settings from `MATRIX_JOBS`, `MATRIX_POINTS` and `MATRIX_OUT_DIR`. Unknown names are refused. */
export function matrixCliConfigFromEnv(env: Env): MatrixCliConfig {
  return {
    jobs: parseList(env.MATRIX_JOBS)?.map(jobNamed) ?? [...MATRIX_JOBS],
    points: parseList(env.MATRIX_POINTS)?.map(crashPointNamed) ?? [...CRASH_POINTS],
    outDir: readText(env, "MATRIX_OUT_DIR", DEFAULT_OUT_DIR),
  };
}

async function writeAtomically(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text);
  await rename(temp, path);
}

/** Write the report as JSON and as HTML into `outDir`, each through a temp file and a rename. */
export async function writeReport(report: MatrixReport, outDir: string): Promise<ReportPaths> {
  await mkdir(outDir, { recursive: true });
  const paths = {
    json: join(outDir, `${REPORT_BASENAME}.json`),
    html: join(outDir, `${REPORT_BASENAME}.html`),
  };
  await writeAtomically(paths.json, `${JSON.stringify(report, null, 2)}\n`);
  await writeAtomically(paths.html, renderHtml(report));
  return paths;
}

/** Write one JSON object per line to stderr, so stdout holds only the table. */
export function stderrLog(entry: LogEntry): void {
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

/** Start the services with their databases in `runDir`, run the matrix, report it, and stop the services. */
async function runInDir(
  config: MatrixCliConfig,
  runDir: string,
  print: (text: string) => void,
  log: Logger,
): Promise<MatrixReport> {
  const services = await startAllServices({ basePort: 0, dataDir: join(runDir, "services") }, log);
  try {
    const rows = await runMatrix({
      jobs: config.jobs,
      points: config.points,
      services: services.urls,
      dir: join(runDir, "cells"),
      log,
    });
    const jobNames = config.jobs.map((job) => job.name);
    const report = buildReport(rows, jobNames, config.points, new Date().toISOString());
    const paths = await writeReport(report, config.outDir);
    print(renderTable(report));
    log({
      service: MATRIX_CLI_NAME,
      event: "matrix_written",
      json: paths.json,
      html: paths.html,
      red: Object.fromEntries(jobNames.map((job) => [job, redPoints(rows, job)])),
      duplicate_charge_cents: report.totalDuplicateChargeCents,
      duplicate_shipments: report.totalDuplicateShipments,
    });
    return report;
  } finally {
    await services.close();
  }
}

/**
 * Run the matrix the environment names against fresh services in a temp
 * folder, print the table and write the report. The temp folder is removed
 * afterwards. Returns the report.
 */
export async function runMatrixCli(
  env: Env,
  print: (text: string) => void,
  log: Logger,
): Promise<MatrixReport> {
  const config = matrixCliConfigFromEnv(env);
  const runDir = mkdtempSync(join(tmpdir(), "afterlife-matrix-"));
  try {
    return await runInDir(config, runDir, print, log);
  } finally {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (isMainModule(import.meta.url)) {
  try {
    await runMatrixCli(process.env, (text) => process.stdout.write(text), stderrLog);
  } catch (error) {
    stderrLog({ service: MATRIX_CLI_NAME, event: "matrix_failed", error: errorMessage(error) });
    process.exitCode = 1;
  }
}
