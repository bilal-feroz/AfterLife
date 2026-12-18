import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compareText, dollars, escapeHtml, plural, roundUsd, shortPath, usd } from "./text.ts";

describe("text helpers", () => {
  it("counts in words", () => {
    assert.equal(plural(1, "order", "orders"), "1 order");
    assert.equal(plural(0, "order", "orders"), "0 orders");
    assert.equal(plural(2, "order was", "orders were"), "2 orders were");
  });

  it("prints money: cents as dollars, model costs to the cent", () => {
    assert.equal(dollars(9998), "$99.98");
    assert.equal(usd(0.25), "$0.25");
    assert.equal(usd(0.4213), "$0.42");
    assert.equal(usd(0.999), "$1.00");
    assert.equal(usd(0.01), "$0.01");
    assert.equal(usd(0), "$0.00");
  });

  it("says under $0.01 for a cost above zero and below a cent", () => {
    assert.equal(usd(0.000049), "under $0.01");
    assert.equal(usd(0.0099), "under $0.01");
  });

  it("rounds a cost to the micro-dollar", () => {
    assert.equal(roundUsd(0.1234567), 0.123457);
    assert.equal(roundUsd(0.4213 + 0.25), 0.6713);
    assert.equal(roundUsd(0.000049), 0.000049);
  });

  it("cuts a path to its folder and name", () => {
    assert.equal(shortPath(String.raw`C:\tmp\x\morning\manifest-2026-12-18.json`), "morning/manifest-2026-12-18.json");
    assert.equal(shortPath("/tmp/x/.afterlife/gate/"), ".afterlife/gate");
    assert.equal(shortPath("night-shift.jsonl"), "night-shift.jsonl");
  });

  it("orders text the same on every machine", () => {
    assert.deepEqual(["b", "B", "a", "a"].sort(compareText), ["B", "a", "a", "b"]);
  });

  it("escapes text for HTML", () => {
    assert.equal(escapeHtml(`<b>"x" & 'y'</b>`), "&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;");
  });
});
