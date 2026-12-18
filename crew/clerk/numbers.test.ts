import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { factNumbers, numbersIn, unsupportedNumbers } from "./numbers.ts";

describe("numbersIn", () => {
  it("finds every number as written, decimals whole", () => {
    assert.deepEqual(numbersIn("$99.98 at 00:05 on 2026-12-18, pull request #12."), [
      "99.98",
      "00",
      "05",
      "2026",
      "12",
      "18",
      "12",
    ]);
    assert.deepEqual(numbersIn("no numbers here"), []);
  });
});

describe("factNumbers", () => {
  it("holds every value, cents also in dollars, the numbers in texts and names, and list lengths", () => {
    const found = factNumbers({
      moneyProtectedCents: 9998,
      at: "2026-12-18T00:05:00.000Z",
      list: [1, 2, 3, 4, 5, 6, 7],
      "rule S1854": true,
      costUsd: -0.25,
      nothing: null,
      infinite: Number.POSITIVE_INFINITY,
    });
    for (const value of [9998, 99.98, 2026, 12, 18, 0, 5, 7, 1854, 0.25]) {
      assert.ok(found.has(value), String(value));
    }
    assert.equal(found.has(Number.POSITIVE_INFINITY), false);
    assert.equal(found.has(98), false);
  });

  it("reads dollars from every number under a cents field", () => {
    assert.ok(factNumbers({ chargeCents: [150, 2] }).has(0.02));
    assert.ok(factNumbers({ chargeCents: [150, 2] }).has(1.5));
  });

  it("holds a usd field to the cent, and the cent a smaller cost is under", () => {
    const found = factNumbers({ totalUsd: 0.6713, lines: [{ usd: 0.000049 }], cost_usd: 0.999 });
    for (const value of [0.6713, 0.67, 0.000049, 0, 0.01, 0.999, 1]) {
      assert.ok(found.has(value), String(value));
    }
    assert.equal(factNumbers({ totalUsd: 0.6713 }).has(0.01), false);
    assert.equal(factNumbers({ total: 0.6713 }).has(0.67), false);
  });

  it("holds the numbers an ISO time shows in the report's time zone", () => {
    const facts = { at: "2026-12-17T21:00:00.000Z" };
    assert.equal(factNumbers(facts).has(30), false);
    const kolkata = factNumbers(facts, "Asia/Kolkata");
    for (const value of [2026, 12, 18, 2, 30, 17, 21]) {
      assert.ok(kolkata.has(value), String(value));
    }
    assert.equal(kolkata.has(45), false);
  });
});

describe("unsupportedNumbers", () => {
  it("names each number of the text the facts do not hold, once", () => {
    const facts = { orders: 3, moneyCents: 9998, at: "2026-12-18T01:16:00.000Z" };
    assert.deepEqual(unsupportedNumbers("3 orders, $99.98, at 01:16 on 2026-12-18.", facts), []);
    assert.deepEqual(unsupportedNumbers("7 ghosts and 7 more, $99.9, 3.5 orders", facts), ["7", "99.9", "3.5"]);
  });

  it("takes a time shown in the report's zone, and only in that zone", () => {
    const facts = { at: "2026-12-18T01:16:00.000Z" };
    assert.deepEqual(unsupportedNumbers("at 06:46 IST", facts, "Asia/Kolkata"), []);
    assert.deepEqual(unsupportedNumbers("at 06:46 IST", facts), ["06", "46"]);
  });
});
