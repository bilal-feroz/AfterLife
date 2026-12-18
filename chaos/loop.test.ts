import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { requirePositiveInteger, systemLoopClock, virtualClock } from "./loop.ts";

describe("systemLoopClock", () => {
  it("tells the real time", () => {
    const before = Date.now();
    const now = systemLoopClock.now();
    assert.ok(now >= before && now <= Date.now());
  });

  it("sleeps for real and says the time is up", async () => {
    const started = Date.now();
    assert.equal(await systemLoopClock.sleep(20), true);
    assert.ok(Date.now() - started >= 15);
  });

  it("ends a sleep early when the signal aborts", async () => {
    const controller = new AbortController();
    const sleeping = systemLoopClock.sleep(60_000, controller.signal);
    controller.abort();
    assert.equal(await sleeping, false);
    assert.equal(await systemLoopClock.sleep(60_000, AbortSignal.abort()), false);
  });
});

describe("virtualClock", () => {
  it("moves time only by what a loop sleeps, and records each wait", async () => {
    const clock = virtualClock(1000);
    assert.equal(clock.now(), 1000);
    assert.equal(await clock.sleep(45 * 60 * 1000), true);
    assert.equal(await clock.sleep(5), true);
    assert.equal(clock.now(), 1000 + 45 * 60 * 1000 + 5);
    assert.deepEqual(clock.waits, [45 * 60 * 1000, 5]);
  });

  it("starts at zero by default", () => {
    assert.equal(virtualClock().now(), 0);
  });

  it("says the wait was stopped when the signal aborts before or during it, and keeps the time", async () => {
    const clock = virtualClock();
    assert.equal(await clock.sleep(100, AbortSignal.abort()), false);
    const controller = new AbortController();
    const sleeping = clock.sleep(100, controller.signal);
    controller.abort();
    assert.equal(await sleeping, false);
    assert.equal(clock.now(), 0);
    assert.deepEqual(clock.waits, [100, 100]);
  });
});

describe("requirePositiveInteger", () => {
  it("passes a positive integer through", () => {
    assert.equal(requirePositiveInteger("n", 1), 1);
    assert.equal(requirePositiveInteger("n", 45 * 60 * 1000), 45 * 60 * 1000);
  });

  it("refuses zero, negatives, fractions and NaN, naming the setting", () => {
    for (const value of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => requirePositiveInteger("ORDERS_PER_MINUTE", value), {
        name: "RangeError",
        message: `ORDERS_PER_MINUTE must be a positive integer, got ${value}`,
      });
    }
  });
});
