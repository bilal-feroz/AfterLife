import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEntry } from "../services/kit/http.ts";
import { CRASH_POINTS } from "./crashpoints.ts";
import { MATRIX_JOBS } from "./jobs.ts";
import {
  DEFAULT_OUT_DIR,
  matrixCliConfigFromEnv,
  MATRIX_CLI_NAME,
  parseList,
  REPORT_BASENAME,
  runMatrixCli,
  stderrLog,
  writeReport,
} from "./matrix-cli.ts";
import { buildReport } from "./matrix-report.ts";

describe("parseList", () => {
  it("reads a comma-separated list, and nothing from an unset or blank one", () => {
    assert.equal(parseList(undefined), undefined);
    assert.equal(parseList(" , "), undefined);
    assert.deepEqual(parseList(" legacy, naive-omega ,"), ["legacy", "naive-omega"]);
  });
});

describe("matrixCliConfigFromEnv", () => {
  it("runs every job at every point into morning/ by default", () => {
    const config = matrixCliConfigFromEnv({});
    assert.deepEqual(config.jobs, [...MATRIX_JOBS]);
    assert.deepEqual(config.points, [...CRASH_POINTS]);
    assert.equal(config.outDir, DEFAULT_OUT_DIR);
  });

  it("takes the jobs, points and folder it is given", () => {
    const config = matrixCliConfigFromEnv({
      MATRIX_JOBS: "afterlife-omega,legacy",
      MATRIX_POINTS: "before-done",
      MATRIX_OUT_DIR: "out",
    });
    assert.deepEqual(
      config.jobs.map((job) => job.name),
      ["afterlife-omega", "legacy"],
    );
    assert.deepEqual(config.points, ["before-done"]);
    assert.equal(config.outDir, "out");
  });

  it("refuses names it does not know", () => {
    assert.throws(() => matrixCliConfigFromEnv({ MATRIX_JOBS: "cron" }), /unknown job cron/);
    assert.throws(() => matrixCliConfigFromEnv({ MATRIX_POINTS: "mid-air" }), /unknown crash point mid-air/);
  });
});

describe("stderrLog", () => {
  it("writes one JSON object per line to stderr", () => {
    const written: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      stderrLog({ event: "hello" });
    } finally {
      process.stderr.write = original;
    }
    assert.equal(written.length, 1);
    assert.ok(written[0]?.endsWith("\n"));
    assert.equal(JSON.parse(written[0] ?? "{}").event, "hello");
  });
});

describe("writing the report", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-matrix-cli-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("writes matrix-latest.json and matrix-latest.html, and leaves no temp file", async () => {
    const outDir = join(dir, "morning");
    const report = buildReport([], ["legacy"], ["after-reserve"], "2026-12-18T06:00:00.000Z");
    const paths = await writeReport(report, outDir);

    assert.deepEqual(paths, {
      json: join(outDir, `${REPORT_BASENAME}.json`),
      html: join(outDir, `${REPORT_BASENAME}.html`),
    });
    assert.deepEqual(JSON.parse(readFileSync(paths.json, "utf8")), report);
    assert.match(readFileSync(paths.html, "utf8"), /^<!doctype html>/);
    assert.deepEqual(readdirSync(outDir).sort(), ["matrix-latest.html", "matrix-latest.json"]);
  });

  it("starts the services, runs the cells it is asked for, prints the table and writes the report", async () => {
    const printed: string[] = [];
    const logs: LogEntry[] = [];
    const outDir = join(dir, "morning");
    const report = await runMatrixCli(
      { MATRIX_JOBS: "afterlife-omega", MATRIX_POINTS: "after-charge", MATRIX_OUT_DIR: outDir },
      (text) => printed.push(text),
      (entry) => logs.push(entry),
    );

    assert.deepEqual(
      report.rows.map((row) => [row.job, row.point, row.ok, row.error]),
      [["afterlife-omega", "after-charge", true, undefined]],
    );
    assert.match(printed.join(""), /after-charge\s+\| green/);
    assert.deepEqual(JSON.parse(readFileSync(join(outDir, "matrix-latest.json"), "utf8")).jobs, ["afterlife-omega"]);
    const written = logs.find((entry) => entry.event === "matrix_written");
    assert.equal(written?.service, MATRIX_CLI_NAME);
    assert.deepEqual(written?.red, { "afterlife-omega": [] });
  });
});
