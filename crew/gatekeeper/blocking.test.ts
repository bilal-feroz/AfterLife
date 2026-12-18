import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BLOCKING_DESCRIPTION,
  BLOCKING_RANK,
  blockingIssues,
  effectiveSeverity,
  highestSeverity,
  isBlocking,
  moreSevere,
  severityRank,
} from "./blocking.ts";
import type { SonarIssue } from "./sonar.ts";

function issue(severity: string, impactSeverities: readonly string[] = [], key = severity): SonarIssue {
  return {
    key,
    rule: "typescript:S1854",
    severity,
    impacts: impactSeverities.map((impact) => ({ softwareQuality: "MAINTAINABILITY", severity: impact })),
    file: "shop/a.ts",
    line: 1,
    message: "m",
  };
}

describe("blocking issues", () => {
  it("blocks on severity BLOCKER, CRITICAL or MAJOR, not on MINOR or INFO", () => {
    for (const severity of ["BLOCKER", "CRITICAL", "MAJOR", "major"]) {
      assert.equal(isBlocking(issue(severity)), true, severity);
    }
    for (const severity of ["MINOR", "INFO", "UNKNOWN", ""]) {
      assert.equal(isBlocking(issue(severity)), false, severity);
    }
  });

  it("blocks on a BLOCKER, HIGH or MEDIUM impact, whatever the legacy severity says", () => {
    assert.equal(isBlocking(issue("MINOR", ["LOW", "MEDIUM"])), true);
    assert.equal(isBlocking(issue("INFO", ["HIGH"])), true);
    assert.equal(isBlocking(issue("UNKNOWN", ["BLOCKER"])), true);
    assert.equal(isBlocking(issue("MINOR", ["LOW", "INFO"])), false);
    assert.equal(isBlocking(issue("LOW", ["LOW"])), false);
  });

  it("takes an issue's most serious severity, its own or an impact's", () => {
    assert.equal(effectiveSeverity(issue("MINOR")), "MINOR");
    assert.equal(effectiveSeverity(issue("MINOR", ["HIGH", "LOW"])), "HIGH");
    assert.equal(effectiveSeverity(issue("CRITICAL", ["HIGH"])), "CRITICAL");
    assert.equal(effectiveSeverity(issue("MEDIUM", ["MAJOR"])), "MAJOR");
    assert.equal(effectiveSeverity(issue("BLOCKER", ["MEDIUM"])), "BLOCKER");
  });

  it("ranks legacy and impact severities on one scale", () => {
    assert.deepEqual(
      ["INFO", "LOW", "MINOR", "MAJOR", "MEDIUM", "CRITICAL", "HIGH", "BLOCKER", "NOPE"].map(severityRank),
      [1, 2, 2, 3, 3, 4, 4, 5, 0],
    );
    assert.equal(severityRank(" blocker "), 5);
    assert.equal(severityRank("MAJOR"), BLOCKING_RANK);
    assert.equal(moreSevere("MAJOR", "CRITICAL"), "CRITICAL");
    assert.equal(moreSevere("HIGH", "CRITICAL"), "CRITICAL");
    assert.equal(moreSevere("CRITICAL", "HIGH"), "CRITICAL");
    assert.equal(moreSevere("MEDIUM", "MAJOR"), "MAJOR");
    assert.equal(moreSevere("BLOCKER", "INFO"), "BLOCKER");
  });

  it("filters the blocking issues and names the highest severity, whatever the order", () => {
    const issues = [issue("MINOR"), issue("MAJOR"), issue("INFO", ["HIGH"], "impact"), issue("CRITICAL")];
    assert.deepEqual(
      blockingIssues(issues).map((found) => found.key),
      ["MAJOR", "impact", "CRITICAL"],
    );
    assert.equal(highestSeverity(issues), "CRITICAL");
    assert.equal(highestSeverity([...issues].reverse()), "CRITICAL");
    assert.equal(highestSeverity([issue("MINOR"), issue("INFO")]), "MINOR");
    assert.equal(highestSeverity([issue("INFO", ["MEDIUM"])]), "MEDIUM");
    assert.deepEqual(blockingIssues([issue("MINOR"), issue("INFO", ["LOW"])]), []);
  });

  it("has no highest severity and no blocking issues for an empty list", () => {
    assert.equal(highestSeverity([]), undefined);
    assert.deepEqual(blockingIssues([]), []);
  });

  it("starts from the issue's own severity when it has no impacts", () => {
    assert.equal(effectiveSeverity(issue("INFO")), "INFO");
    assert.equal(effectiveSeverity(issue("")), "");
    assert.equal(effectiveSeverity(issue("", ["LOW"])), "LOW");
  });

  it("describes the rule in words", () => {
    assert.equal(BLOCKING_DESCRIPTION, "severity `BLOCKER`, `CRITICAL` or `MAJOR`, or a `BLOCKER`, `HIGH` or `MEDIUM` impact");
  });
});
