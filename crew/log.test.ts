import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEventLog } from "./clerk/facts.ts";
import {
  clockTime,
  jsonRecord,
  LOG_FILE,
  nightLog,
  nightLogPaths,
  oneLine,
  parseTextLine,
  roleWord,
  textLine,
  TEXT_LINE,
} from "./log.ts";

const NIGHT = "2026-12-19";

describe("the night shift's log lines", () => {
  it("formats `HH:MM:SS  <role>  <what happened>` in UTC, on one line", () => {
    assert.equal(textLine("2026-12-19T03:12:45.123Z", "coroner", "swept\nthe shop"), "03:12:45  coroner  swept the shop\n");
    assert.equal(textLine("2026-12-19T04:00:00+01:00", "night shift", ""), "03:00:00  night-shift  event\n");
    assert.equal(textLine("2026-12-19T03:00:00Z", "", "  ", "night_started"), "03:00:00  crew  night_started\n");
    assert.equal(clockTime("2026-12-19T23:59:59Z"), "23:59:59");
    assert.throws(() => clockTime("not a time"), RangeError);
    assert.equal(clockTime("2026-12-19T03:12:45.123Z", "Asia/Kolkata"), "08:42:45");
    assert.equal(clockTime("2026-12-19T03:12:45Z", "America/New_York"), "22:12:45");
    assert.equal(clockTime("2026-12-19T18:30:00Z", "Asia/Kolkata"), "00:00:00");
    assert.equal(textLine("2026-12-19T03:12:45Z", "coroner", "swept", "sweep_finished", "Asia/Kolkata"), "08:42:45  coroner  swept\n");
    assert.equal(oneLine(" a \t b\r\n c "), "a b c");
    assert.equal(roleWord(" chaos lab "), "chaos-lab");
  });

  it("keeps the fixed fields of a JSON record whatever the details say", () => {
    const record = jsonRecord("2026-12-19T03:00:00.000Z", NIGHT, "surgeon", "operate_finished", "opened\npull request #1", {
      role: "impostor",
      night: "1999-01-01",
      prNumber: 1,
      skipped: undefined,
    });
    assert.deepEqual(record, {
      at: "2026-12-19T03:00:00.000Z",
      night: NIGHT,
      role: "surgeon",
      event: "operate_finished",
      message: "opened pull request #1",
      prNumber: 1,
    });
  });

  it("reads a text line back, and refuses anything else", () => {
    assert.deepEqual(parseTextLine("03:12:45  coroner  swept the shop"), {
      time: "03:12:45",
      role: "coroner",
      message: "swept the shop",
    });
    assert.equal(parseTextLine("03:12:45 coroner swept the shop"), undefined);
    assert.equal(parseTextLine("3:12:45  coroner  swept"), undefined);
  });
});

describe("nightLog", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-log-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("appends one well-formed line to each file per event, and never rewrites an earlier line", () => {
    const times = ["2026-12-19T02:00:00.000Z", "2026-12-19T02:00:05.000Z", "2026-12-19T02:01:00.000Z"];
    const log = nightLog({ night: NIGHT, dir: join(dir, "runs"), now: () => times.shift() ?? "2026-12-19T02:02:00.000Z" });
    const paths = nightLogPaths(join(dir, "runs"));
    assert.equal(paths.text, join(dir, "runs", LOG_FILE));

    log("night-shift", "night_started", "the night shift begins", { steps: 6 });
    const textAfterOne = readFileSync(paths.text, "utf8");
    const jsonAfterOne = readFileSync(paths.json, "utf8");
    log("coroner", "sweep_started", "step 1 of 6, sweep: started", { step: 1, of: 6 });
    log("night-shift", "night_resumed", "picked up again from step 2 of 6", { fromStep: 2, of: 6 });

    const text = readFileSync(paths.text, "utf8");
    const json = readFileSync(paths.json, "utf8");
    assert.ok(text.startsWith(textAfterOne), "the first text line is still there, unchanged");
    assert.ok(json.startsWith(jsonAfterOne), "the first JSON line is still there, unchanged");

    const lines = text.split("\n").filter((line) => line !== "");
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => TEXT_LINE.test(line)), text);
    assert.equal(lines[2], "02:01:00  night-shift  picked up again from step 2 of 6");

    const records = json.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      records.map((record) => [record.at, record.night, record.role, record.event]),
      [
        ["2026-12-19T02:00:00.000Z", NIGHT, "night-shift", "night_started"],
        ["2026-12-19T02:00:05.000Z", NIGHT, "coroner", "sweep_started"],
        ["2026-12-19T02:01:00.000Z", NIGHT, "night-shift", "night_resumed"],
      ],
    );

    // The Night Clerk reads the twin as it is written.
    const read = parseEventLog(paths.json, json, NIGHT);
    assert.equal(read.unreadableLines, 0);
    assert.deepEqual(
      read.events.map((event) => [event.role, event.event]),
      [
        ["night-shift", "night_started"],
        ["coroner", "sweep_started"],
        ["night-shift", "night_resumed"],
      ],
    );
    assert.equal(read.events[2].detail.fromStep, 2);
  });

  it("reads the text log's clock in the crew's time zone, and keeps ISO UTC in the JSON", () => {
    const log = nightLog({ night: NIGHT, dir, now: () => "2026-12-19T02:00:00.000Z", timeZone: "Asia/Kolkata" });
    log("coroner", "sweep_started", "step 1 of 6, sweep: started");
    const paths = nightLogPaths(dir);
    assert.equal(readFileSync(paths.text, "utf8"), "07:30:00  coroner  step 1 of 6, sweep: started\n");
    assert.equal((JSON.parse(readFileSync(paths.json, "utf8")) as { at: string }).at, "2026-12-19T02:00:00.000Z");
  });

  it("refuses a night that is not a date, and a zone that is not one", () => {
    assert.throws(() => nightLog({ night: "tonight", dir }), RangeError);
    assert.throws(() => nightLog({ night: NIGHT, dir, timeZone: "Mars/Olympus_Mons" }), /AFTERLIFE_TZ must be an IANA time zone/);
  });
});
