import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DAY_MS,
  DEFAULT_NIGHT_AT_MS,
  nightAtMsFromEnv,
  nightOfTime,
  nightWindowStart,
  parseNightAt,
  requireNightOfTime,
} from "./night-window.ts";

const HOUR = 60 * 60_000;

describe("the night window", () => {
  it("reads NIGHT_AT as HH:MM in UTC, with 02:00 by default, and refuses anything else", () => {
    assert.equal(DEFAULT_NIGHT_AT_MS, 2 * HOUR);
    assert.equal(nightAtMsFromEnv({}), 2 * HOUR);
    assert.equal(nightAtMsFromEnv({ NIGHT_AT: " " }), 2 * HOUR);
    assert.equal(nightAtMsFromEnv({ NIGHT_AT: "23:45" }), 23 * HOUR + 45 * 60_000);
    assert.equal(parseNightAt("00:00"), 0);
    assert.throws(() => parseNightAt("2am"), /NIGHT_AT must be HH:MM in UTC/);
    assert.throws(() => parseNightAt("24:00"), RangeError);
    assert.throws(() => parseNightAt("02:60"), RangeError);
    assert.throws(() => nightAtMsFromEnv({ NIGHT_AT: "late" }), RangeError);
  });

  it("puts a moment in the night whose run comes next after it", () => {
    // The night of Dec 20 runs at 02:00 UTC on Dec 20 and covers [02:00 Dec 19, 02:00 Dec 20).
    assert.equal(nightOfTime("2026-12-19T01:59:59.999Z"), "2026-12-19");
    assert.equal(nightOfTime("2026-12-19T02:00:00.000Z"), "2026-12-20");
    assert.equal(nightOfTime("2026-12-19T03:00:00.000Z"), "2026-12-20");
    assert.equal(nightOfTime("2026-12-19T23:59:59.000Z"), "2026-12-20");
    assert.equal(nightOfTime("2026-12-20T00:00:00.000Z"), "2026-12-20");
    assert.equal(nightOfTime("2026-12-20T01:30:00.000Z"), "2026-12-20");
    assert.equal(nightOfTime(Date.UTC(2026, 11, 31, 22, 0)), "2027-01-01", "across the new year");
    assert.equal(nightOfTime("2026-12-20T05:30:00+05:30"), "2026-12-20", "00:00 UTC, written in another zone");
  });

  it("follows NIGHT_AT, midnight included", () => {
    const at2345 = parseNightAt("23:45");
    assert.equal(nightOfTime("2026-12-19T23:44:00.000Z", at2345), "2026-12-19");
    assert.equal(nightOfTime("2026-12-19T23:45:00.000Z", at2345), "2026-12-20");
    assert.equal(nightOfTime("2026-12-19T00:00:00.000Z", 0), "2026-12-20", "at 00:00 the whole UTC day reports the next morning");
    assert.equal(nightOfTime("2026-12-19T23:59:00.000Z", 0), "2026-12-20");
  });

  it("knows no night for something that is not a time", () => {
    assert.equal(nightOfTime("t"), undefined);
    assert.equal(nightOfTime(Number.NaN), undefined);
    assert.throws(() => requireNightOfTime("soon"), /not a time: soon/);
    assert.equal(requireNightOfTime(Date.UTC(2026, 11, 19, 4)), "2026-12-20");
  });

  it("starts the night named N at NIGHT_AT on the day before N", () => {
    const start = nightWindowStart("2026-12-20");
    assert.equal(new Date(start).toISOString(), "2026-12-19T02:00:00.000Z");
    assert.equal(nightOfTime(start), "2026-12-20");
    assert.equal(nightOfTime(start - 1), "2026-12-19");
    assert.equal(nightOfTime(start + DAY_MS - 1), "2026-12-20");
    assert.equal(new Date(nightWindowStart("2026-12-20", 0)).toISOString(), "2026-12-19T00:00:00.000Z");
  });
});
