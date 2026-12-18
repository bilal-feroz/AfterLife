import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fixedClock, now, resetClock, setClock } from "./clock.ts";

describe("clock", () => {
  afterEach(() => resetClock());

  it("returns the system time as an ISO string by default", () => {
    const before = Date.now();
    const value = now();
    const after = Date.now();
    assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const parsed = Date.parse(value);
    assert.ok(parsed >= before && parsed <= after);
  });

  it("uses an overriding clock until reset", () => {
    setClock(fixedClock("2026-01-02T03:04:05.000Z"));
    assert.equal(now(), "2026-01-02T03:04:05.000Z");
    assert.equal(now(), "2026-01-02T03:04:05.000Z");
    resetClock();
    assert.notEqual(now(), "2026-01-02T03:04:05.000Z");
  });

  it("accepts any function returning a Date", () => {
    let tick = 0;
    setClock(() => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)));
    assert.equal(now(), "2026-01-01T00:00:00.000Z");
    assert.equal(now(), "2026-01-01T00:00:01.000Z");
  });

  it("rejects an invalid fixed time", () => {
    assert.throws(() => fixedClock("not a time"), RangeError);
  });
});
